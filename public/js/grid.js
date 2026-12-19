// The grid (/r/CODE/grid): a festivus room's audio and visual packets, played
// somewhere else, scored here. One row per player, one column per question.
// Every change goes to the server (reader_action festivus_grid), which moves
// the room's leaderboard and files the packet as a game for the day's stats.
import { staffPlayerId, recall, remember, api, $, el } from './util.js';

const code = (location.pathname.split('/')[2] || '').toUpperCase();
const socket = io({
  transports: ['websocket', 'polling'], reconnection: true,
  reconnectionDelay: 1500, reconnectionDelayMax: 15000, randomizationFactor: 1,
});
const session = () => localStorage.getItem('bz_sessionToken') || '';
const staffToken = () => recall('staffToken:' + code) || '';

let setup = null;       // GET /api/rooms/CODE/grid
let roundShown = null;  // which packet is on screen
let roomState = null;
let joined = false;
let focus = { r: 0, q: 1 };
let sendTimer = null;

$('#use-modaq').href = `/modaq?room=${code}`;
$('#play-here').href = `/r/${code}?as=player`;
$('#crumb-room').href = `/r/${code}?plain=1`;
$('#crumb-room').textContent = code;
$('#denied-link').href = `/r/${code}`;

const pill = (text, cls = '') => { const p = $('#save-pill'); p.textContent = text; p.className = `pill save-pill ${cls}`; };
const say = (text, ok = true) => { const m = $('#grid-msg'); m.textContent = text; m.className = `msg ${ok ? 'good' : 'bad'}`; };
const packet = () => setup?.packets.find((p) => p.round === roundShown) || null;
const blankGrid = (p) => ({ players: [], cells: {}, final: false, questions: p.questions });
const grid = () => { const p = packet(); if (p && !p.grid) p.grid = blankGrid(p); return p?.grid; };
// How many questions: the moderator's call (they know the packet), 20 to start.
const MAX_Q = 100;
const qCount = () => grid()?.questions || packet()?.questions || 20;
// Typed answers, as the room's staff see them (answers.forStaff on the server).
let staffAnswers = null;
const keyOf = (n) => n.replace(/\s+/g, ' ').trim().toLowerCase();

function deny(msg) {
  for (const id of ['#loading', '#grid', '#none']) $(id).classList.add('hidden');
  $('#denied-msg').textContent = msg;
  $('#denied').classList.remove('hidden');
  pill('Not staff', 'bad');
}

socket.on('connect', () => {
  socket.emit('join', {
    roomCode: code, playerId: staffPlayerId(), role: recall('staffRole:' + code) || 'reader',
    name: recall('name') || undefined, staffToken: staffToken() || undefined, sessionToken: session() || undefined,
  }, async (resp) => {
    if (!resp?.ok) return deny(resp?.error === 'no_room' ? `There's no room ${code}.` : 'Could not open the room. Try again.');
    if (resp.staffDenied || !['reader', 'co-reader'].includes(resp.role)) {
      return deny("The grid is for this room's moderator. Open your reader link first.");
    }
    remember('staffRole:' + code, resp.role);
    roomState = resp.state || null;
    joined = true;
    if (!setup) await load();
    else { pill('Saved', 'ok'); render(); }
  });
});
socket.on('disconnect', () => { joined = false; pill('Offline · reconnecting', 'bad'); });
socket.on('state', (s) => {
  const before = roomState?.queue?.[0]?.playerId || null;
  roomState = s;
  const head = s.queue?.[0]?.playerId || null;
  if (head && head !== before) beep();
  // Whoever buzzes is on the grid, so their box is there to mark.
  if (head && grid() && !grid().final) {
    const name = (s.queue[0].name || '').trim();
    if (name && !grid().players.some((x) => keyOf(x) === keyOf(name))) { grid().players.push(name); render(); send(); return; }
  }
  renderBuzz();
});

// A short tone when someone takes the buzz (the page has been clicked by then,
// so the browser lets it play).
let audio = null;
const startAudio = () => { try { audio ||= new AudioContext(); if (audio.state !== 'running') audio.resume().catch(() => {}); } catch { /* no sound, no harm */ } };
for (const ev of ['pointerdown', 'touchend', 'click', 'keydown']) window.addEventListener(ev, startAudio, { passive: true });
async function beep() {
  try {
    if (!audio) return;
    if (audio.state !== 'running') {
      const asked = Date.now();
      await audio.resume();
      if (audio.state !== 'running' || Date.now() - asked > 1000) return;
    }
    const o = audio.createOscillator(), g = audio.createGain();
    o.frequency.value = 880; g.gain.setValueAtTime(0.15, audio.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.25);
    o.connect(g).connect(audio.destination); o.start(); o.stop(audio.currentTime + 0.25);
  } catch { /* no sound, no harm */ }
}
socket.on('staff_revoked', () => {
  localStorage.removeItem('bz_staffRole:' + code);
  location.replace(`/r/${code}`);
});
socket.on('answers', (a) => { staffAnswers = a || null; renderBuzz(); });
// Another of the room's staff changed a grid.
socket.on('festivus_grid', ({ round, grid: g }) => {
  const p = setup?.packets.find((x) => x.round === round);
  if (!p) return;
  p.grid = g;
  if (round === roundShown) render();
});

async function load() {
  try {
    setup = await api('GET', `/api/rooms/${code}/grid?token=${encodeURIComponent(staffToken())}&sessionToken=${encodeURIComponent(session())}`);
  } catch (e) {
    return deny(e.message === 'forbidden' ? "The grid is for this room's moderator." : `Could not load the room: ${e.message}`);
  }
  $('#loading').classList.add('hidden');
  const c = $('#crumb-tournament');
  c.textContent = setup.tournament.name;
  c.href = `/t/${setup.tournament.code}/day`;
  c.classList.remove('hidden');
  $('#crumb-tournament-sep').classList.remove('hidden');
  $('#crumb-room').textContent = setup.room.name || code;
  document.title = `Grid · ${setup.room.name || code}`;
  pill('Saved', 'ok');
  if (!setup.packets.length) { $('#none').classList.remove('hidden'); return; }
  // The packet that's on now, else the first not finished, else the first.
  const wanted = new URLSearchParams(location.search).get('packet');
  roundShown = [wanted, setup.now?.round].find((r) => r && setup.packets.some((p) => p.round === r))
    || setup.packets.find((p) => !p.grid?.final)?.round || setup.packets[0].round;
  $('#grid').classList.remove('hidden');
  render();
}

// --- changes ------------------------------------------------------------------
function send() {
  clearTimeout(sendTimer);
  pill('Saving…');
  sendTimer = setTimeout(() => {
    const p = packet();
    if (!p || !joined) return pill('Offline · will save on reconnect', 'bad');
    socket.emit('reader_action', { action: 'festivus_grid', round: p.round, grid: p.grid }, (r) => {
      if (r?.error) { pill('Not saved', 'bad'); say(`Could not save: ${r.error}`, false); return; }
      pill('Saved', 'ok');
    });
  }, 250);
}

function setCell(name, q, value) {
  const g = grid();
  if (!g || g.final) return;
  const row = (g.cells[name] ||= {});
  if (value) row[q] = value; else delete row[q];
  if (!Object.keys(row).length) delete g.cells[name];
  render();
  send();
}
// The packet's point values, a get first (one click, key 1), then the bigger
// ones, then the negs. The moderator's own, when they changed them.
function vals() {
  const raw = grid()?.values || packet()?.values || [10];
  const pos = raw.filter((v) => v > 0).sort((a, b) => a - b);
  return [pos[0], ...pos.slice(1).sort((a, b) => b - a), ...raw.filter((v) => v < 0).sort((a, b) => b - a)].filter((v) => v != null);
}
function parseValues(text) {
  const nums = String(text).split(/[\s/,]+/).filter(Boolean).map(Number);
  if (!nums.length || nums.length > 5 || nums.some((n) => !Number.isInteger(n) || Math.abs(n) > 100)) return null;
  const v = [...new Set(nums.filter((n) => n !== 0))];
  return v.some((n) => n > 0) ? v : null;
}
const showPoints = () => {
  const v = vals();
  $('#points-now').textContent = [...v].sort((a, b) => b - a).join(' / ');
  $('#grid-cycle').textContent = [...v, 'blank'].join(' → ');
  $('#grid-keys').replaceChildren(...v.flatMap((x, i) => [el('kbd', {}, String(i + 1)), ` ${x}`, i < v.length - 1 ? ', ' : '']));
};
$('#points-edit').onclick = () => {
  $('#points-input').value = [...vals()].sort((a, b) => b - a).join('/');
  $('#points-form').classList.remove('hidden');
  $('#points-edit').classList.add('hidden');
  $('#points-input').focus();
};
const closePoints = () => { $('#points-form').classList.add('hidden'); $('#points-edit').classList.remove('hidden'); };
$('#points-cancel').onclick = closePoints;
$('#points-save').onclick = () => {
  const v = parseValues($('#points-input').value);
  if (!v) return say('Points are whole numbers, like 10 or 20/10/-5.', false);
  grid().values = v;
  closePoints(); say(`Points for ${packet().round}: ${[...v].sort((a, b) => b - a).join(' / ')}. Boxes already marked keep their points.`);
  render(); send();
};
$('#points-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#points-save').click(); if (e.key === 'Escape') closePoints(); });

function cycle(name, q) {
  const vals_ = vals();
  const now = grid().cells[name]?.[q];
  const i = vals_.indexOf(now);
  setCell(name, q, i === -1 ? vals_[0] : vals_[i + 1] ?? 0);
}

$('#grid-finish').onclick = () => {
  const g = grid(); if (!g) return;
  g.final = true;
  say('Finished. The points are in the day’s stats.');
  render(); send();
};
$('#grid-reopen').onclick = () => { const g = grid(); if (!g) return; g.final = false; say(''); render(); send(); };

// --- the buzzer ---------------------------------------------------------------------
const qNow = () => grid()?.current || 1;
function setQuestion(n) {
  const g = grid(), p = packet();
  if (!g || !p) return;
  // Past the last question is one more question: the packet ran longer than set.
  if (n > qCount() && n <= MAX_Q && !g.final) g.questions = n;
  g.current = Math.max(1, Math.min(qCount(), n));
  render(); send();
}
const reader = (payload) => socket.emit('reader_action', payload, () => {});

/**
 * A ruling on whoever buzzed in, at the question being played. A get
 * marks the box, clears the buzzer and moves on a question; a neg marks the
 * box and hands the buzzer to the next in the queue; 0 is a wrong answer
 * that costs nothing. Same as MODAQ does it (useJudgedHandler there).
 */
function rule(value) {
  const head = roomState?.queue?.[0];
  const g = grid();
  if (!head || !g || g.final) return;
  const name = (head.name || '').trim();
  if (!g.players.some((x) => keyOf(x) === keyOf(name))) g.players.push(name);
  const row = g.players.find((x) => keyOf(x) === keyOf(name));
  const q = qNow();
  if (value) (g.cells[row] ||= {})[q] = value;
  if (value > 0) {
    reader({ action: 'reset_buzzer', judged: true });
    if (q < qCount()) g.current = q + 1;
  } else if (roomState.settings?.queueMode) {
    reader({ action: 'next_buzz' });
  } else {
    reader({ action: 'reset_buzzer', judged: true, wrong: true });
  }
  render(); send();
}

function renderBuzz() {
  const p = packet(), g = grid();
  if (!p || !g) return;
  $('#q-now').textContent = String(qNow());
  $('#q-of').textContent = String(qCount());
  const queue = roomState?.queue || [];
  const head = queue[0];
  $('#buzzbar').classList.toggle('live', !!head);
  // What each buzzer typed: what they sent, else what's in their box so far.
  const typed = (id) => {
    const sent = [...(staffAnswers?.spoken || [])].reverse().find((s) => s.playerId === id)?.text;
    if (sent) return { text: sent, typing: false };
    const box = staffAnswers?.answers?.find((a) => a.playerId === id)?.text;
    return box ? { text: box, typing: true } : null;
  };
  const answerOf = (id) => {
    const a = typed(id);
    return a ? el('span', { className: `buzz-answer${a.typing ? ' typing' : ''}`, title: a.typing ? 'Still typing' : 'Sent' }, ` “${a.text}”`) : '';
  };
  $('#buzz-head').replaceChildren(...(head ? [`${head.name} buzzed in`, answerOf(head.playerId)] : ['No one has buzzed in']));
  $('#buzz-rest').replaceChildren(...(queue.length > 1
    ? ['Then ', ...queue.slice(1).flatMap((b, i) => [i ? ', ' : '', `${b.name}${b.marginMs ? ` (+${b.marginMs}ms)` : ''}`, answerOf(b.playerId)])] : []));
  const box = $('#buzz-rule');
  if (!head || g.final) { box.replaceChildren(); return; }
  const btn = (text, key, onclick, cls = 'tiny') => el('button', { type: 'button', className: cls, onclick, title: `Key: ${key}` }, text, ' ', el('kbd', {}, key));
  box.replaceChildren(
    ...vals().map((v, i) => btn(v > 0 ? `+${v}` : String(v), String(i + 1), () => rule(v), v > 0 ? 'tiny primary' : 'tiny')),
    btn('Wrong, no penalty', 'W', () => rule(0), 'tiny ghost'),
    // A knocked key: out of the queue, nothing marked, and they can buzz again.
    btn('Clear', 'Esc', () => reader({ action: 'accidental_buzz', playerId: head.playerId }), 'tiny ghost'));
}

// The moderator says how many questions the packet has.
$('#q-count').onchange = (e) => {
  const g = grid();
  const n = Math.floor(Number(e.target.value));
  if (!g || g.final || !(n >= 1 && n <= MAX_Q)) { render(); return; }
  const lost = Object.values(g.cells).some((row) => Object.keys(row).some((q) => Number(q) > n));
  if (lost && !confirm(`Questions after ${n} have points marked. Take them off?`)) { render(); return; }
  for (const row of Object.values(g.cells)) for (const q of Object.keys(row)) if (Number(q) > n) delete row[q];
  g.questions = n;
  if ((g.current || 1) > n) g.current = n;
  // Out of the box, so the ruling keys work again.
  e.target.blur();
  render(); send();
};
$('#q-count').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });
$('#q-prev').onclick = () => setQuestion(qNow() - 1);
$('#q-next').onclick = () => setQuestion(qNow() + 1);
// Ruling keys work anywhere but a text box or a grid box (which has its own).
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.target.closest?.('input, textarea, select, .grid-cell')) return;
  if (e.key === '[') { setQuestion(qNow() - 1); return; }
  if (e.key === ']') { setQuestion(qNow() + 1); return; }
  if (!roomState?.queue?.length) return;
  const i = Number(e.key);
  if (i >= 1 && i <= vals().length) { e.preventDefault(); rule(vals()[i - 1]); }
  else if (e.key === 'w' || e.key === 'W') { e.preventDefault(); rule(0); }
  // A still works: it was Accidental, which Clear now does.
  else if (e.key === 'Escape' || e.key === 'a' || e.key === 'A') { e.preventDefault(); reader({ action: 'accidental_buzz', playerId: roomState.queue[0].playerId }); }
});

// --- drawing --------------------------------------------------------------------
function render() {
  const p = packet();
  if (!p) return;
  const g = grid();
  $('#grid-tabs').replaceChildren(...(setup.packets.length > 1 ? setup.packets.map((x) => el('button', {
    type: 'button', className: `tiny ${x.round === roundShown ? '' : 'ghost'}`,
    onclick: () => { roundShown = x.round; focus = { r: 0, q: 1 }; say(''); render(); }
  }, `${x.round}${x.grid?.final ? ' ✓' : ''}`)) : []));
  $('#grid-title').textContent = p.round;
  const when = p.startsAt ? new Date(p.startsAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
  $('#grid-meta').textContent = [p.kind === 'visual' ? 'Visual' : 'Audio', when,
    setup.now?.round === p.round ? 'on now' : '', g.final ? 'finished' : ''].filter(Boolean).join(' · ');
  $('#grid-finish').classList.toggle('hidden', g.final);
  $('#grid-reopen').classList.toggle('hidden', !g.final);
  document.body.classList.toggle('grid-final', g.final);

  const table = $('#grid-table');
  const head = el('tr', {}, el('th', { className: 'grid-player' }, 'Player'),
    ...Array.from({ length: qCount() }, (_, i) => {
      const q = i + 1;
      const got = g.players.filter((n) => (g.cells[n]?.[q] || 0) > 0).length;
      return el('th', { title: `${got} got question ${q}`, className: q === qNow() ? 'grid-now' : '',
        onclick: () => setQuestion(q) }, String(q));
    }),
    el('th', { className: 'grid-total' }, 'Total'), el('th', {}, ''));
  const rows = g.players.map((name, r) => {
    const marks = g.cells[name] || {};
    const total = Object.values(marks).reduce((a, b) => a + b, 0);
    return el('tr', {},
      el('th', { className: 'grid-player', scope: 'row' }, name),
      ...Array.from({ length: qCount() }, (_, i) => {
        const q = i + 1;
        const v = marks[q];
        const cell = el('button', {
          type: 'button',
          className: `grid-cell${v > 0 ? ' pos' : v < 0 ? ' neg' : ''}${q === qNow() ? ' now' : ''}`,
          disabled: g.final,
          onclick: () => { focus = { r, q }; cycle(name, q); },
          onfocus: () => { focus = { r, q }; },
          ariaLabel: `${name}, question ${q}: ${v ?? 'nothing'}`
        }, v ? String(v) : '');
        cell.dataset.r = r; cell.dataset.q = q;
        return el('td', {}, cell);
      }),
      el('td', { className: 'grid-total' }, String(total)),
      el('td', {}, Object.keys(marks).length || g.final ? '' : el('button', {
        type: 'button', className: 'tiny ghost', title: `Take ${name} off the grid`,
        onclick: () => { g.players = g.players.filter((x) => x !== name); render(); send(); }
      }, '×')));
  });
  const hadFocus = table.contains(document.activeElement);
  table.replaceChildren(el('thead', {}, head), el('tbody', {}, ...rows));
  if (hadFocus) table.querySelector(`.grid-cell[data-r="${focus.r}"][data-q="${focus.q}"]`)?.focus();
  $('#grid-empty').classList.toggle('hidden', g.players.length > 0);
  showPoints();
  $('#points-edit').disabled = g.final;
  const qc = $('#q-count');
  if (document.activeElement !== qc) qc.value = String(qCount());
  qc.disabled = g.final;
  renderBuzz();
}

// Keyboard: arrows move between boxes, Space cycles, 1..k set a value, 0 clears.
$('#grid-table').addEventListener('keydown', (e) => {
  const cell = e.target.closest?.('.grid-cell');
  const g = grid();
  if (!cell || !g) return;
  const r = Number(cell.dataset.r), q = Number(cell.dataset.q);
  const move = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0] }[e.key];
  if (move) {
    e.preventDefault();
    const nr = Math.max(0, Math.min(g.players.length - 1, r + move[0]));
    const nq = Math.max(1, Math.min(qCount(), q + move[1]));
    $('#grid-table').querySelector(`.grid-cell[data-r="${nr}"][data-q="${nq}"]`)?.focus();
    return;
  }
  const name = g.players[r];
  if (e.key === ' ') { e.preventDefault(); cycle(name, q); return; }
  if (e.key === '0' || e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); setCell(name, q, 0); return; }
  const i = Number(e.key);
  if (i >= 1 && i <= vals().length) { e.preventDefault(); setCell(name, q, vals()[i - 1]); }
});
