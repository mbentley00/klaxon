// ---------------------------------------------------------------------------
// YellowFruit-style HTML stat report generator. Renders the stats from
// stats.js into the same report set YellowFruit produces (Standings,
// Individuals, Scoreboard, Team Detail, Player Detail, Round Report), matching
// its layout, columns, tooltips, styling, and inter-page links.
//
// The director's structure (stats.js) splits it: phases as YellowFruit's
// stages, standings by bracket or division, individuals by division. The
// served pages can also be narrowed to one division or bracket (a "view").
// ---------------------------------------------------------------------------

// servedOnly pages appear on the live site but stay out of the downloadable
// zip, which keeps the pristine YellowFruit report set.
const PAGES = [
  { key: 'standings', label: 'Standings' },
  { key: 'individuals', label: 'Individuals' },
  { key: 'games', label: 'Scoreboard' },
  { key: 'teamdetail', label: 'Team Detail' },
  { key: 'playerdetail', label: 'Player Detail' },
  { key: 'rounds', label: 'Round Report' },
  { key: 'live', label: 'Live Games', servedOnly: true },
];

// YellowFruit's exact stylesheet (from its generated reports).
const STYLE = `<style>
HTML{
font-family: Roboto, sans-serif;
}
table{
font-size: 11pt;
border-spacing: 0;
border-collapse: collapse;
}
td{
padding: 5px;
}
tr:nth-child(even){
background-color: #f2f2f2;
}
.headerAndDivider{
display: flex;
flex-direction: row;
margin: 18px 0;
}
.scoreboardRoundHeader{
width: 71%;
position: sticky;
top: 0;
background-color: white;
padding-bottom: 10px;
margin-bottom: -10px;
}
.boxScoreAnchor{
padding-top: 30px;
}
.boxScoreTitle{
width: 71%;
}
.inlineDivider{
flex-grow: 1;
height: 1px;
background-color: #9f9f9f;
align-self: center;
}
ul{
margin: 0;
}
.smallText{
font-size: 10pt;
}
.headerAndDivider h2{
margin: 0;
}
.boxScoreTable{
display: flex;
gap: 15px;
align-items: flex-start;
}
.pseudoTFoot{
border-top: 1px solid #909090;
background-color: #ffffff !important;
}
.floatingTOC{
top: 150px;
right: 35px;
position: fixed;
padding-right: 5px;
background-color: #cccccc;
box-shadow: 4px 4px 7px #999999;
line-height: 1.5;
z-index: 99;
}
.floatingTOC ul{
list-style-type: none;
padding-inline-start: 20px;
}
@media screen and (min-width: 800px) {
.fwBelow800px{
width: 60%;
}
}
@media screen and (min-width: 1000px) {
.fwBelow1000px{
width: 80%;
}
}
</style>`;

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const anchor = (s) => String(s ?? '').replace(/[^A-Za-z0-9]/g, '');
const teamAnchor = (team) => anchor(team);
const playerAnchor = (team, name) => `${anchor(team)}-${anchor(name)}`;
const truncTeam = (name, n = 35) => (name.length > n ? name.slice(0, n) + '...' : name);

const f1 = (v) => (Number.isFinite(v) ? v.toFixed(1) : '0.0');
const f2 = (v) => (Number.isFinite(v) ? v.toFixed(2) : '0.00');
const f3 = (v) => (Number.isFinite(v) ? v.toFixed(3) : '0.000');
const pct = (v) => `${Math.round((Number.isFinite(v) ? v : 0) * 100)}%`;

// `label` is plain text (a team's name, in a box score): escaped here.
const th = (label, { align, width, abbr } = {}) => {
  const a = align ? ' align="right"' : '';
  const w = width ? ` width="${width}"` : '';
  const inner = abbr ? `<abbr title="${esc(abbr)}">\n${esc(label)}\n</abbr>` : esc(label);
  return `<td${a}${w}><b>\n${inner}\n</b></td>`;
};
const td = (content, { align, width } = {}) => {
  const a = align ? ' align="right"' : '';
  const w = width ? ` width="${width}"` : '';
  return `<td${a}${w}>${content}</td>`;
};

// `link(page, anchor)` differs between the served pages (route paths) and the
// downloadable zip (YellowFruit-style filenames); the caller supplies it, along
// with the page set its navigation should offer (the zip omits servedOnly ones).
function navBar(link, title, pages) {
  const cells = pages.map((p) => `<td    ><a HREF=${link(p.key)}>${p.label}</a></td>`).join('\n');
  return `<table border=0  width=100%>
<tr>
${cells}
</tr>
</table>
<h1 id=#top>
${title}
</h1>`;
}

function pageShell(title, link, body, pages = PAGES) {
  return `<HTML>
<HEAD>
<title>
${title}
</title>
</HEAD>
<BODY>
${navBar(link, title, pages)}
${STYLE}
<div style="font-size: 11pt; text-size-adjust: none;">
${body}
</div>
</BODY>
</HTML>`;
}

function sectionHeader(text) {
  return `<div class="headerAndDivider">
<h2>
${esc(text)}&nbsp;
</h2>
<div class="inlineDivider">

</div>
</div>`;
}

// Assign ranks with "=" for ties, given rows pre-sorted by `keyOf` (descending).
function withRanks(rows, keyOf) {
  const ranks = [];
  let lastKey = null;
  let lastRank = 0;
  rows.forEach((row, i) => {
    const key = keyOf(row);
    let rank;
    if (i > 0 && key === lastKey) rank = lastRank;
    else { rank = i + 1; lastRank = rank; lastKey = key; }
    ranks.push(rank);
  });
  // Mark ties (a rank shared by >1 row) with a trailing "=".
  const counts = new Map();
  for (const r of ranks) counts.set(r, (counts.get(r) || 0) + 1);
  return ranks.map((r) => (counts.get(r) > 1 ? `${r}=` : `${r}`));
}

// A game with a protest nobody has ruled on that could still change who won.
// On the served pages only: the zip keeps YellowFruit's own report.
const CONTESTED = 'Unresolved protest that could change the result';
const star = (stats, x) => (stats.markProtests && x?.contested ? `<abbr title="${CONTESTED}">*</abbr>` : '');
const starNote = (stats, any) => (stats.markProtests && any ? `<p class="smallText">
* ${CONTESTED}.
</p>` : '');

const pp20 = (points, tuh) => (tuh > 0 ? (points / tuh) * 20 : 0);
const ppb = (bonusPoints, bonuses) => (bonuses > 0 ? bonusPoints / bonuses : 0);
const winPct = (t) => {
  const g = t.wins + t.losses + t.ties;
  return g > 0 ? (t.wins + 0.5 * t.ties) / g : 0;
};

// --- Standings -------------------------------------------------------------
function standingsTable(teams, stats, link) {
  const valueCols = stats.answerValues;
  const sorted = [...teams].sort((a, b) => winPct(b) - winPct(a) || pp20(b.totalPoints, b.tuh) - pp20(a.totalPoints, a.tuh));
  const ranks = withRanks(sorted, (t) => `${winPct(t).toFixed(6)}`);
  const header = `<tr>
${th('Rank', { width: '3%' })}
${th('Team', { width: '25%' })}
${th('W', { align: true, width: '4%' })}
${th('L', { align: true, width: '3%' })}
${stats.anyTies ? th('T', { align: true, width: '3%' }) : ''}
${th('Pct', { align: true, width: '7%', abbr: 'Win percentage' })}
${th('PP20TUH', { align: true, width: '8%', abbr: 'Points scored in regulation per 20 regulation tossups heard' })}
${valueCols.map((v) => th(String(v), { align: true, width: '5%' })).join('\n')}
${th('TUH', { align: true, width: '6%', abbr: 'Tossups heard in regulation' })}
${th('PPB', { align: true, width: '7%', abbr: 'Points per bonus' })}
</tr>`;
  const rows = sorted.map((t, i) => `<tr>
${td(ranks[i])}
${td(`<a HREF=${link('teamdetail', teamAnchor(t.name))}>${esc(t.name)}</a>${star(stats, t.gameLog.find((g) => g.contested))}`)}
${td(String(t.wins), { align: true })}
${td(String(t.losses), { align: true })}
${stats.anyTies ? td(String(t.ties), { align: true }) : ''}
${td(f3(winPct(t)), { align: true })}
${td(f1(pp20(t.totalPoints, t.tuh)), { align: true })}
${valueCols.map((v) => td(String(t.ac.get(v) || 0), { align: true })).join('\n')}
${td(String(t.tuh), { align: true })}
${td(f2(ppb(t.bonusPoints, t.bonusesHeard)), { align: true })}
</tr>`).join('\n');
  return `<table  class=fwBelow1000px >
${header}
${rows}
</table>`;
}

// Under the standings: the games the asterisks are about, each once.
function contestedGames(phase, stats, link) {
  if (!stats.markProtests) return '';
  const games = new Map();
  for (const t of phase.groups.flatMap((g) => g.teams)) {
    for (const g of t.gameLog) {
      if (g.contested) games.set(`${g.round}|${g.gameIndex}`, { ...g, team: t.name });
    }
  }
  if (!games.size) return '';
  return `\n${starNote(stats, true)}
<ul class="smallText">
${[...games.values()].map((g) => `<li>
Round ${esc(g.round)}: <a HREF=${link('games', `Match_${anchor(g.round)}_${g.gameIndex}`)}>${[[g.team, g.points], [g.opponent, g.oppPoints]].sort((a, b) => b[1] - a[1]).map(([n, p]) => `${esc(n)} ${p}`).join(', ')}</a>*
</li>`).join('\n')}
</ul>`;
}

export function renderStandings(stats, link, pages) {
  const body = stats.phases.map((phase) => {
    const groups = phase.groups.map((g) => {
      const divHeader = g.division ? `<h3>\n${esc(g.division)}\n</h3>` : '';
      return `${divHeader}
${standingsTable(g.teams, stats, link)}`;
    }).join('\n');
    return `${sectionHeader(phase.name)}
${groups}${contestedGames(phase, stats, link)}`;
  }).join('\n');
  return pageShell('Standings', link, body, pages);
}

// --- Individuals -----------------------------------------------------------
export function renderIndividuals(stats, link, pages) {
  const valueCols = stats.answerValues;
  const header = `<tr>
${th('Rank')}
${th('Player')}
${th('Team')}
${th('GP', { align: true, abbr: 'Games played' })}
${valueCols.map((v) => th(String(v), { align: true, width: '5%' })).join('\n')}
${th('TUH', { align: true, abbr: 'Tossups heard' })}
${th('PP20TUH', { align: true, abbr: 'Points per 20 tossups heard' })}
</tr>`;
  // Divisions (a Varsity and a JV field) rank their players apart; brackets,
  // pools within one phase, don't.
  const divisions = (stats.views || []).filter((v) => v.kind === 'division');
  const divisionOf = new Map();
  for (const v of divisions) for (const t of v.teams) if (!divisionOf.has(t)) divisionOf.set(t, v.name);
  const table = (list) => {
    const players = [...list].sort((a, b) => pp20(b.points, b.tuh) - pp20(a.points, a.tuh));
    const ranks = withRanks(players, (p) => pp20(p.points, p.tuh).toFixed(6));
    const rows = players.map((p, i) => `<tr>
${td(ranks[i])}
${td(`<a HREF=${link('playerdetail', playerAnchor(p.team, p.name))}>${esc(p.name)}</a>`)}
${td(`<a HREF=${link('teamdetail', teamAnchor(p.team))}>${esc(truncTeam(p.team))}</a>`)}
${td(f1(p.gp), { align: true })}
${valueCols.map((v) => td(String(p.ac.get(v) || 0), { align: true })).join('\n')}
${td(String(p.tuh), { align: true })}
${td(f2(pp20(p.points, p.tuh)), { align: true })}
</tr>`).join('\n');
    return `<table  class=fwBelow1000px >
${header}
${rows}
</table>`;
  };
  const body = stats.phases.map((phase) => {
    if (!divisions.length) return `${sectionHeader(phase.name)}\n${table(phase.players)}`;
    const groups = [...divisions.map((v) => v.name), 'Unassigned'].map((name) => ({
      name, players: phase.players.filter((p) => (divisionOf.get(p.team) || 'Unassigned') === name),
    })).filter((g) => g.players.length);
    return `${sectionHeader(phase.name)}\n${groups.map((g) => `<h3>\n${esc(g.name)}\n</h3>\n${table(g.players)}`).join('\n')}`;
  }).join('\n');
  return pageShell('Individuals', link, body, pages);
}

// --- Round Report ----------------------------------------------------------
export function renderRounds(stats, link, pages) {
  const rounds = stats.rounds;
  const hasPhases = stats.phases.length > 1 || (stats.phases[0] && stats.phases[0].name !== 'All Games');
  const header = `<tr>
${th('Round', { width: '10%' })}
${hasPhases ? th('Stage', { width: '15%' }) : ''}
${th('Games', { align: true, width: '10%' })}
${th('Pts/Tm/20TUH', { align: true, width: '9%', abbr: 'Points per team per 20 tossups heard' })}
${th('TU Powered', { align: true, width: '9%', abbr: 'Percentage of tossups powered by either team' })}
${th('TU Converted', { align: true, width: '9%', abbr: 'Percentage of tossups answered correctly by either team' })}
${th('Negs/Tm/20TUH', { align: true, width: '9%', abbr: 'Incorrect tossup interrupts per team per 20 tossups heard' })}
${th('PPB', { align: true, width: '9%', abbr: 'Points per bonus' })}
</tr>`;

  let tGames = 0, tTeamPoints = 0, tTeamTuh = 0, tPowers = 0, tPositives = 0, tNegs = 0, tTossups = 0, tBonusPts = 0, tBonuses = 0;
  const rows = rounds.map((r) => {
    tGames += r.games; tTeamPoints += r.teamPoints; tTeamTuh += r.teamTuh;
    tPowers += r.powers; tPositives += r.positives; tNegs += r.negs; tTossups += r.tossups;
    tBonusPts += r.bonusPoints; tBonuses += r.bonuses;
    const stageCell = hasPhases
      ? (r.color ? `<td style="background-color:${r.color}30">\n${esc(r.phase)}\n</td>` : td(esc(r.phase)))
      : '';
    return `<tr>
${td(`<a HREF=${link('games', 'Round-' + anchor(r.round))}>${esc(r.round)}</a>`)}
${stageCell}
${td(String(r.games), { align: true })}
${td(f1(pp20(r.teamPoints, r.teamTuh)), { align: true })}
${td(pct(r.tossups > 0 ? r.powers / r.tossups : 0), { align: true })}
${td(pct(r.tossups > 0 ? r.positives / r.tossups : 0), { align: true })}
${td(f1(pp20(r.negs, r.teamTuh)), { align: true })}
${td(f2(ppb(r.bonusPoints, r.bonuses)), { align: true })}
</tr>`;
  }).join('\n');

  const total = `<tr class=pseudoTFoot>
${td('<b>\nTotal\n</b>')}
${hasPhases ? td('<b>\n\n</b>') : ''}
${td(`<b>\n${tGames}\n</b>`, { align: true })}
${td(`<b>\n${f1(pp20(tTeamPoints, tTeamTuh))}\n</b>`, { align: true })}
${td(`<b>\n${pct(tTossups > 0 ? tPowers / tTossups : 0)}\n</b>`, { align: true })}
${td(`<b>\n${pct(tTossups > 0 ? tPositives / tTossups : 0)}\n</b>`, { align: true })}
${td(`<b>\n${f1(pp20(tNegs, tTeamTuh))}\n</b>`, { align: true })}
${td(`<b>\n${f2(ppb(tBonusPts, tBonuses))}\n</b>`, { align: true })}
</tr>`;

  const body = `<table   >
${header}
${rows}
${total}
</table>`;
  return pageShell('Round Report', link, body, pages);
}

// --- Scoreboard (games) ----------------------------------------------------
export function renderScoreboard(stats, link, pages) {
  const multiPhase = stats.scoreboard.length > 1 || (stats.scoreboard[0] && stats.scoreboard[0].name !== 'All Games');

  // TOC grouped by phase.
  const tocItems = stats.scoreboard.map((ph) => {
    const phaseLi = multiPhase ? `<li>\n${esc(ph.name)}\n</li>` : '';
    const roundLis = ph.rounds.map((r) => `<li>
&nbsp;&nbsp;<a HREF=#Round-${anchor(r.round)}>Round ${esc(r.round)}</a>
</li>`).join('\n');
    return `${phaseLi}\n${roundLis}`;
  }).join('\n');
  const toc = `<div class="floatingTOC">
<ul>
${tocItems}
</ul>
</div>`;

  const valueCols = stats.answerValues;
  const boxTeam = (team, tuh) => {
    const head = `<tr>
${th(truncTeam(team.name, 25))}
${th('TUH', { align: true })}
${valueCols.map((v) => th(String(v), { align: true, width: '5%' })).join('\n')}
${th('Tot', { align: true, width: '8%' })}
</tr>`;
    const rows = team.players.map((p) => `<tr>
${td(esc(p.name))}
${td(String(p.tuh), { align: true })}
${valueCols.map((v) => td(String(p.ac.get(v) || 0), { align: true })).join('\n')}
${td(String(p.points), { align: true })}
</tr>`).join('\n');
    const totAc = new Map();
    let totTuh = 0;
    for (const p of team.players) { totTuh += p.tuh; for (const [v, c] of p.ac) totAc.set(v, (totAc.get(v) || 0) + c); }
    const foot = `<tr class=pseudoTFoot>
${td('<b>Total</b>')}
${td(`<b>${tuh}</b>`, { align: true })}
${valueCols.map((v) => td(`<b>${totAc.get(v) || 0}</b>`, { align: true })).join('\n')}
${td(`<b>${team.players.reduce((n, p) => n + p.points, 0)}</b>`, { align: true })}
</tr>${team.adjustment ? `
<tr>
<td colspan=${valueCols.length + 2}>Protest ruling</td>
${td(`${team.adjustment > 0 ? '+' : ''}${team.adjustment}`, { align: true })}
</tr>` : ''}`;
    return `<table   width=35%>
${head}
${rows}
${foot}
</table>`;
  };

  const renderRound = (r, phaseName) => {
    const gamesHtml = r.games.map((g, i) => {
      const gi = g.gameIndex ?? i;   // its own place, so links hold in a narrowed view
      const sorted = [...g.teams].sort((a, b) => b.total - a.total);
      const title = sorted.map((t) => `${esc(t.name)} ${t.total}`).join(', ')
        + star(stats, g)
        + (g.live ? ' <span style="color:#c62828;font-size:.8em">&#9679; in progress</span>' : '');
      const anchorId = `Match_${anchor(r.round)}_${gi}`;
      return `<div id=${anchorId} class="boxScoreAnchor">

</div>
<h3 class="boxScoreTitle">
${title}
</h3>
${starNote(stats, g.contested)}<p>
Tossups read: ${g.tuh}
</p>
<div class="boxScoreTable">
${g.teams.map((t) => boxTeam(t, g.tuh)).join('\n')}
</div>`;
    }).join('\n');
    return `<div id=Round-${anchor(r.round)}>

</div>
<div class="headerAndDivider scoreboardRoundHeader">
<h2>
Round ${esc(r.round)}${phaseName ? ' - ' + esc(phaseName) : ''}&nbsp;
</h2>
<div class="inlineDivider">

</div>
</div>
${gamesHtml}`;
  };

  const sections = stats.scoreboard.map((ph) =>
    ph.rounds.map((r) => renderRound(r, multiPhase ? ph.name : '')).join('\n')
  ).join('\n');

  const body = `${toc}
<div>
${sections}
</div>`;
  return pageShell('Scoreboard', link, body, pages);
}

// --- YellowFruit 4 markup helpers --------------------------------------------
// The Team Detail and Player Detail pages are ported from YellowFruit 4.0.18's
// own report code (StatReportHtml), helper for helper, so the HTML matches what
// YellowFruit writes: same tables, cells, attributes and links.
const yAttr = (o, k) => (o[k] === undefined ? '' : `${k}="${o[k]}"`);
const yX = (tag, ...kids) => `<${tag}>\n${kids.join('\n')}\n</${tag}>`;
const yJ = (tag, attrs, ...kids) => `<${tag} ${attrs.join(' ')}>\n${kids.join('\n')}\n</${tag}>`;
const yK = (o, c) => `<td ${yAttr(o, 'align')} ${yAttr(o, 'title')} ${yAttr(o, 'style')} ${yAttr(o, 'width')}>${o.bold ? yX('b', c) : c}</td>`;
const yY = (c, right, width) => { const o = { bold: true }; if (right) o.align = 'right'; if (width) o.width = width; return yK(o, c); };
const yq = (c) => yK({}, c);
const yQ = (c) => yK({ align: 'right' }, c);
const yG = (cells) => `<tr>\n${cells.join('\n')}\n</tr>`;
const yU = (cells) => `<tr class=pseudoTFoot>\n${cells.join('\n')}\n</tr>`;
const yH = (rows, width, cls) => `<table  ${cls !== undefined ? `class=${cls}` : ''} ${width !== undefined ? `width=${width}` : ''}>\n${rows.join('\n')}\n</table>`;
const yA = (href, text) => `<a HREF=${href}>${text}</a>`;
const yAbbr = (label, title) => yJ('abbr', [`title="${title}"`], label);
const MDASH = '&mdash;';
// YellowFruit's Team.getTruncatedName: 35 characters, trimmed, then "...".
const yTrunc = (name, n = 35) => (name.length <= n ? name : `${name.substring(0, n).trim()}...`);
const REG_TUH = 20;
const ABBR = {
  tuh: () => yAbbr('TUH', 'Tossups heard'),
  bhrd: () => yAbbr('BHrd', 'Bonuses heard'),
  bpts: () => yAbbr('BPts', 'Points scored on bonuses'),
  ppb: () => yAbbr('PPB', 'Points per bonus'),
  gp: () => yAbbr('GP', 'Games played'),
  pptuh: () => yAbbr(`PP${REG_TUH}TUH`, `Points per ${REG_TUH} tossups heard`),
};

// The shared pieces of a game row: round number, stage, opponent, W/L, score.
function detailContext(stats, link) {
  const multiPhase = (stats.phases || []).length >= 2;
  const roundNo = (r) => String(stats.roundNumbers?.get(r) ?? r);
  const stageCell = (r) => {
    const ph = stats.roundToPhase?.(r);
    if (!ph) return yq('');
    return ph.color ? yJ('td', [`style="background-color:${ph.color}30"`], esc(ph.name)) : yq(esc(ph.name));
  };
  const teamLink = (name, full = false) => yA(link('teamdetail', teamAnchor(name)), esc(full ? name : yTrunc(name)));
  const scoreLink = (g, mine, theirs) => yA(link('games', `Match_${anchor(g.round)}_${g.gameIndex}`), `${mine} - ${theirs}`) + star(stats, g);
  const inOrder = (log) => [...log].sort((a, b) =>
    (Number(roundNo(a.round)) - Number(roundNo(b.round))) || String(a.round).localeCompare(String(b.round)) || (a.gameIndex - b.gameIndex));
  return { multiPhase, roundNo, stageCell, teamLink, scoreLink, inOrder };
}
const record = (t) => `${t.wins}-${t.losses}${t.ties ? `-${t.ties}` : ''}`;
const byUpper = (a, b) => { const x = a.toLocaleUpperCase(), y = b.toLocaleUpperCase(); return x < y ? -1 : x > y ? 1 : 0; };

// --- Team Detail -----------------------------------------------------------
export function renderTeamDetail(stats, link, pages) {
  const ctx = detailContext(stats, link);
  const values = stats.answerValues;
  const bonuses = stats.useBonuses !== false;
  const teams = [...stats.teamsGlobal].sort((a, b) => byUpper(a.name, b.name));

  const sections = teams.map((t) => {
    // Games
    const head = [yK({ bold: true, width: '5%' }, 'Round')];
    if (ctx.multiPhase) head.push(yK({ bold: true, width: '12%' }, 'Stage'));
    head.push(yY('Opponent'), yY(''), yY('Score'));
    for (const v of values) head.push(yY(String(v), true, '5%'));
    head.push(yY(ABBR.tuh(), true));
    if (bonuses) head.push(yY(ABBR.bhrd(), true), yY(ABBR.bpts(), true), yY(ABBR.ppb(), true));
    const rows = [yG(head)];
    for (const g of ctx.inOrder(t.gameLog)) {
      const c = [yq(ctx.roundNo(g.round))];
      if (ctx.multiPhase) c.push(ctx.stageCell(g.round));
      c.push(yq(ctx.teamLink(g.opponent)), yq(g.result || ''), yq(ctx.scoreLink(g, g.points, g.oppPoints)));
      for (const v of values) c.push(yQ(String(g.ac.get(v) || 0)));
      c.push(yQ(String(g.tuh)));
      if (bonuses) {
        const p = g.bonusesHeard > 0 ? (g.bonusPoints / g.bonusesHeard).toFixed(2) : '--';
        c.push(yQ(String(g.bonusesHeard)), yQ(String(g.bonusPoints)), yQ(p));
      }
      rows.push(yG(c));
    }
    const foot = [yq('')];
    if (ctx.multiPhase) foot.push(yq(''));
    foot.push(yY('Total'), yY(record(t)), yY(''));
    for (const v of values) foot.push(yY(String(t.ac.get(v) || 0), true));
    foot.push(yY(String(t.tuh), true));
    if (bonuses) {
      const p = t.bonusesHeard > 0 ? (t.bonusPoints / t.bonusesHeard).toFixed(2) : MDASH;
      foot.push(yY(String(t.bonusesHeard), true), yY(String(t.bonusPoints), true), yY(p, true));
    }
    rows.push(yU(foot));

    // Players (those who heard a tossup), best points per 20 first
    const players = stats.playersGlobal.filter((p) => p.team === t.name && p.tuh > 0)
      .sort((a, b) => (b.points / b.tuh) - (a.points / a.tuh));
    let playerTable = '';
    if (players.length) {
      const ph = [yY('Player'), yY(ABBR.gp(), true)];
      for (const v of values) ph.push(yY(String(v), true, '5%'));
      ph.push(yY(ABBR.tuh(), true, '10%'), yY(ABBR.pptuh(), true, '12%'));
      const prow = players.map((p) => {
        const c = [yq(yA(link('playerdetail', playerAnchor(p.team, p.name)), esc(p.name))), yQ(p.gp.toFixed(1))];
        for (const v of values) c.push(yQ(String(p.ac.get(v) || 0)));
        c.push(yQ(String(p.tuh)), yQ(((p.points / p.tuh) * REG_TUH).toFixed(2)));
        return yG(c);
      });
      playerTable = yH([yG(ph), ...prow], undefined, 'fwBelow800px');
    }
    return [yJ('h2', [`id=${teamAnchor(t.name)}`], esc(t.name)), yH(rows, '100%'), '<br />', playerTable].join('\n');
  }).join('\n');

  return pageShell('Team Detail', link, sections, pages);
}

// --- Player Detail ---------------------------------------------------------
export function renderPlayerDetail(stats, link, pages) {
  const ctx = detailContext(stats, link);
  const values = stats.answerValues;
  const players = [...stats.playersGlobal].sort((a, b) => byUpper(a.team, b.team) || byUpper(a.name, b.name));

  const sections = players.map((p) => {
    const head = [yK({ bold: true, width: '5%' }, 'Round')];
    if (ctx.multiPhase) head.push(yK({ bold: true, width: '15%' }, 'Stage'));
    head.push(yY('Opponent'), yY(''), yY('Score'), yY(ABBR.gp(), true));
    for (const v of values) head.push(yY(String(v), true, '5%'));
    head.push(yY(ABBR.tuh(), true), yY('Pts', true));
    const rows = [yG(head)];
    for (const g of ctx.inOrder(p.gameLog)) {
      const c = [yq(ctx.roundNo(g.round))];
      if (ctx.multiPhase) c.push(ctx.stageCell(g.round));
      c.push(yq(ctx.teamLink(g.opponent)), yq(g.result || ''), yq(ctx.scoreLink(g, g.teamPoints, g.oppPoints)));
      c.push(yQ((g.gameTuh > 0 ? g.tuh / g.gameTuh : 0).toFixed(1)));
      for (const v of values) c.push(yQ(String(g.ac.get(v) || 0)));
      c.push(yQ(String(g.tuh)), yQ(String(g.points)));
      rows.push(yG(c));
    }
    const foot = [yq('')];
    if (ctx.multiPhase) foot.push(yq(''));
    foot.push(yY('Total'), yq(''), yq(''), yY(p.gp.toFixed(1), true));
    for (const v of values) foot.push(yY(String(p.ac.get(v) || 0), true));
    foot.push(yY(String(p.tuh), true), yY(String(p.points), true));
    rows.push(yU(foot));
    return [yJ('h2', [`id=${playerAnchor(p.team, p.name)}`], esc(`${p.name}, ${p.team}`)), yH(rows, undefined, 'fwBelow1000px')].join('\n');
  }).join('\n');

  return pageShell('Player Detail', link, sections, pages);
}

// --- Live Games --------------------------------------------------------------
// Games currently being read (live syncs): score so far, question progress and
// how long they've been going. These games are excluded from every other page.
const mins = (ms) => Math.max(0, Math.round(ms / 60000));
function agoLabel(ms) {
  if (ms < 90 * 1000) return 'just now';
  return `${mins(ms)} min ago`;
}

export function renderLive(stats, link, pages) {
  const games = stats.liveGames || [];
  const now = Date.now();
  let body;
  if (games.length === 0) {
    body = `<p>
No games in progress.
</p>`;
  } else {
    const header = `<tr>
${th('Round', { width: '8%' })}
${th('Room', { width: '12%' })}
${th('Reader', { width: '14%' })}
${th('Score', { width: '30%' })}
${th('On question', { align: true, width: '14%' })}
${th('Running for', { align: true, width: '14%', abbr: 'Time since this game started syncing' })}
${th('Last update', { align: true, width: '14%' })}
</tr>`;
    const rows = games.map((g) => {
      const score = [...g.teams].sort((a, b) => b.total - a.total)
        .map((t) => `${esc(t.name)} ${t.total}`).join(', ');
      // Of the game's regulation: MODAQ counts every question in the packet as read.
      const of = g.regulation || g.tuh;
      const progress = !g.currentQuestion ? '—' : !of ? `${g.currentQuestion}`
        : g.currentQuestion > of ? `${g.currentQuestion} (overtime)` : `${g.currentQuestion} of ${of}`;
      return `<tr>
${td(esc(g.round))}
${td(esc(g.roomName || g.room))}
${td(esc((g.readers || []).join(', ')) || '—')}
${td(score)}
${td(progress, { align: true })}
${td(g.startedAt ? `${mins(now - g.startedAt)} min` : '—', { align: true })}
${td(g.updatedAt ? agoLabel(now - g.updatedAt) : '—', { align: true })}
</tr>`;
    }).join('\n');
    body = `<table  class=fwBelow1000px >
${header}
${rows}
</table>`;
  }
  return pageShell('Live Games', link, body, pages);
}

const RENDERERS = {
  standings: renderStandings,
  individuals: renderIndividuals,
  games: renderScoreboard,
  teamdetail: renderTeamDetail,
  playerdetail: renderPlayerDetail,
  rounds: renderRounds,
  live: renderLive,
};

// opts.views: the served pages' view switcher, [{ label, href, current }]:
// "All teams", then each division and bracket. Never in the zip.
export function renderReport(page, stats, link, pages = PAGES, opts = {}) {
  const fn = RENDERERS[page];
  let html = fn ? fn({ ...stats, markProtests: pages === PAGES }, link, pages) : null;
  if (html && opts.views?.length > 1) {
    const items = opts.views.map((v) => (v.current
      ? `<strong aria-current="page">${esc(v.label)}</strong>`
      : `<a HREF=${v.href}>${esc(v.label)}</a>`)).join(' &middot;\n');
    const bar = `<nav class="viewBar" aria-label="Show" style="margin: 8px 0 0; line-height: 1.8;">\nShow: ${items}\n</nav>`;
    html = html.replace('</table>\n<h1 id=#top>', `</table>\n${bar}\n<h1 id=#top>`);
  }
  if (html && stats.view) {
    const name = esc(stats.view.name);
    html = html.replace(/<h1 id=#top>\n([^<\n]*)\n<\/h1>/, (m, t) => `<h1 id=#top>\n${t} &mdash; ${name}\n</h1>`)
      .replace(/<title>\n([^<\n]*)\n<\/title>/, (m, t) => `<title>\n${t} - ${name}\n</title>`);
  }
  return html;
}

export { PAGES };
