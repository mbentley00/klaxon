// The team phone: /tp/CODE/gameday?key=SECRET. One per team, face up on the
// table while the match is played on physical buzzers (see server/gameday.js).
// The socket sends this team's match whenever it changes (null between
// matches); everything shown between matches is read over REST, and read again
// when the server says some of it changed. Director updates are only on the
// between-matches screen: nothing but the match shows while a team is playing.
import { api, $ } from './util.js';

const code = location.pathname.split('/')[2].toUpperCase();
const key = new URLSearchParams(location.search).get('key') || '';
const TEAM_KEY = `bz_gameday:${code}`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const store = (fn) => { try { return fn(); } catch { return null; } };

// Which phone this is, so it keeps its team through a reload. Its own id:
// the browser's player id is seen by rooms, and this one holds the team.
const phoneId = store(() => localStorage.getItem('bz_gamedayPhone')) || (() => {
  const id = (crypto.randomUUID && crypto.randomUUID()) || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  store(() => localStorage.setItem('bz_gamedayPhone', id));
  return id;
})();

const S = {
  team: store(() => localStorage.getItem(TEAM_KEY)) || null,
  match: null,      // the match being played, or null
  info: null,       // what's shown between matches
  tab: 'next',
  sheet: null,      // 'list' | 'protests' | 'new'
  form: null,       // the protest being made: { n, part, why }
  drafts: {},       // statements not saved yet, by protest
  note: '',         // what went wrong, on the open sheet
  scores: null,     // the scores last drawn, to mark a change
  opened: new Set() // protests whose opening has already brought the sheet up
};

// The same reasons, in the same words, as server/protests.js.
const REASONS = [
  ['rejected', 'A correct answer was rejected'],
  ['ambiguous', 'The question is ambiguous. Our answer is also correct'],
  ['too-specific', 'The listed answer is too specific for the clues'],
  ['no-answer', 'The question has no single correct answer'],
  ['prompt', 'We should have been prompted'],
  ['opponent', 'The other team scored with a wrong answer'],
  ['other', 'Other']
];
const ERRORS = {
  cooldown: 'Wait a few seconds before lodging another protest.',
  not_started: 'That question hasn’t been played yet.',
  no_question: 'That question hasn’t been played yet.',
  no_match: 'This match is over. Tell the moderator.',
  too_many: 'This match has too many protests. Tell the moderator.',
  not_open: 'The moderator has closed this protest.',
  not_lodged: 'The moderator has already opened this protest.',
  too_fast: 'Wait a few seconds before saving again.',
  too_many_edits: 'This statement can’t be changed again.',
  empty: 'Write a statement first.',
  no_room: 'Your next room isn’t set yet.'
};
const errorText = (e) => ERRORS[e] || 'That didn’t go through. Try again.';

// ---- words -------------------------------------------------------------------
const signed = (n) => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0');
const plain = (n) => (n < 0 ? `−${-n}` : String(n));
const roundName = (r) => (/^\d+$/.test(String(r ?? '').trim()) ? `Round ${r}` : String(r ?? ''));
const roomName = (r) => (/^\d+$/.test(r) ? `room ${r}` : r);
const clock = (t) => {
  const [h, m] = t.split(':').map(Number);
  return `${(h + 11) % 12 + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};
const posted = (at) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
// A lone "A" or "B" never wraps onto a line of its own.
const team = (n) => esc(n).replace(/ (\S{1,2})$/, ' $1');

// ---- the match ----------------------------------------------------------------
function scoreHtml(m) {
  const order = [m.me, ...m.teams.map((_, i) => i).filter((i) => i !== m.me)];
  const best = Math.max(...m.scores), tied = m.scores.filter((s) => s === best).length > 1;
  return `<div class="gd-score${m.teams.length > 2 ? ' gd-many' : ''}">${order.map((i) => {
    const n = m.scores[i] ?? 0, name = m.teams[i];
    const changed = S.scores && S.scores[i] !== undefined && S.scores[i] !== n;
    return `<div class="gd-side${n === best && !tied ? ' lead' : ''}"><div class="gd-nm${name.length > 18 ? ' long' : ''}"><span>${team(name)}</span><small>${i === m.me ? 'Your team' : 'Opponent'}</small></div>`
      + `<div class="gd-n${plain(n).length > 3 ? ' long' : ''}${changed ? ' gd-pop' : ''}">${plain(n)}</div></div>`;
  }).join('')}</div>`;
}

// The middle of the screen: the note while there is one, else what just happened.
function bandHtml(m) {
  const row = m.rows.find((r) => r.n === m.current);
  const buzzes = row?.buzzes || [];
  const get = buzzes.find((b) => b.points > 0);
  const miss = get ? null : buzzes.at(-1);
  const left = m.teams.map((_, i) => i).filter((i) => !buzzes.some((b) => b.team === i));
  const still = miss && left.length
    ? (left.includes(m.me) ? 'Your team can still buzz.' : `${left.map((i) => team(m.teams[i])).join(' and ')} can still buzz.`) : '';
  const band = (big, small = '', head = '') => `<div class="gd-band" role="status">${head ? `<span class="gd-mut">${head}</span>` : ''}<div class="big">${big}</div>${small ? `<span>${small}</span>` : ''}</div>`;
  if (m.note) {
    return `<div class="gd-band note" role="status"><span>Note for this tossup</span><div class="big${m.note.length > 60 ? ' long' : ''}">${esc(m.note)}</div>`
      + `${miss ? `<span>${team(m.teams[miss.team])} ${signed(miss.points)}. ${still}</span>` : ''}</div>`;
  }
  const buzz = (b) => `${esc(b.player)} <span class="${b.points > 0 ? 'gd-good' : 'gd-bad'}">${signed(b.points)}</span>`;
  const got = (r, b, reading) => band(buzz(b), reading ? `Bonus for ${team(m.teams[b.team])}`
    : `${team(m.teams[b.team])}${r.bonus ? `, ${r.bonus.total} on the bonus` : ''}`, r.n === m.current ? '' : `Tossup ${r.n}`);
  if (get) return got(row, get, m.bonusTeam === get.team && !row.bonus?.total);
  if (miss) return left.length ? band(buzz(miss), still) : band(`No one got tossup ${m.current}`);
  if (!m.sheet) return m.bonusTeam >= 0 ? band(`Bonus for ${team(m.teams[m.bonusTeam])}`) : band(`Tossup ${m.current}`);
  if (m.current <= 1) return band(`Tossup ${m.current || 1}`);
  const last = m.rows.find((r) => r.n === m.current - 1), lastGet = last?.buzzes.find((b) => b.points > 0);
  if (last?.thrownOut && !lastGet) return band(`Tossup ${last.n} was thrown out`);
  return lastGet ? got(last, lastGet, false) : band(`No one got tossup ${m.current - 1}`);
}

// Points on each question: ours above the line, theirs below.
function runHtml(m) {
  if (!m.sheet) return '';
  const total = Math.max(m.total, m.current, 1);
  const points = (r, mine) => r.buzzes.filter((b) => (b.team === m.me) === mine).reduce((a, b) => a + b.points, 0)
    + (r.bonus && (r.bonus.team === m.me) === mine ? r.bonus.total : 0);
  const top = Math.max(45, ...m.rows.flatMap((r) => [points(r, true), points(r, false)]));
  const bar = (p) => `<u${p < 0 ? ' class="neg"' : ''} style="height:${p < 0 ? 14 : Math.round(p / top * 100)}%"></u>`;
  const cols = Array.from({ length: total }, (_, i) => {
    const r = m.rows.find((x) => x.n === i + 1);
    return `<i${i + 1 === m.current ? ' class="now"' : ''}>${r ? bar(points(r, true)) + bar(points(r, false)) : '<u style="height:0"></u><u style="height:0"></u>'}</i>`;
  });
  return `<button class="gd-run" data-a="sheet" data-v="list" aria-label="Points on each tossup, your team above the line. Open the question list">${cols.join('')}</button>`
    + `<div class="gd-key"><span>Your team above, opponent below</span><span>${total} tossups</span></div>`;
}

// (Teams are matched as the server does: case and punctuation aside.)
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const mine = (m, p) => norm(p.byTeam) === norm(m.teams[m.me]);
const needsUs = (p) => p.status === 'open' && !p.statements.some((s) => s.mine);
function chipHtml(m) {
  const l = m.protests;
  if (!l.length) return '';
  const due = l.find(needsUs);
  const text = due ? `Write your statement on ${due.part} ${due.cycle}`
    : l.length > 1 ? `${l.length} protests in this match`
      : `${mine(m, l[0]) ? 'Your' : `${team(l[0].byTeam)}’s`} protest on ${l[0].part} ${l[0].cycle} is lodged`;
  return `<button class="gd-chip${due ? ' due' : ''}" data-a="sheet" data-v="protests">${text}</button>`;
}

function matchHtml(m) {
  const tossup = m.total && m.current > m.total ? `Overtime, tossup ${m.current}` : `Tossup ${m.current || 1}${m.total ? ` of ${m.total}` : ''}`;
  return `<div class="gd-top"><span>${[roundName(m.round), roomName(m.room.name)].filter(Boolean).map(esc).join(', ')}</span><b>${tossup}</b></div>`
    + `<div class="gd-main">${scoreHtml(m)}${bandHtml(m)}</div>${chipHtml(m)}`
    + `<div class="gd-mt"><div>${runHtml(m)}</div><div class="gd-act">${m.sheet ? '<button data-a="sheet" data-v="list">Questions</button>' : ''}<button class="primary" data-a="new">Protest</button></div></div>`;
}

// ---- sheets over the match ------------------------------------------------------
const STATUS = {
  lodged: 'Lodged. The moderator opens it for statements at the break.',
  open: 'Open. Both teams can write a statement.',
  filed: 'Recorded for the tournament director.'
};
function protestCard(m, p) {
  const said = p.statements.find((s) => s.mine);
  const id = `gd-say-${esc(p.id)}`;
  return `<div class="gd-card"><div><h3>${p.part === 'bonus' ? 'Bonus' : 'Tossup'} ${p.cycle}, ${mine(m, p) ? 'your protest' : `protest by ${team(p.byTeam)}`}</h3>`
    + `<p>${esc(p.reason || 'No reason given')}</p><p class="gd-mut gd-sm">${STATUS[p.status] || ''}</p></div>`
    + p.statements.map((s) => `<div class="gd-say"><strong>${s.side === 'for' ? 'For' : 'Against'}, ${s.mine || s.name === 'Team phone' ? team(s.team) : `${esc(s.name)} (${team(s.team)})`}</strong><br>${esc(s.text)}</div>`).join('')
    + (p.status === 'open' ? `<div><label for="${id}">${said ? 'Change your statement' : mine(m, p) ? 'Why the protest should stand' : 'Why the ruling was right'}</label>`
      + `<textarea id="${id}" rows="4" maxlength="1500" data-draft="${esc(p.id)}">${esc(S.drafts[p.id] ?? said?.text ?? '')}</textarea>`
      + `<button class="primary" data-a="say" data-v="${esc(p.id)}">Save statement</button></div>` : '')
    + (p.status === 'lodged' && mine(m, p) ? `<button class="link-btn" data-a="withdraw" data-v="${esc(p.id)}">Withdraw protest</button>` : '')
    + '</div>';
}

function sheetHtml(m) {
  const wrap = (title, body, foot = '') => `<div class="gd-top"><h2 id="gd-sheet-title">${title}</h2><button data-a="close">Close</button></div>`
    + `<div class="gd-body">${S.note ? `<p class="msg bad" role="alert">${S.note}</p>` : ''}${body}</div>${foot}`;
  if (S.sheet === 'protests') return wrap('Protests', `<div class="gd-cards">${[...m.protests].reverse().map((p) => protestCard(m, p)).join('') || '<p>No protests in this match.</p>'}</div>`);
  const can = new Map(m.played.map((p) => [p.n, p]));
  if (S.sheet === 'list') {
    const rows = [...m.rows].reverse().map((r) => `<div class="gd-q"><b>${r.n}</b><div>`
      + (r.buzzes.map((b) => `${esc(b.player)} <b class="${b.points > 0 ? 'gd-good' : 'gd-bad'}">${signed(b.points)}</b> <span class="gd-mut gd-sm">${team(m.teams[b.team])}</span><br>`).join('')
        || `${r.thrownOut ? 'Thrown out' : r.n === m.current ? 'Being read' : 'No one answered'}<br>`)
      + (r.bonus && (r.n !== m.current || r.bonus.total) ? `Bonus ${r.bonus.total} <span class="gd-mut gd-sm">${team(m.teams[r.bonus.team])}</span><br>` : '')
      + `<span class="gd-mut gd-sm">${[m.me, ...m.teams.map((_, i) => i).filter((i) => i !== m.me)].map((i) => plain(r.scores[i])).join('–')}</span></div>`
      + `${can.has(r.n) ? `<button data-a="new" data-v="${r.n}">Protest</button>` : ''}</div>`).join('');
    return wrap('Questions', `<div>${rows || '<p>Nothing has been read yet.</p>'}</div>${rows ? `<section><h3>Your players</h3>${matchPlayers(m)}</section>` : ''}`);
  }
  // A new protest
  const f = S.form, l = m.played.map((p) => p.n);
  if (!l.length || !f) return wrap('New protest', '<p>Nothing to protest yet. You can protest a question once someone has answered it.</p>');
  const at = l.indexOf(f.n), row = m.rows.find((r) => r.n === f.n);
  const b = row?.buzzes.at(-1), bonus = f.part === 'bonus' && row?.bonus;
  const what = bonus ? `${team(m.teams[row.bonus.team])} ${row.bonus.total}` : b ? `${esc(b.player)} ${signed(b.points)}` : '';
  const reason = REASONS.find(([id]) => id === f.why)?.[1];
  const dup = m.protests.some((p) => mine(m, p) && p.cycle === f.n && p.part === f.part && p.reason === reason);
  return wrap('New protest',
    `<div class="gd-pick"><button data-a="q" data-v="${l[at - 1] ?? ''}" aria-label="Earlier question"${at < 1 ? ' disabled' : ''}>‹</button>`
    + `<div><strong>${f.part === 'bonus' ? 'Bonus' : 'Tossup'} ${f.n}</strong>${what}</div>`
    + `<button data-a="q" data-v="${l[at + 1] ?? ''}" aria-label="Later question"${at >= l.length - 1 ? ' disabled' : ''}>›</button></div>`
    + (can.get(f.n)?.bonus ? `<div class="seg">${[['tossup', 'Tossup'], ['bonus', 'Bonus']].map(([v, t]) => `<button data-a="part" data-v="${v}" class="${f.part === v ? 'on' : ''}" aria-pressed="${f.part === v}">${t}</button>`).join('')}</div>` : '')
    + `<div class="gd-why" role="radiogroup" aria-label="Reason">${REASONS.map(([id, t]) => `<label><input type="radio" name="gd-why" id="gd-why-${id}" value="${id}"${f.why === id ? ' checked' : ''}>${esc(t)}</label>`).join('')}</div>`,
    `<p class="gd-foot gd-sm">${dup ? 'Your team has already lodged this one.' : 'Play goes on. You write your statement at the break.'}</p>`
    + `<div class="gd-act"><button class="primary" data-a="lodge"${!f.why || dup ? ' disabled' : ''}>Lodge protest</button></div>`);
}

function playerTable(values, players) {
  return `<table><thead><tr><th>Player</th>${values.map((v) => `<th>${plain(v)}</th>`).join('')}<th>Points</th></tr></thead><tbody>`
    + players.map((p) => `<tr><td>${esc(p.name)}</td>${p.counts.map((c) => `<td>${c}</td>`).join('')}<td><b>${plain(p.points)}</b></td></tr>`).join('') + '</tbody></table>';
}
function matchPlayers(m) {
  const buzzes = m.rows.flatMap((r) => r.buzzes);
  const values = [...new Set(buzzes.map((b) => b.points))].filter(Boolean).sort((a, b) => b - a);
  const names = [...new Set(buzzes.filter((b) => b.team === m.me).map((b) => b.player))];
  if (!names.length) return '<p class="gd-mut">No one on your team has buzzed yet.</p>';
  const players = names.map((name) => {
    const own = buzzes.filter((b) => b.team === m.me && b.player === name).map((b) => b.points);
    return { name, counts: values.map((v) => own.filter((x) => x === v).length), points: own.reduce((a, x) => a + x, 0) };
  });
  return playerTable(values, players.sort((a, b) => b.points - a.points));
}

// ---- between matches --------------------------------------------------------------
const RULING = {
  upheld: 'Upheld by the director.', denied: 'Denied by the director. The score stands.',
  moot: 'Doesn’t change the result.', matters: 'With the director.', pending: 'With the director.'
};
const RESULT = { W: ['Beat', 'Won', 'gd-good'], L: ['Lost to', 'Lost', 'gd-bad'], T: ['Tied', 'Tied', ''] };

function nextHtml(i) {
  const n = i.next >= 0 ? i.rounds[i.next] : null;
  let top;
  if (!n) top = `<div class="gd-where"><div class="vs">${i.rounds.length ? 'Your next round isn’t posted yet' : 'No schedule yet'}</div><div>It shows up here when the director posts it.</div></div>`;
  else if (n.bye) top = `<div class="gd-where"><strong>${esc(roundName(n.round))}</strong><div class="rm lg">Bye</div><div>Your team has this round off.</div></div>`;
  else {
    const short = /^room\s+(\S.{0,4})$/i.exec(n.room?.name || '')?.[1] || n.room?.name || '';
    top = `<div class="gd-where${n.movedFrom ? ' moved' : ''}"><strong>${esc(roundName(n.round))}${n.movedFrom ? ` has moved from ${esc(roomName(n.movedFrom))}` : short !== n.room?.name ? ', room' : ''}</strong>`
      + (short ? `<div class="rm${short.length > 4 ? ' lg' : ''}">${esc(short)}</div>` : '')
      + (n.room?.place ? `<div>${esc(n.room.place)}</div>` : '')
      + `<div class="vs">${team(n.opponent)}${i.oppRecord ? `, ${i.oppRecord}` : ''}</div>`
      + (n.time ? `<div><strong>${clock(n.time)}</strong>${n.timeWas ? `, moved from ${clock(n.timeWas)}` : ''}</div>` : '') + '</div>';
  }
  const l = i.last;
  return top
    + (S.note ? `<p class="msg bad" role="alert">${S.note}</p>` : '')
    + (n?.room ? `<button class="gd-here${i.here ? '' : ' primary'}" data-a="here" aria-pressed="${i.here}">${i.here ? 'The moderator knows you’re here' : 'We’re in the room'}</button>` : '')
    + (i.messages.length ? `<section><h3>From the director</h3>${i.messages.map((m) => `<div class="gd-li post">${esc(m.text)}<div class="gd-mut gd-sm">${posted(m.at)}</div></div>`).join('')}</section>` : '')
    + (l ? `<section><h3>${esc(roundName(l.round))}</h3><div class="gd-li"><span>${(RESULT[l.result.result] || RESULT.T)[0]} ${team(l.opponent)}</span><b>${plain(l.result.points)}–${plain(l.result.oppPoints)}</b></div>`
      + i.protests.map((p) => `<div class="gd-li post"><strong>${p.mine ? 'Your' : `${team(p.team)}’s`} protest on ${p.type} ${p.question}</strong><div>${RULING[p.status] || ''}</div></div>`).join('') + '</section>' : '')
    + `<button class="link-btn" data-a="leave">Change team</button>`;
}

function dayHtml(i) {
  if (!i.rounds.length) return '<p>No schedule yet.</p>';
  return `<ul>${i.rounds.map((r, k) => {
    const res = r.result && (RESULT[r.result.result] || RESULT.T);
    return `<li class="gd-li${k === i.next ? ' next' : ''}"><span><b>${esc(roundName(r.round))}${k === i.next ? ', next' : ''}</b><br>${r.bye ? 'Bye' : team(r.opponent)}</span>`
      + `<span>${res ? `<b class="${res[2]}">${res[1]}</b><br>${plain(r.result.points)}–${plain(r.result.oppPoints)}`
        : [r.room ? `<b>${esc(r.room.name)}</b>` : '', r.time ? clock(r.time) : ''].filter(Boolean).join('<br>')}</span></li>`;
  }).join('')}</ul>`;
}
function standingsHtml(i) {
  const s = i.standings;
  if (!s) return '<p>No games are final yet.</p>';
  return `${s.title ? `<h2>${esc(s.title)}</h2>` : ''}<table><thead><tr><th>Team</th><th>W–L</th><th>PPG</th></tr></thead><tbody>`
    + s.teams.map((t, k) => `<tr${t.me ? ' class="me"' : ''}><td>${k + 1}. ${team(t.name)}</td><td>${t.record}</td><td>${t.ppg.toFixed(1)}</td></tr>`).join('') + '</tbody></table>';
}
const TABS = [['next', 'Next'], ['day', 'Schedule'], ['table', 'Standings'], ['players', 'Players']];
function betweenHtml(i) {
  const body = S.tab === 'day' ? dayHtml(i) : S.tab === 'table' ? standingsHtml(i)
    : S.tab === 'players' ? (i.players.length ? playerTable(i.values, i.players) : '<p>No games are final yet.</p>') : nextHtml(i);
  return `<div class="gd-top"><b>${team(i.team)}</b><span>${esc(i.record)}</span></div><div class="gd-body">${body}</div>`
    + `<nav class="gd-tabs" aria-label="Between rounds">${TABS.map(([k, t]) => `<button data-a="tab" data-v="${k}" aria-pressed="${S.tab === k}">${t}</button>`).join('')}</nav>`;
}

// ---- drawing ---------------------------------------------------------------------
// Keeps the place in a list, and the cursor in a statement being written, when
// the other team or the moderator changes something.
const drawn = new Map();
function fill(node, html, view) {
  const prev = drawn.get(node);
  if (prev?.html === html) return;
  const same = prev?.view === view;
  const top = same ? node.querySelector('.gd-body')?.scrollTop : 0;
  const a = document.activeElement, id = node.contains(a) ? a.id : '', sel = id && a.tagName === 'TEXTAREA' ? a.selectionStart : null;
  node.innerHTML = html;
  drawn.set(node, { html, view });
  const body = node.querySelector('.gd-body');
  if (body && top) body.scrollTop = top;
  const again = id && document.getElementById(id);
  if (again) { again.focus({ preventScroll: true }); if (sel != null) again.setSelectionRange(sel, sel); }
}
let stopped = '';
function stop(text) { stopped = text; draw(); }
function draw() {
  const m = S.match;
  $('#gd-stop').classList.toggle('hidden', !stopped);
  $('#gd-stop').textContent = stopped;
  const showing = !stopped && joined;
  $('#gd-setup').classList.toggle('hidden', stopped !== '' || joined);
  $('#gd-live').classList.toggle('hidden', !showing);
  const sheet = showing && m && S.sheet;
  $('#gd-sheet').classList.toggle('hidden', !sheet);
  $('#gd-live').inert = !!sheet;
  if (showing) {
    if (m) fill($('#gd-live'), matchHtml(m), 'match');
    else if (S.info) fill($('#gd-live'), betweenHtml(S.info), S.tab);
    else fill($('#gd-live'), '<div class="gd-body"><p>Loading…</p></div>', 'loading');
  }
  if (sheet) fill($('#gd-sheet'), sheetHtml(m), S.sheet);
  else { $('#gd-sheet').textContent = ''; drawn.delete($('#gd-sheet')); }
  S.scores = m ? [...m.scores] : null;
}

// ---- the server ------------------------------------------------------------------
let joined = false;
const socket = io({ transports: ['websocket', 'polling'] });
const ask = (event, payload) => new Promise((resolve) => {
  socket.timeout(8000).emit(event, payload, (err, res) => resolve(err ? { error: 'timeout' } : res || { error: 'error' }));
});

async function readInfo() {
  if (!joined) return;
  const t = S.team;
  try {
    const i = await api('GET', `/api/tournaments/${code}/gameday/team?key=${encodeURIComponent(key)}&team=${encodeURIComponent(t)}`);
    if (joined && S.team === t) { S.info = i; draw(); }
  } catch (e) {
    if (e.message === 'gameday_off') closed();
    // Otherwise: keep what's on screen, and read it again next time.
  }
}
function closed() { joined = false; stop('Team phones are off for this tournament.'); }

function setMatch(m) {
  const before = S.match;
  S.match = m;
  if (!m) { S.sheet = null; S.form = null; S.note = ''; if (before) { S.tab = 'next'; S.opened.clear(); S.drafts = {}; readInfo(); } }
  else {
    // The moderator has opened a protest: time to write, on both teams' phones.
    for (const p of m.protests) {
      if (p.status !== 'open' || S.opened.has(p.id)) continue;
      S.opened.add(p.id);
      if (needsUs(p)) { S.sheet = 'protests'; S.note = ''; }
    }
    if (S.form && !m.played.some((p) => p.n === S.form.n)) S.form = null;
  }
  draw();
}

const NO_ANSWER = new Set(['timeout', 'error', 'server_error']);
let retry = null;
function retryJoin(t) {
  clearTimeout(retry);
  retry = setTimeout(() => { if (!joined && S.team === t && socket.connected) join(t); }, 3000);
}

async function join(t, takeover = false) {
  clearTimeout(retry);
  const r = await ask('table_join', { tournament: code, key, team: t, phoneId, takeover });
  if (r.ok) {
    S.team = r.team;
    joined = true;
    stopped = '';
    store(() => localStorage.setItem(TEAM_KEY, r.team));
    document.title = `${r.team} — Klaxon`;
    setMatch(r.match);
    keepScreenOn();
    readInfo();
    return true;
  }
  if (r.error === 'bad_key') stop('This link doesn’t work. Ask the director for the team phone link.');
  else if (r.error === 'gameday_off') closed();
  else if (NO_ANSWER.has(r.error)) {
    // The server didn't answer. The connection may well be up, so nothing else
    // would ever ask again.
    if (S.team === t) retryJoin(t);
    else $('#gd-setup-msg').textContent = 'That didn’t go through. Try again.';
  }
  else { forget(); await choose(r.error === 'taken' ? `Another phone has ${t}.` : ''); }
  return false;
}
function forget() {
  joined = false;
  S.team = S.info = S.match = null;
  store(() => localStorage.removeItem(TEAM_KEY));
}

async function choose(message = '') {
  let g;
  try { g = await api('GET', `/api/tournaments/${code}/gameday?key=${encodeURIComponent(key)}`); }
  catch (e) {
    if (e.message === 'gameday_off') closed();
    else if (e.message === 'bad_key' || e.message === 'not_found') stop('This link doesn’t work. Ask the director for the team phone link.');
    else stop('Can’t reach Klaxon. Check the connection.');
    return;
  }
  stopped = '';
  $('#gd-name').textContent = g.name;
  $('#gd-setup-msg').textContent = message || (g.teams.length ? '' : 'No teams yet. Ask the director to add the roster.');
  $('#gd-teams').innerHTML = g.teams.map((t) => `<li><button data-a="team" data-v="${esc(t.name)}"${t.taken ? ' data-taken="1"' : ''}>${esc(t.name)}${t.taken ? '<small>Has a phone</small>' : ''}</button></li>`).join('');
  draw();
}

let wasUp = false;
socket.on('connect', () => {
  $('#gd-offline').classList.add('hidden');
  wasUp = true;
  if (S.team) join(S.team); else if (stopped || $('#gd-setup').classList.contains('hidden')) choose();
});
const down = () => $('#gd-offline').classList.remove('hidden');
socket.on('disconnect', down);
socket.on('connect_error', () => { if (wasUp || S.team) down(); else stop('Can’t reach Klaxon. Check the connection.'); });
socket.on('table_match', (m) => { if (joined) setMatch(m); });
socket.on('gameday_news', (n) => { if (n?.on === false) closed(); else if (joined) readInfo(); else if (S.team) join(S.team); });
socket.on('table_replaced', ({ team: t } = {}) => { forget(); choose(`Another phone took over for ${t}.`); });
// The server times our connection on every page; answer it.
socket.on('srv_ping', (_p, ack) => { if (typeof ack === 'function') ack(); });

// Standings and the schedule move on without this team doing anything.
setInterval(() => { if (document.visibilityState === 'visible' && !S.match) { if (joined) readInfo(); else if (stopped && socket.connected && !S.team) choose(); } }, 60000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  // A phone that slept can hold a dead connection without knowing.
  if (!socket.connected) socket.connect(); else if (S.team) join(S.team);
  keepScreenOn();
});

// Keep the screen on while it has a team (see room.js, which does the same).
let lock = null, locking = false;
async function keepScreenOn() {
  if (!joined || lock || locking || !navigator.wakeLock || document.visibilityState !== 'visible') return;
  locking = true;
  try {
    const l = await navigator.wakeLock.request('screen');
    l.addEventListener('release', () => { if (lock === l) lock = null; });
    lock = l;
  } catch { /* refused (low battery); asked again on the next tap */ }
  locking = false;
}
document.addEventListener('pointerdown', keepScreenOn, { passive: true });

// ---- taps --------------------------------------------------------------------------
const act = {
  async team(v, b) {
    if (b.dataset.taken && b.dataset.sure !== '1') {
      b.dataset.sure = '1';
      b.querySelector('small').textContent = 'Tap again to use this one';
      return;
    }
    b.disabled = true;
    if (!await join(v, b.dataset.taken === '1')) b.disabled = false;
  },
  tab(v) { S.tab = v; S.note = ''; },
  sheet(v) { S.sheet = v; S.note = ''; },
  close() { S.sheet = null; S.note = ''; },
  new(v) {
    const n = Number(v) || S.match.played.at(-1)?.n;
    S.form = n ? { n, part: 'tossup', why: '' } : null;
    S.sheet = 'new';
    S.note = '';
  },
  q(v) { S.form = { ...S.form, n: Number(v), part: 'tossup' }; },
  part(v) { S.form = { ...S.form, part: v }; },
  async lodge(_v, b) {
    b.disabled = true;
    const r = await ask('table_protest', { cycle: S.form.n, part: S.form.part, reason: S.form.why });
    S.note = r.ok ? '' : errorText(r.error);
    if (r.ok) { S.sheet = null; S.form = null; }
    drawn.delete($('#gd-sheet'));
  },
  async withdraw(v) { const r = await ask('table_withdraw', { id: v }); S.note = r.ok ? '' : errorText(r.error); },
  async say(v, b) {
    const text = document.getElementById(`gd-say-${v}`).value;
    b.disabled = true;
    const r = await ask('table_statement', { id: v, text });
    S.note = r.ok ? '' : errorText(r.error);
    if (r.ok) delete S.drafts[v];
    drawn.delete($('#gd-sheet'));
  },
  async here(_v, b) {
    b.disabled = true;
    const r = await ask('table_here', { here: !S.info.here });
    S.note = r.ok ? '' : errorText(r.error);
    drawn.delete($('#gd-live'));
    await readInfo();
  },
  async leave() { await ask('table_leave', {}); forget(); await choose(); }
};
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-a]');
  if (!b || b.disabled) return;
  await act[b.dataset.a]?.(b.dataset.v, b);
  draw();
});
document.addEventListener('change', (e) => { if (e.target.name === 'gd-why' && S.form) { S.form.why = e.target.value; draw(); } });
document.addEventListener('input', (e) => { if (e.target.dataset.draft) S.drafts[e.target.dataset.draft] = e.target.value; });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && S.sheet) { act.close(); draw(); } });
