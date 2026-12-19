// ---------------------------------------------------------------------------
// YellowFruit import. A director who fixes games locally in YellowFruit can
// upload their .yft file (a QB-schema tournament JSON) and have those games
// override the matching synced MODAQ exports.
//
// YellowFruit 4 saves { version, objects: [tournament] }; older schema files are
// the tournament itself. The tournament: phases[] -> rounds[] -> matches[], where any
// object may be replaced by a { $ref: id } pointer to an object defined
// elsewhere in the file (teams live under registrations, answer types under
// scoring_rules). YellowFruit writes snake_case per the schema, but we accept
// its internal camelCase too, since its own parser does.
// ---------------------------------------------------------------------------

import { matchTeamTotals, roundNumberOf, rulingAdjustment } from './stats.js';

const norm = (v) => String(v ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

// The tournament object of the file, whichever way it was saved.
function tournamentOf(fileObj) {
  const root = Array.isArray(fileObj) ? { objects: fileObj } : fileObj;
  if (Array.isArray(root.phases)) return root;
  const objects = Array.isArray(root.objects) ? root.objects.filter((o) => o && typeof o === 'object') : [];
  return objects.find((o) => o.type === 'Tournament' && Array.isArray(o.phases)) || objects.find((o) => Array.isArray(o.phases)) || root;
}

// Property access tolerant of either naming convention.
const p = (obj, snake, camel) => (obj?.[snake] !== undefined ? obj[snake] : obj?.[camel]);

// Build an id -> object index of everything in the file, so $refs resolve.
function indexIds(root) {
  const byId = new Map();
  (function walk(o) {
    if (Array.isArray(o)) { o.forEach(walk); return; }
    if (o && typeof o === 'object') {
      if (typeof o.id === 'string') byId.set(o.id, o);
      for (const v of Object.values(o)) walk(v);
    }
  })(root);
  return byId;
}

// Parse the uploaded YF tournament into [{ round, teamKey, match }] where
// `match` is a MODAQ-style QBJ our stats engine already understands.
export function parseYellowFruit(fileObj) {
  if (!fileObj || typeof fileObj !== 'object') throw new Error('bad_yf_file');
  const byId = indexIds(fileObj);
  const deref = (o) => (o && typeof o === 'object' && typeof o.$ref === 'string' ? (byId.get(o.$ref) ?? o) : o);

  const games = [];
  for (const phase0 of tournamentOf(fileObj).phases || []) {
    const phase = deref(phase0);
    for (const round0 of phase?.rounds || []) {
      const round = deref(round0);
      const yfNumber = round?.number ?? p(round, 'YfData', 'yfData')?.number;
      // Klaxon's own .yft numbers the rounds and keeps each one's label as its
      // packet's name (see yft.js).
      const packet = (round?.packets || []).map((x) => deref(x)?.name).find(Boolean);
      const label = String(packet ?? yfNumber ?? round?.name ?? '');
      for (const m0 of round?.matches || []) {
        const m = deref(m0);
        const matchTeams0 = p(m, 'match_teams', 'matchTeams');
        if (!m || !Array.isArray(matchTeams0) || matchTeams0.length === 0) continue;

        let forfeit = false;
        const match_teams = matchTeams0.map((mt0) => {
          const mt = deref(mt0);
          if (p(mt, 'forfeit_loss', 'forfeitLoss') === true) forfeit = true;
          const team = deref(mt?.team);
          const match_players = (p(mt, 'match_players', 'matchPlayers') || []).map((mp0) => {
            const mp = deref(mp0);
            const player = deref(mp?.player);
            const answer_counts = (p(mp, 'answer_counts', 'answerCounts') || []).map((ac0) => {
              const ac = deref(ac0);
              const answerType = deref(p(ac, 'answer_type', 'answerType') ?? ac?.answer);
              return { number: Number(ac?.number) || 0, answer: { value: Number(answerType?.value) || 0 } };
            });
            return {
              player: { name: String(player?.name ?? '?') },
              tossups_heard: Number(p(mp, 'tossups_heard', 'tossupsHeard')) || 0,
              answer_counts,
            };
          });
          // YellowFruit 4 stores the team's total and leaves the bonuses to be
          // worked out from it; older files give them outright.
          const bounce = p(mt, 'bonus_bounceback_points', 'bonusBouncebackPoints');
          const lightning = num(p(mt, 'lightning_points', 'lightningPoints'));
          const points = p(mt, 'points', 'points');
          const tossups = match_players.reduce((n, mp) => n + mp.answer_counts.reduce((x, ac) => x + ac.number * ac.answer.value, 0), 0);
          const overTimeBuzzes = (p(p(mt, 'YfData', 'yfData'), 'overTimeBuzzes', 'overtimeBuzzes') || []).map((ac0) => {
            const ac = deref(ac0);
            return { number: num(ac?.number), answer: { value: num(deref(p(ac, 'answer_type', 'answerType') ?? ac?.answer)?.value) } };
          }).filter((ac) => ac.number);
          return {
            team: { name: String(team?.name ?? '?') },
            bonus_points: points != null ? num(points) - tossups - num(bounce) - lightning : num(p(mt, 'bonus_points', 'bonusPoints')),
            ...(bounce != null ? { bonus_bounceback_points: num(bounce) } : {}),
            ...(lightning ? { lightning_points: lightning } : {}),
            ...(num(p(mt, 'correct_tossups_without_bonuses', 'correctTossupsWithoutBonuses'))
              ? { correct_tossups_without_bonuses: num(p(mt, 'correct_tossups_without_bonuses', 'correctTossupsWithoutBonuses')) } : {}),
            match_players,
            ...(overTimeBuzzes.length ? { YfData: { overTimeBuzzes } } : {}),
          };
        });
        if (forfeit) continue; // forfeits carry no stats

        games.push({
          round: label,
          yfNumber: Number(yfNumber ?? round?.name),
          // Other names the round may have here: the packet it was read on.
          names: [packet, m.packets, round?.name].filter((x) => typeof x === 'string' && x),
          teamKey: teamKey(match_teams),
          match: {
            tossups_read: Number(p(m, 'tossups_read', 'tossupsRead')) || 0,
            ...(num(p(m, 'overtime_tossups_read', 'overtimeTossupsRead')) ? { overtime_tossups_read: num(p(m, 'overtime_tossups_read', 'overtimeTossupsRead')) } : {}),
            match_teams,
            match_questions: [],
            // (What the .yft export writes there says nothing about the game.)
            notes: typeof m.notes === 'string' && m.notes.trim() && m.notes !== 'Exported from Klaxon' ? m.notes : undefined,
          },
        });
      }
    }
  }
  return games;
}

const teamKey = (matchTeams) => (matchTeams || []).map((mt) => norm(mt?.team?.name || '?')).sort().join('\n');

// A game's score sheet, for telling a game the director changed from one that
// only went to YellowFruit and back: each team's total and each player's line.
const sheetOf = (match) => JSON.stringify([num(match.tossups_read), matchTeamTotals(match)
  .map((t, i) => [norm(t.name), t.total, (match.match_teams[i].match_players || [])
    .map((mp) => [norm(mp?.player?.name), (mp?.answer_counts || []).map((ac) => [num(ac?.answer?.value), num(ac?.number)])
      .filter(([v, n]) => v && n).sort((a, b) => b[0] - a[0])])
    .filter(([, counts]) => counts.length).sort((a, b) => (a[0] < b[0] ? -1 : 1))])
  .sort((a, b) => (a[0] < b[0] ? -1 : 1))]);

// What this tournament calls the round a game is in. YellowFruit numbers its
// rounds, and ours may be "Round 3" or a packet's name: `roundNumbers` is the
// numbering the .yft export gave them (label -> number), `labels` every round
// known here.
function roundHere(game, labels, roundNumbers) {
  const known = [...labels];
  for (const name of [game.round, ...game.names]) {
    const hit = known.find((l) => l === name) ?? known.find((l) => norm(l) === norm(name));
    if (hit != null) return hit;
  }
  for (const [label, n] of roundNumbers) if (n === game.yfNumber) return label;
  const same = known.filter((l) => Number(roundNumberOf(l)) === game.yfNumber);
  return same.length === 1 ? same[0] : game.round;
}

// Match the YF games against the existing synced exports (pass removed ones
// too, or they come back as new games): same round and same teams -> that game
// is overridden in place (keeping its room, so the file it came from is
// replaced). One that is the same already is left alone: an import has only
// the totals, so writing it over would cost the game its buzzes. Games the
// server has never seen are added under a synthetic "YF" room.
export function planImport(yfGames, existingExports, { labels = [], roundNumbers = new Map() } = {}) {
  const plan = [];
  const here = new Set([...labels, ...existingExports.map((e) => String(e.qbj?._round ?? ''))].map(String).filter(Boolean));
  const rooms = new Set(existingExports.map((e) => String(e.qbj?._room ?? '').toUpperCase()));
  const taken = new Set();   // two games between the same teams in a round are two games
  let n = 1;
  for (const g of yfGames) {
    const round = roundHere(g, here, roundNumbers);
    const hit = existingExports.find((e) => !taken.has(e)
      && String(e.qbj?._round ?? '') === round && teamKey(e.qbj?.match_teams) === g.teamKey);
    if (!hit) {
      while (rooms.has(`YF${n}`)) n++;
      plan.push({ action: 'add', room: `YF${n++}`, round, match: g.match });
      continue;
    }
    taken.add(hit);
    const { _inProgress, _currentQuestion, _startedAt, ...stored } = hit.qbj;
    const match = { ...g.match, match_teams: g.match.match_teams.map((mt) => {
      // Our spelling of the team, so it stays one team in the stats. And the
      // ruling on a protest is kept with the game and added to its score, so
      // it comes out of a total that has it already.
      const name = stored.match_teams.find((x) => norm(x?.team?.name) === norm(mt.team.name)).team.name;
      return { ...mt, team: { name }, bonus_points: mt.bonus_points - rulingAdjustment(stored, name) };
    }) };
    if (sheetOf({ ...match, _protestRulings: stored._protestRulings }) === sheetOf(stored)) {
      // (Still marked live here, and over in YellowFruit: now it's final.)
      plan.push({ action: _inProgress === true ? 'update' : 'same', room: String(stored._room || 'YF'), round, match: stored });
      continue;
    }
    // YF files usually carry no notes; don't let the override erase the
    // protest/notes record the synced game accumulated. (The director's rulings
    // are kept by saveExport.)
    if (match.notes === undefined && typeof stored.notes === 'string') match.notes = stored.notes;
    plan.push({ action: 'update', room: String(stored._room || 'YF'), round, match });
  }
  return plan;
}
