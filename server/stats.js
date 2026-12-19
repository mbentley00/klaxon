// ---------------------------------------------------------------------------
// Quizbowl stats engine. Aggregates the MODAQ match QBJs a tournament has
// synced (see artifacts.readAllExports) into team/player/round/game stats, in a
// shape the YellowFruit-style report generator (yellowfruit.js) can render.
//
// A tournament "structure" (optional, set by the director) groups rounds into
// phases (Prelims/Playoffs/…) and teams into groups of two kinds:
//   * a division ({ phase: '' }): for the whole tournament, every phase (a
//     Varsity and a JV field, DI and DII), with its own standings and
//     individual stats;
//   * a bracket ({ phase: 'Prelims' }): a pool within one phase (Bracket A,
//     the Gold tier), with its own standings in that phase.
// A phase's standings split by its brackets, or else by the divisions.
// Without a structure, everything is a single phase ("All Games"). Each group
// is also a "view": the whole report narrowed to its teams (viewStats).
// ---------------------------------------------------------------------------

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

// A phase color goes into the reports' style attributes: #rrggbb or nothing.
export const phaseColor = (c) => (typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c) ? c : undefined);

// Auto-assigned phase colors (matches YellowFruit's stage tinting).
const PHASE_COLORS = ['#03a9f4', '#4caf50', '#ff9800', '#9c27b0', '#f44336', '#795548'];

function foldAnswerCounts(answerCounts, into) {
  let points = 0;
  let positives = 0;
  for (const ac of answerCounts || []) {
    const value = num(ac?.answer?.value);
    const count = num(ac?.number);
    if (count === 0) continue;
    points += value * count;
    if (value > 0) positives += count;
    into.set(value, (into.get(value) || 0) + count);
  }
  return { points, positives };
}

// Points on the board beyond tossups and a team's own bonuses: the other
// team's bonus parts, and (YellowFruit files) lightning rounds.
const extraPoints = (mt) => num(mt?.bonus_bounceback_points) + num(mt?.lightning_points);

// Tossups each team got that came with no bonus: in overtime, where formats
// play tossups only. Team name -> count. A bonus that was played in overtime
// counts as heard.
function gotWithoutBonus(qbj) {
  const out = new Map();
  const questions = Array.isArray(qbj.match_questions) ? qbj.match_questions : [];
  if (questions.length) {
    const read = num(qbj.tossups_read), ot = num(qbj.overtime_tossups_read);
    const regulation = ot > 0 && read > ot ? read - ot : num(qbj._regulationTossupCount) || Infinity;
    questions.forEach((q, i) => {
      if (i < regulation || q?.bonus?.parts?.length || q?.replacement_bonus?.parts?.length) return;
      const got = (Array.isArray(q?.buzzes) ? q.buzzes : []).find((b) => num(b?.result?.value) > 0);
      const team = got?.team?.name;
      if (team) out.set(team, (out.get(team) || 0) + 1);
    });
    return out;
  }
  // No questions (a YellowFruit import): what the file says of its overtime.
  for (const mt of qbj.match_teams || []) {
    const inOvertime = foldAnswerCounts(mt?.YfData?.overTimeBuzzes, new Map()).positives;
    const n = Math.max(inOvertime, num(mt?.correct_tossups_without_bonuses));
    if (n) out.set(mt?.team?.name || '?', n);
  }
  return out;
}

// Points a director's upheld protest rulings add to (or subtract from) a
// team's total in this match. Player-level stats stay as read — like a real
// TD's protest correction, only the game score moves.
export function rulingAdjustment(qbj, teamName) {
  const rulings = qbj?._protestRulings;
  if (!rulings || typeof rulings !== 'object') return 0;
  let sum = 0;
  for (const r of Object.values(rulings)) {
    if (r?.status !== 'upheld') continue;
    for (const a of r.adjustments || []) {
      if (String(a?.team) === teamName) sum += num(a.points);
    }
  }
  return sum;
}

const blankTeam = (name) => ({
  name, games: 0, wins: 0, losses: 0, ties: 0,
  tuh: 0, tossupPoints: 0, totalPoints: 0, bonusPoints: 0, bonusesHeard: 0,
  ac: new Map(), gameLog: [],
});
const blankPlayer = (name, team) => ({ name, team, gp: 0, tuh: 0, points: 0, ac: new Map(), gameLog: [] });
const playerKey = (team, name) => `${team}\0${name}`;

// Core aggregation over a list of matches. Returns Maps/arrays; callers convert.
function aggregate(matches) {
  const teams = new Map();
  const players = new Map();
  const rounds = new Map();
  const games = [];
  const answerValues = new Set();

  const getTeam = (n) => { let t = teams.get(n); if (!t) { t = blankTeam(n); teams.set(n, t); } return t; };
  const getPlayer = (tm, n) => { const k = playerKey(tm, n); let p = players.get(k); if (!p) { p = blankPlayer(n, tm); players.set(k, p); } return p; };
  const getRound = (r) => {
    let x = rounds.get(r);
    if (!x) { x = { round: r, games: 0, teamTuh: 0, teamPoints: 0, powers: 0, positives: 0, negs: 0, tossups: 0, bonusPoints: 0, bonuses: 0 }; rounds.set(r, x); }
    return x;
  };

  const perRound = new Map();   // games so far in each round: a game's place on the scoreboard
  for (const match of matches) {
    const qbj = match?.qbj || match;
    if (!qbj || !Array.isArray(qbj.match_teams) || qbj.match_teams.length === 0) continue;
    const round = String(qbj._round ?? '');
    const gameIndex = perRound.get(round) || 0;
    perRound.set(round, gameIndex + 1);
    // Still being read (live sync): show it on the scoreboard, but don't record
    // a win/loss/tie until the game is over.
    const live = qbj._inProgress === true;
    const tuh = num(qbj.tossups_read) || (Array.isArray(qbj.match_questions) ? qbj.match_questions.length : 0);

    // A protest nobody has ruled on that could still change who won.
    const contested = !live && protestRows([match]).some((p) => p.status === 'matters');

    const noBonus = gotWithoutBonus(qbj);
    const perTeam = qbj.match_teams.map((mt) => {
      const teamName = mt?.team?.name || '?';
      const teamAc = new Map();
      let tossupPoints = 0, positives = 0;
      const playerRows = [];
      for (const mp of mt?.match_players || []) {
        const pName = mp?.player?.name || '?';
        const pTuh = num(mp?.tossups_heard);
        const pAc = new Map();
        const folded = foldAnswerCounts(mp?.answer_counts, pAc);
        tossupPoints += folded.points;
        positives += folded.positives;
        for (const [v, c] of pAc) teamAc.set(v, (teamAc.get(v) || 0) + c);
        playerRows.push({ name: pName, tuh: pTuh, ac: pAc, points: folded.points });
      }
      const bonusPoints = num(mt?.bonus_points);
      const adjustment = rulingAdjustment(qbj, teamName), extra = extraPoints(mt);
      const total = tossupPoints + bonusPoints + extra + adjustment;
      return { teamName, teamAc, tossupPoints, bonusPoints, total, playerRows, adjustment,
        bounceback: num(mt?.bonus_bounceback_points), bonusesHeard: Math.max(0, positives - (noBonus.get(teamName) || 0)) };
    });

    let winnerIndex = -1;
    if (perTeam.length === 2) {
      if (perTeam[0].total > perTeam[1].total) winnerIndex = 0;
      else if (perTeam[1].total > perTeam[0].total) winnerIndex = 1;
      else winnerIndex = -2;
    }

    perTeam.forEach((pt, i) => {
      const team = getTeam(pt.teamName);
      team.games += 1; team.tuh += tuh;
      team.tossupPoints += pt.tossupPoints; team.totalPoints += pt.total;
      team.bonusPoints += pt.bonusPoints; team.bonusesHeard += pt.bonusesHeard;
      for (const [v, c] of pt.teamAc) { team.ac.set(v, (team.ac.get(v) || 0) + c); answerValues.add(v); }
      const opp = perTeam.length === 2 ? perTeam[1 - i] : undefined;
      let result = '';
      if (perTeam.length === 2 && !live) {
        if (winnerIndex === -2) { team.ties += 1; result = 'T'; }
        else if (winnerIndex === i) { team.wins += 1; result = 'W'; }
        else { team.losses += 1; result = 'L'; }
      }
      team.gameLog.push({ round, gameIndex, opponent: opp?.teamName || 'Bye', result, live, contested, points: pt.total, oppPoints: opp?.total ?? 0, tuh, ac: pt.teamAc, bonusPoints: pt.bonusPoints, bonusesHeard: pt.bonusesHeard });
      for (const pr of pt.playerRows) {
        const player = getPlayer(pt.teamName, pr.name);
        player.gp += tuh > 0 ? pr.tuh / tuh : 0;
        player.tuh += pr.tuh; player.points += pr.points;
        for (const [v, c] of pr.ac) player.ac.set(v, (player.ac.get(v) || 0) + c);
        player.gameLog.push({ round, gameIndex, opponent: opp?.teamName || 'Bye', result, contested, teamPoints: pt.total, oppPoints: opp?.total ?? 0, gameTuh: tuh, tuh: pr.tuh, ac: pr.ac, points: pr.points });
      }
    });

    const r = getRound(round);
    r.games += 1;
    for (const pt of perTeam) {
      r.teamTuh += tuh; r.teamPoints += pt.total; r.bonusPoints += pt.bonusPoints; r.bonuses += pt.bonusesHeard;
      for (const [v, c] of pt.teamAc) { if (v > 0) r.positives += c; if (v < 0) r.negs += c; }
    }
    r.tossups += tuh;

    games.push({ round, gameIndex, tuh, live, contested, teams: perTeam.map((pt) => ({ name: pt.teamName, total: pt.total, bonusPoints: pt.bonusPoints, adjustment: pt.adjustment, bounceback: pt.bounceback, players: pt.playerRows })) });
  }

  return { teams, players, rounds, games, answerValues };
}

// How far into a knockout a round's name says it is (0: it doesn't say), so
// "Finals" doesn't come before "Quarterfinals".
export function stageRank(label) {
  const s = String(label ?? '').toLowerCase();
  if (/\bround\s*0*\d/.test(s)) return 0;   // "Round 12 (Final)" has its number
  if (/\bthird[\s-]*place|\b3rd[\s-]*place|consolation|bronze/.test(s)) return 7;
  if (/final\s*four|semi[\s-]*final|\bsemis?\b|\bsf\s*\d*\b/.test(s)) return 6;
  if (/elite\s*eight|quarter[\s-]*final|\bquarters\b|\bqf\s*\d*\b/.test(s)) return 5;
  const of = /\bround\s*of\s*(\d+)/.exec(s);
  if (of) return Math.max(1, Math.min(8, 8 - Math.round(Math.log2(Number(of[1]) || 2)) + (Number(of[1]) > 2 ? 0 : 1)));
  if (/octo?[\s-]*final|eighth[\s-]*final/.test(s)) return 4;
  if (/(grand|super)[\s-]*final/.test(s)) return 9;
  return /\bfinals?\b|championship/.test(s) ? 8 : 0;
}

// Rounds in playing order: by the round's number where it has one ("PARAGONE
// Round 2" before "PARAGONE Round 10"), otherwise by name with numbers compared
// as numbers. Plain text order put Round 10 second and scrambled every report
// and the .yft numbering after it.
export function sortRoundLabels(labels) {
  return [...labels].sort((a, b) => {
    const stage = stageRank(a) - stageRank(b);
    if (stage) return stage;
    const na = roundNumberOf(a), nb = roundNumberOf(b);
    if (na != null && nb != null && na !== nb) return Number(na) - Number(nb);
    return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
  });
}

// Build the ordered list of phases (each with its round set + color) from the
// director's structure, plus a catch-all for any rounds it doesn't cover.
// A round as the director writes it under Phases ("3") against the round's
// real name, which is usually its packet's ("PARAGONE Round 3"): the exact
// name, or a bare number standing for the round called "Round N" (or a name
// whose only number it is). Matching names exactly had every PARAGONE game
// land in "Other Rounds" under "Prelims: 1, 2, 3...".
export function roundNumberOf(label) {
  const named = /\bround\s*(\d+)\b/i.exec(label);
  if (named) return named[1].replace(/^0+(?=\d)/, '');
  const nums = String(label).match(/\d+/g);
  return nums && nums.length === 1 ? nums[0].replace(/^0+(?=\d)/, '') : null;
}
function resolvePhaseRounds(entries, allRounds) {
  const all = [...allRounds];
  const out = new Set();
  for (const raw of entries) {
    const entry = String(raw).trim();
    if (!entry) continue;
    if (all.includes(entry)) { out.add(entry); continue; }
    if (/^\d+$/.test(entry)) {
      const n = entry.replace(/^0+(?=\d)/, '');
      const hits = all.filter((r) => roundNumberOf(r) === n);
      if (hits.length) { hits.forEach((r) => out.add(r)); continue; }
    }
    out.add(entry);   // a round with no games yet keeps its place
  }
  return out;
}

function buildPhaseList(structure, allRounds) {
  const configured = Array.isArray(structure?.phases) ? structure.phases : [];
  const phases = [];
  const assigned = new Set();
  configured.forEach((p, i) => {
    const roundSet = resolvePhaseRounds(p.rounds || [], allRounds);
    phases.push({ name: p.name || `Phase ${i + 1}`, color: phaseColor(p.color) || PHASE_COLORS[i % PHASE_COLORS.length], roundSet });
    for (const r of roundSet) assigned.add(r);
  });
  const leftover = [...allRounds].filter((r) => !assigned.has(r));
  if (phases.length === 0) {
    phases.push({ name: 'All Games', color: null, roundSet: new Set(allRounds) });
  } else if (leftover.length > 0) {
    phases.push({ name: 'Other Rounds', color: PHASE_COLORS[phases.length % PHASE_COLORS.length], roundSet: new Set(leftover) });
  }
  return phases;
}

// The structure's groups: brackets of a phase, and divisions (no phase).
const structureGroups = (structure) => (Array.isArray(structure?.divisions) ? structure.divisions : [])
  .filter((d) => d && String(d.name || '').trim());
export const isDivision = (d) => !String(d?.phase ?? '').trim();

// Group a phase's teams into its brackets, or else the tournament's
// divisions. kind: 'bracket' | 'division' | null (one table of everyone).
function groupTeams(teamStats, phaseName, structure) {
  const all = structureGroups(structure);
  let divisions = all.filter((d) => String(d.phase) === String(phaseName));
  let kind = 'bracket';
  if (divisions.length === 0) { divisions = all.filter(isDivision); kind = 'division'; }
  if (divisions.length === 0) {
    return [{ division: null, kind: null, teams: teamStats }];
  }
  const teamToDiv = new Map();
  for (const d of divisions) for (const t of d.teams || []) if (!teamToDiv.has(t)) teamToDiv.set(t, d.name);
  const groups = divisions.map((d) => ({ division: d.name, kind, teams: [] }));
  const byName = new Map(groups.map((g) => [g.division, g]));
  const unassigned = [];
  for (const t of teamStats) {
    const div = teamToDiv.get(t.name);
    if (div != undefined && byName.has(div)) byName.get(div).teams.push(t);
    else unassigned.push(t);
  }
  if (unassigned.length) groups.push({ division: 'Unassigned', kind, teams: unassigned });
  return groups.filter((g) => g.teams.length > 0);
}

// Every group as a view: { name, kind, phase, teams: Set }. A name used by
// more than one row (the same bracket name in two phases) is one view.
function viewList(structure) {
  const byName = new Map();
  for (const d of structureGroups(structure)) {
    const name = String(d.name).trim();
    let v = byName.get(name);
    if (!v) { v = { name, kind: isDivision(d) ? 'division' : 'bracket', phase: isDivision(d) ? '' : String(d.phase), teams: new Set() }; byName.set(name, v); }
    for (const t of d.teams || []) v.teams.add(String(t));
  }
  // Divisions first (the wider cut), then brackets, each in the order given.
  return [...byName.values()].filter((v) => v.teams.size > 0)
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'division' ? -1 : 1));
}

// Round report rows (with stage/phase + color) from an aggregate.
function roundRows(agg, roundToPhase, isPower) {
  return sortRoundLabels(agg.rounds.keys()).map((r) => {
    const row = agg.rounds.get(r);
    const ph = roundToPhase.get(r);
    let powers = 0;
    for (const g of agg.games) if (g.round === r) for (const t of g.teams) for (const p of t.players) for (const [v, c] of p.ac) if (isPower(v)) powers += c;
    return { ...row, powers, phase: ph?.name || '', color: ph?.color || null };
  });
}

// Rows for the Live Games view: current score, question progress, elapsed time.
// Kept out of aggregate() so half-played games never touch the real stats.
// `describeRoom(code)` -> { name, readers } fills in what the export doesn't
// carry: the room's friendly name and who is reading in it. Optional, so the
// stats stay computable from the exports alone.
export function liveGameRows(liveMatches, describeRoom = () => null) {
  return liveMatches.map((m) => {
    const qbj = m?.qbj || m;
    const teams = (Array.isArray(qbj.match_teams) ? qbj.match_teams : []).map((mt) => {
      let tossupPoints = 0;
      for (const mp of mt?.match_players || []) {
        for (const ac of mp?.answer_counts || []) tossupPoints += num(ac?.answer?.value) * num(ac?.number);
      }
      const name = mt?.team?.name || '?';
      return { name, total: tossupPoints + num(mt?.bonus_points) + extraPoints(mt) + rulingAdjustment(qbj, name) };
    });
    const room = String(qbj._room ?? '');
    const about = (room && describeRoom(room)) || {};
    return {
      round: String(qbj._round ?? ''),
      room,
      roomName: about.name || '',
      readers: Array.isArray(about.readers) ? about.readers : [],
      currentQuestion: num(qbj._currentQuestion) || 0,
      tuh: num(qbj.tossups_read),
      regulation: num(qbj._regulationTossupCount) || 0,
      startedAt: num(qbj._startedAt) || 0,
      updatedAt: num(m?.savedAt) || 0,
      teams,
    };
  }).sort((a, b) => {
    const na = Number(a.round), nb = Number(b.round);
    const byRound = Number.isFinite(na) && Number.isFinite(nb) ? na - nb : a.round.localeCompare(b.round);
    return byRound || a.room.localeCompare(b.room);
  });
}

// --- protests ----------------------------------------------------------------
// MODAQ records protests as structured sentences in the match notes:
//   Tossup protest on tossup #4. Team "X" protested because of this reason: "R".
//   Bonus protest on bonus #4. Team "X" protested part 2 because of this reason: "R".
// Parse them back out and judge each one: while the game is live it's pending;
// once final, a protest by the winner can't change the result (moot), and a
// protest by the loser matters only if a generous best-case swing could still
// tie or flip the game.
const TOSSUP_PROTEST_RE = /^Tossup protest on tossup #(\d+)\. Team "(.*)" protested because of this reason: "([\s\S]*)"\.$/;
const BONUS_PROTEST_RE = /^Bonus protest on bonus #(\d+)\. Team "(.*)" protested part (\d+) because of this reason: "([\s\S]*)"\.$/;

export function matchTeamTotals(qbj) {
  return (Array.isArray(qbj.match_teams) ? qbj.match_teams : []).map((mt) => {
    let tossupPoints = 0;
    for (const mp of mt?.match_players || []) {
      for (const ac of mp?.answer_counts || []) tossupPoints += num(ac?.answer?.value) * num(ac?.number);
    }
    const name = mt?.team?.name || '?';
    return { name, total: tossupPoints + num(mt?.bonus_points) + extraPoints(mt) + rulingAdjustment(qbj, name) };
  });
}

// Best-case points a single protest could swing, erring toward "still matters":
// the protesting team gains the biggest tossup + a full bonus, AND the opponent
// loses the same if the ruling takes the question away from them.
function maxSwing(qbj, type) {
  let maxTossup = 10;
  let negRefund = 0;
  let hasBonuses = false;
  for (const mt of qbj.match_teams || []) {
    if (num(mt?.bonus_points) > 0) hasBonuses = true;
    for (const mp of mt?.match_players || []) {
      for (const ac of mp?.answer_counts || []) {
        const v = num(ac?.answer?.value);
        if (v > maxTossup) maxTossup = v;
        if (v < 0) negRefund = Math.max(negRefund, -v);
      }
    }
  }
  // Nobody need have scored on one yet: a bonus that was protested was read.
  if (type === 'bonus') return 30;
  if ((qbj.match_questions || []).some((q) => q?.bonus?.question || q?.bonus?.parts?.length)) hasBonuses = true;
  const bonus = hasBonuses ? 30 : 0;
  return 2 * (maxTossup + bonus) + negRefund;
}

// The notes' entries. A reason typed on several lines is one protest: lines
// after one that isn't finished yet belong to it.
function noteLines(notes) {
  const out = [];
  let open = false;
  for (const line of notes.replace(/\r\n?/g, '\n').split('\n')) {
    const starts = /^(Tossup|Bonus) (protest on|thrown out on) /.test(line);
    if (open && !starts) out[out.length - 1] += `\n${line}`;
    else out.push(line);
    const last = out[out.length - 1];
    open = /^(Tossup|Bonus) protest on /.test(last) && !TOSSUP_PROTEST_RE.test(last) && !BONUS_PROTEST_RE.test(last);
  }
  return out;
}

export function protestRows(allMatches) {
  const rows = [];
  for (const m of allMatches) {
    const qbj = m?.qbj || m;
    if (!qbj || typeof qbj.notes !== 'string') continue;
    const live = qbj._inProgress === true;
    const teams = matchTeamTotals(qbj);
    for (const line of noteLines(qbj.notes)) {
      const tossup = line.match(TOSSUP_PROTEST_RE);
      const bonusM = tossup ? null : line.match(BONUS_PROTEST_RE);
      if (!tossup && !bonusM) continue;
      const type = tossup ? 'tossup' : 'bonus';
      const [question, team, part, reason] = tossup
        ? [num(tossup[1]), tossup[2], null, tossup[3]]
        : [num(bonusM[1]), bonusM[2], num(bonusM[3]), bonusM[4]];

      // A director's ruling settles the protest; otherwise judge it from the
      // (adjustment-corrected) score.
      const rulings = qbj._protestRulings && typeof qbj._protestRulings === 'object' ? qbj._protestRulings : {};
      const ruling = rulings[`${type}|${question}|${part || 0}|${team}`] || null;
      let status = 'pending'; // game still live: everything is undecided
      if (ruling) {
        status = ruling.status; // upheld | denied
      } else if (!live && teams.length === 2) {
        const margin = Math.abs(teams[0].total - teams[1].total);
        const winner = teams[0].total > teams[1].total ? teams[0].name
          : teams[1].total > teams[0].total ? teams[1].name : null;
        if (winner === null) status = 'matters'; // tied game: any protest matters
        else if (team === winner) status = 'moot'; // winner's protest can't flip the result
        else status = margin <= maxSwing(qbj, type) ? 'matters' : 'moot';
      }

      rows.push({
        round: String(qbj._round ?? ''),
        room: String(qbj._room ?? ''),
        live,
        type,
        question,
        part,
        team,
        reason,
        teams,
        status,
        ruling,
      });
    }
  }
  return rows.sort((a, b) => {
    const order = { pending: 0, matters: 1, upheld: 2, denied: 3, moot: 4 };
    const na = Number(a.round), nb = Number(b.round);
    const byRound = Number.isFinite(na) && Number.isFinite(nb) ? na - nb : a.round.localeCompare(b.round);
    return (order[a.status] - order[b.status]) || byRound || a.question - b.question;
  });
}

// What the games' bonuses look like (for the .yft, whose rules have to fit):
// parts, the most one part was worth, and whether they bounced back.
function bonusRules(matches) {
  let parts = 0, perPart = 0, bounceBack = false;
  for (const m of matches) {
    const qbj = m?.qbj || m;
    if ((qbj?.match_teams || []).some((mt) => mt?.bonus_bounceback_points != null)) bounceBack = true;
    for (const q of Array.isArray(qbj?.match_questions) ? qbj.match_questions : []) {
      for (const b of [q?.bonus, q?.replacement_bonus]) {
        const list = Array.isArray(b?.parts) ? b.parts : [];
        parts = Math.max(parts, list.length);
        for (const p of list) {
          perPart = Math.max(perPart, num(p?.controlled_points), num(p?.bounceback_points));
          if (num(p?.bounceback_points) > 0) bounceBack = true;
        }
      }
    }
  }
  return { parts: parts || 3, perPart: perPart || 10, bounceBack };
}

export function computeStats(allMatches, structure, describeRoom) {
  // Half-played games (live syncs) get their own view; every regular report —
  // the YellowFruit-style set — sees only final games.
  const matches = [];
  const liveMatches = [];
  for (const m of allMatches) {
    const qbj = m?.qbj || m;
    if (qbj?._inProgress === true) liveMatches.push(m);
    else matches.push(m);
  }

  const global = aggregate(matches);
  // A 0-point answer (a buzz that earned nothing) isn't a scoring column in
  // YellowFruit or anywhere else.
  const answerValues = [...global.answerValues].filter((v) => v !== 0).sort((a, b) => b - a);
  const positiveValues = [...global.answerValues].filter((v) => v > 0).sort((a, b) => a - b);
  const getValue = positiveValues.length ? positiveValues[0] : 10;
  const isPower = (v) => v > getValue;
  const allRounds = sortRoundLabels(global.rounds.keys());

  const phaseDefs = buildPhaseList(structure, allRounds);
  const roundToPhase = new Map();
  for (const ph of phaseDefs) for (const r of ph.roundSet) roundToPhase.set(r, ph);

  // Per-phase aggregation (records within the phase).
  const phases = phaseDefs.map((ph) => {
    const phaseMatches = matches.filter((m) => ph.roundSet.has(String((m?.qbj || m)._round ?? '')));
    const agg = aggregate(phaseMatches);
    const teamStats = [...agg.teams.values()];
    const players = [...agg.players.values()].filter((p) => p.tuh > 0);
    return {
      name: ph.name, color: ph.color,
      rounds: sortRoundLabels(ph.roundSet),
      groups: groupTeams(teamStats, ph.name, structure),
      players,
    };
  });

  // Round report rows (with stage/phase + color) and scoreboard grouping.
  const rounds = roundRows(global, roundToPhase, isPower);

  // Scoreboard: phases → rounds → games.
  const gamesByRound = new Map();
  for (const g of global.games) { if (!gamesByRound.has(g.round)) gamesByRound.set(g.round, []); gamesByRound.get(g.round).push(g); }
  const scoreboard = phaseDefs.map((ph) => ({
    name: ph.name, color: ph.color,
    rounds: sortRoundLabels(ph.roundSet).filter((r) => gamesByRound.has(r)).map((r) => ({ round: r, games: gamesByRound.get(r) })),
  })).filter((ph) => ph.rounds.length > 0);

  const anyTies = [...global.teams.values()].some((t) => t.ties > 0);

  // Round numbers as YellowFruit gives them (the .yft export uses these too):
  // in order across the phases, a round already called by a number keeping it
  // where it can.
  const roundNumbers = new Map();
  let next = 1;
  const taken = new Set();
  for (const ph of phases) {
    for (const label of ph.rounds) {
      if (roundNumbers.has(label)) continue;
      const own = roundNumberOf(label);
      let n = own != null ? Number(own) : NaN;
      if (!Number.isFinite(n) || n < next || taken.has(n)) n = next;
      roundNumbers.set(label, n);
      taken.add(n);
      next = n + 1;
    }
  }
  // Bonuses: the caller may know the format; otherwise, did anyone score one.
  const useBonuses = [...global.teams.values()].some((t) => t.bonusPoints > 0);

  return {
    answerValues, getValue, isPower, anyTies, useBonuses, bonusRules: bonusRules(matches),
    phases, rounds, scoreboard, roundNumbers,
    liveGames: liveGameRows(liveMatches, describeRoom),
    teamsGlobal: [...global.teams.values()],
    playersGlobal: [...global.players.values()],
    roundToPhase: (r) => roundToPhase.get(String(r)),
    views: viewList(structure),
    // The round report for games involving these teams (see viewStats).
    roundsFor: (teamSet) => roundRows(aggregate(matches.filter((m) => {
      const qbj = m?.qbj || m;
      return (qbj?.match_teams || []).some((mt) => teamSet.has(mt?.team?.name || '?'));
    })), roundToPhase, isPower),
  };
}

// The report narrowed to one view (a division or a bracket): its teams'
// standings, their players, the games they played, their rounds. Records are
// the teams' own, so a bracket's standings read as in the full report.
// Unknown name: null.
export function viewStats(stats, name) {
  const view = (stats.views || []).find((v) => v.name === name);
  if (!view) return null;
  const has = (team) => view.teams.has(team);
  const phases = stats.phases.map((ph) => {
    const own = ph.groups.filter((g) => g.division === view.name);
    const groups = (own.length ? own : ph.groups.map((g) => ({ ...g, teams: g.teams.filter((t) => has(t.name)) })))
      .filter((g) => g.teams.length > 0);
    return { ...ph, groups, players: ph.players.filter((p) => has(p.team)) };
  }).filter((ph) => ph.groups.length > 0);
  const scoreboard = stats.scoreboard.map((ph) => ({
    ...ph,
    rounds: ph.rounds.map((r) => ({ ...r, games: r.games.filter((g) => g.teams.some((t) => has(t.name))) })).filter((r) => r.games.length > 0),
  })).filter((ph) => ph.rounds.length > 0);
  return {
    ...stats,
    view,
    phases, scoreboard,
    rounds: stats.roundsFor(view.teams),
    teamsGlobal: stats.teamsGlobal.filter((t) => has(t.name)),
    playersGlobal: stats.playersGlobal.filter((p) => has(p.team)),
    liveGames: stats.liveGames.filter((g) => g.teams.some((t) => has(t.name))),
  };
}
