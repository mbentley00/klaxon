import { api, remember, recall, readFileText, readPacketFile, failedFiles, byFileName, $, el } from './util.js';
import { parseSpreadsheet, teamsFromRoster, mergeTeams, checkTeams, toStoredRoster, toYellowFruitQbj } from './roster-parse.js';
import { renderApiAccess } from './api-access.js';
import { mountSwiss } from './swiss-console.js';
import { mountGameday } from './gameday-console.js';
import { mountFestivus } from './festivus-console.js';

const code = location.pathname.split('/').pop().toUpperCase();
$('#t-code').textContent = code;
$('#t-code').href = `/t/${code}`;

// The director token is minted once at tournament creation and kept locally.
// It's required for every MODAQ management call below.
// On another device the director's signed-in account brings it (the account
// is flagged director once the console has been opened signed in with it).
const directorToken = recall('directorToken:' + code) || await directorTokenFromAccount();
async function directorTokenFromAccount() {
  const s = localStorage.getItem('bz_sessionToken');
  if (!s) return null;
  try {
    const { tournaments } = await api('GET', `/api/accounts/me/tournaments?sessionToken=${encodeURIComponent(s)}`);
    const mine = tournaments.find((x) => x.code === code && x.directorToken);
    if (!mine) return null;
    remember('directorToken:' + code, mine.directorToken);
    return mine.directorToken;
  } catch { return null; }
}

// A signed-in moderator the director approved, here without the director
// token: they get each room's "Read here" (joining as reader on the account).
let moderatorView = false;
// Rooms by their names ("Room 1") where the director gave them one, from the
// tournament fetch: what the Results chips are labelled with.
let roomNames = {};

// Reader/co-reader tokens are only ever returned at room-creation time, so the
// director console keeps the rooms it created (with their tokens) in local
// storage. The server is still the source of truth for which rooms exist.
const ROOMS_KEY = 'trooms:' + code;
const loadRooms = () => { try { return JSON.parse(recall(ROOMS_KEY) || '[]'); } catch { return []; } };
const saveRooms = (list) => remember(ROOMS_KEY, JSON.stringify(list));

const msg = $('#t-msg');
const say = (t, ok = true) => { msg.textContent = t; msg.className = 'msg ' + (ok ? 'good' : 'bad'); };

// The console is organized into tabs (sections carry data-tab). Selection is
// mirrored into the hash so a refresh stays on the same tab. Tab switching
// uses style.display so the .hidden class (director gating) still wins.
const TAB_NAMES = ['rooms', 'schedule', 'gameday', 'day', 'packets', 'results', 'structure', 'settings'];
function initTabs() {
  const bar = $('#tabbar');
  const show = (name) => {
    for (const b of bar.querySelectorAll('.tab')) b.classList.toggle('ghost', b.dataset.tab !== name);
    for (const s of document.querySelectorAll('main > section[data-tab]')) {
      s.style.display = s.dataset.tab === name ? '' : 'none';
    }
    try { history.replaceState(null, '', '#' + name); } catch { /* ignore */ }
  };
  bar.addEventListener('click', (e) => {
    const b = e.target.closest('.tab');
    if (b) show(b.dataset.tab);
  });
  // (#stats: an old bookmark, from when the stats had a tab of their own.)
  const initial = (location.hash || '').slice(1).replace(/^stats$/, 'results');
  // The structure is the director's to set: nobody else has anything to see there.
  if (!directorToken) $('#tab-structure').classList.add('hidden');
  show(!directorToken && initial === 'structure' ? 'results' : TAB_NAMES.includes(initial) ? initial : 'rooms');
}
initTabs();

// A signed-in director is approved to read in their own tournament, so the
// account gate never asks them to request access from themselves.
(async () => {
  const sessionToken = localStorage.getItem('bz_sessionToken');
  if (!directorToken || !sessionToken) return;
  try {
    await api('POST', `/api/tournaments/${code}/members/director`, { directorToken, sessionToken });
  } catch { /* not signed in any more, or not the director: nothing to do */ }
})();

// Remember every tournament this browser opens (director or not) so the
// landing page and directory can list "your tournaments" without an account.
function rememberVisit(name, date) {
  try {
    const list = JSON.parse(recall('recentTournaments') || '[]').filter((e) => e && e.code !== code);
    list.unshift({ code, name: name || code, date: date || '', at: Date.now() });
    remember('recentTournaments', JSON.stringify(list.slice(0, 20)));
  } catch { /* localStorage may be unavailable */ }
}

async function init() {
  // Making rooms is the director's job; everyone else just sees the rooms.
  if (!directorToken) $('#add-rooms')?.closest('section')?.classList.add('hidden');
  if (directorToken) {
    const edit = $('#t-edit-settings');
    edit.href = `/new-tournament?edit=${code}`;
    edit.classList.remove('hidden');
  }
  try {
    const t = await api('GET', `/api/tournaments/${code}`);
    roomNames = t.roomNames || {};
    $('#t-name').textContent = t.name || '';
    // A shootout tournament has no schedule, team roster or bracket: its rooms
    // set up their own packets, and the score is each room's leaderboard.
    document.body.classList.toggle('shootout-t', t.format?.kind === 'shootout');
    if (t.format?.kind === 'shootout') {
      const tab = document.querySelector('.tab[data-tab="packets"]');
      if (tab) tab.textContent = 'Packets';
      // Its stats are the room's leaderboard.
      document.querySelector('.tab[data-tab="results"]').textContent = 'Game Data & Protests';
      const head = document.querySelector('#packets-panel h3');
      if (head) head.textContent = 'Packets';
      // A shootout starts with its room and rarely needs another: the room
      // (its links) comes first, adding rooms after it.
      const list = $('#rooms-list')?.closest('section');
      const add = $('#add-rooms')?.closest('section');
      if (list && add) add.before(list);
      $('#rooms-empty').textContent = 'No rooms yet.';
    }
    document.title = `${t.name || code} — Klaxon`;
    rememberVisit(t.name, t.date);
    // Swiss pairing: the Schedule tab, for the director, only when it's on.
    if (t.format?.swiss === true && directorToken) {
      $('#tab-schedule').classList.remove('hidden');
      $('#tabbar').classList.add('six');
      mountSwiss($('#swiss-root'), { code, directorToken });
    } else if ((location.hash || '') === '#schedule') {
      document.querySelector('.tab[data-tab="rooms"]')?.click();
    }
    // Team phones: the Gameday tab, for the director, only when they're on.
    if (t.gameday === true && t.format?.kind !== 'shootout' && directorToken) {
      $('#tab-gameday').classList.remove('hidden');
      $('#tabbar').classList.add('six');
      const gameday = mountGameday($('#gameday-root'), { code, directorToken });
      // Rooms, rosters and Swiss rounds change on the other tabs.
      $('#tab-gameday').addEventListener('click', () => gameday.reload());
    } else if ((location.hash || '') === '#gameday') {
      document.querySelector('.tab[data-tab="rooms"]')?.click();
    }
    // A festivus day: the Day tab (slots, audio/visual packets, what's on).
    if (t.format?.festivus === true && directorToken) {
      $('#tab-day').classList.remove('hidden');
      $('#tabbar').classList.add('six');
      const day = mountFestivus($('#day-root'), { code, directorToken });
      // Rooms are added, and packets uploaded, on the other tabs.
      $('#tab-day').addEventListener('click', () => day.reload());
      if ((location.hash || '') === '#day') document.querySelector('.tab[data-tab="day"]')?.click();
    } else if ((location.hash || '') === '#day') {
      document.querySelector('.tab[data-tab="rooms"]')?.click();
    }
    // Merge any rooms that exist server-side but aren't in our local list
    // (created elsewhere): we can still offer the player link for those.
    const known = loadRooms();
    const knownCodes = new Set(known.map((r) => r.code));
    for (const rc of t.rooms || []) {
      if (!knownCodes.has(rc)) known.push({ code: rc, name: t.roomNames?.[rc] || '', readerToken: null, coReaderToken: null });
    }
    // The director gets every room's reader links, whichever device made it.
    if (directorToken) {
      try {
        const { rooms } = await api('GET', `/api/tournaments/${code}/staff-rooms?directorToken=${qt(directorToken)}`);
        const byCode = new Map(rooms.map((r) => [r.code, r]));
        for (const r of known) {
          const s = byCode.get(r.code);
          if (s) Object.assign(r, { name: r.name || s.name, readerToken: s.readerToken, coReaderToken: s.coReaderToken });
        }
      } catch { /* keep what this browser had */ }
    } else {
      const s = localStorage.getItem('bz_sessionToken');
      if (s) {
        try {
          const { memberStatus } = await api('GET', `/api/tournaments/${code}/access?sessionToken=${encodeURIComponent(s)}`);
          moderatorView = memberStatus === 'approved';
        } catch { /* not a moderator here */ }
      }
    }
    saveRooms(known);
    initLinks(t);
    initAutoRelease(t);
    initPlayerScoresheet(t);
    initMessaging(t);
    initPlayerPage();
  } catch {
    say('Tournament not found.', false);
  }
  render();
  initModaq();
  initPublicStats();
  initStructure();
}

// The secret player landing-page link (fetching it mints the key server-side).
// Director only; the panel hides entirely without the token.
async function initPlayerPage() {
  const panel = $('#player-page-panel');
  if (!panel) return;
  if (!directorToken) { panel.classList.add('hidden'); return; }
  try {
    const { url } = await api('GET', `/api/tournaments/${code}/player-link?directorToken=${qt(directorToken)}`);
    const full = location.origin + url;
    const input = $('#player-link');
    input.value = full;
    $('#player-link-open').href = full;
    $('#player-link-copy').onclick = async () => {
      try { await navigator.clipboard.writeText(full); } catch { input.select(); document.execCommand('copy'); }
      const b = $('#player-link-copy');
      const o = b.textContent; b.textContent = 'Copied!'; setTimeout(() => { b.textContent = o; }, 1200);
    };
  } catch { panel.classList.add('hidden'); }
}

// Send a note to the readers of one room (or all of them); it appears as a
// banner in their MODAQ view. Director only.
function initMessaging(t) {
  const panel = $('#message-panel');
  if (!panel) return;
  if (!directorToken) { panel.classList.add('hidden'); return; }
  const sel = $('#msg-target');
  const named = new Map(loadRooms().map((r) => [r.code, r.name]));
  for (const rc of t.rooms || []) {
    const label = named.get(rc) ? `${rc} — ${named.get(rc)}` : rc;
    sel.append(el('option', { value: rc }, `Room ${label}`));
  }
  const status = $('#msg-status');
  $('#msg-send').onclick = async () => {
    const text = $('#msg-text').value.trim();
    if (!text) { status.textContent = 'Type a message first.'; status.className = 'msg bad'; return; }
    try {
      const r = await api('POST', `/api/tournaments/${code}/message`, {
        directorToken, room: sel.value, text,
      });
      status.textContent = r.delivered > 0
        ? `Sent to ${r.delivered} reader${r.delivered === 1 ? '' : 's'} in ${r.rooms} room${r.rooms === 1 ? '' : 's'}.`
        : `Sent to ${r.rooms} room${r.rooms === 1 ? '' : 's'}. Readers see it when they open the room.`;
      status.className = 'msg good';
      $('#msg-text').value = '';
    } catch (e) {
      status.textContent = 'Could not send: ' + e.message;
      status.className = 'msg bad';
    }
  };
  $('#msg-text').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#msg-send').click(); });
}

// Players' live scoresheet in MODAQ-mode rooms (default on).
function initPlayerScoresheet(t) {
  const cb = $('#player-scoresheet');
  if (!cb) return;
  cb.checked = t.playerScoresheet !== false;
  cb.onchange = async () => {
    try {
      await api('PUT', `/api/tournaments/${code}/player-scoresheet`, { directorToken, enabled: cb.checked });
      msay(cb.checked
        ? 'Player scoresheet on.'
        : 'Player scoresheet off.');
    } catch (e) {
      msay('Could not change the player scoresheet: ' + e.message, false);
      cb.checked = !cb.checked;
    }
  };
  initScoresheetCategories(t);
  initBuzzPoints(t);
  initPlaytest(t);
  initShowQuestions(t);
}

// Show players each question's text once the room is past it. The reveal gate
// already refuses a cycle the room hasn't finished; the lag is a second margin
// on top, for the room where somebody is a question behind — a phone that
// lagged, a player who stepped out.
function initShowQuestions(t) {
  const cb = $('#show-questions');
  if (!cb) return;
  const lag = $('#question-lag');
  const note = $('#show-questions-note');
  const show = () => {
    $('#question-lag-row').classList.toggle('hidden', !cb.checked);
    note.textContent = cb.checked
      ? `Each question shows ${lag.value} question${lag.value === '1' ? '' : 's'} after it's read.`
      : '';
  };
  const save = async () => {
    try {
      await api('PUT', `/api/tournaments/${code}/show-questions`,
        { directorToken, enabled: cb.checked, lag: Number(lag.value) });
      show();
      msay(cb.checked
        ? `Questions shown ${lag.value} behind the room.`
        : 'Questions hidden from players.');
    } catch (e) {
      msay('Could not change that: ' + e.message, false);
    }
  };
  cb.checked = t.showQuestions === true;
  lag.value = t.questionLag ?? 2;
  show();
  cb.onchange = save;
  lag.onchange = save;
}

// Name each tossup's category on the players' scoresheet (default off). The
// server only releases a category once the room is past that cycle, so this
// can't reveal anything the moderator has skipped ahead to.
function initScoresheetCategories(t) {
  const cb = $('#scoresheet-categories');
  if (!cb) return;
  cb.checked = t.scoresheetCategories === true;
  cb.onchange = async () => {
    try {
      await api('PUT', `/api/tournaments/${code}/scoresheet-categories`, { directorToken, enabled: cb.checked });
      msay(cb.checked
        ? 'Scoresheet categories on.'
        : 'Scoresheet categories off.');
    } catch (e) {
      msay('Could not change the scoresheet categories: ' + e.message, false);
      cb.checked = !cb.checked;
    }
  };
}

// Collect every room's buzz log for the whole tournament (default off). Worth
// having because it holds what nothing else does: the buzzes that lost the race
// to the lock. MODAQ only ever hears about the buzz that got the floor, so a
// player who knew the answer and was beaten to it appears nowhere else.
function initBuzzPoints(t) {
  const cb = $('#buzz-points');
  if (!cb) return;
  const note = $('#buzz-points-note');
  const show = (on) => {
    note.textContent = on
      ? 'Saved in the quizbowlbuzzpoints.com zip as klaxon_all_buzz_attempts.json.'
      : 'Only buzzes made while this is on are kept.';
  };
  cb.checked = t.buzzPoints === true;
  show(cb.checked);
  cb.onchange = async () => {
    try {
      await api('PUT', `/api/tournaments/${code}/buzz-points`, { directorToken, enabled: cb.checked });
      show(cb.checked);
      msay(cb.checked
        ? 'Recording every buzz attempt.'
        : 'Buzz recording off. Buzzes already recorded are kept.');
    } catch (e) {
      msay('Could not change buzz points: ' + e.message, false);
      cb.checked = !cb.checked;
      show(cb.checked);
    }
  };
}

// A playtest, rather than a tournament: the rooms are reading these questions
// to find out what is wrong with them. Players get each answer line once their
// room is past the cycle, and can flag the question in a tap. What comes back
// is the point of the whole exercise, so it is on this page rather than buried
// in a download.
function initPlaytest(t) {
  const cb = $('#playtest');
  if (!cb) return;
  // Playtest mode is hidden for now; a tournament already running one keeps
  // its controls and feedback.
  $('#playtest-block')?.classList.toggle('hidden', t.playtest !== true);
  const note = $('#playtest-note');
  const list = $('#playtest-list');

  const TAGS = {
    error: 'Question error', early: 'Clue too early', hard: 'Too hard', great: 'Great question'
  };

  async function refresh() {
    // Off, the feedback controls are for a feature nobody is running.
    $('#playtest-row').classList.toggle('hidden', !cb.checked);
    if (!cb.checked) { list.replaceChildren(); note.textContent = ''; return; }
    try {
      const { feedback } = await api('GET', `/api/tournaments/${code}/playtest-feedback?directorToken=${qt(directorToken)}`);
      list.replaceChildren();
      note.textContent = feedback.length
        ? `${feedback.length} comment${feedback.length === 1 ? '' : 's'} so far.`
        : 'No feedback yet.';
      // Newest first: during a playtest the useful end is the recent one.
      for (const f of feedback.slice().reverse().slice(0, 100)) {
        const li = el('li', { className: 'playtest-item' });
        const head = el('div', { className: 'pt-head' },
          el('span', { className: 'pt-q', textContent: `${f.round ? `R${f.round} ` : ''}Q${f.cycle}` }),
          el('span', { className: 'pt-who', textContent: `${f.name}${f.team ? ` · ${f.team}` : ''}` }));
        li.append(head);
        if (f.answer) li.append(el('div', { className: 'pt-answer', textContent: f.answer }));
        if (f.tags?.length) {
          li.append(el('div', { className: 'pt-tags' },
            ...f.tags.map((tag) => el('span', { className: `pt-tag pt-${tag}`, textContent: TAGS[tag] || tag }))));
        }
        if (f.text) li.append(el('div', { className: 'pt-text', textContent: f.text }));
        list.append(li);
      }
    } catch (e) {
      note.textContent = 'Could not load feedback: ' + e.message;
    }
  }

  cb.checked = t.playtest === true;
  cb.onchange = async () => {
    try {
      await api('PUT', `/api/tournaments/${code}/playtest`, { directorToken, enabled: cb.checked });
      msay(cb.checked
        ? 'Playtest on.'
        : 'Playtest off.');
      refresh();
    } catch (e) {
      msay('Could not change the playtest setting: ' + e.message, false);
      cb.checked = !cb.checked;
    }
  };
  $('#playtest-refresh').onclick = refresh;
  $('#playtest-download').onclick = () => {
    window.location = `/api/tournaments/${code}/playtest-feedback?download=1&directorToken=${qt(directorToken)}`;
  };
  refresh();
}

// Temporary share links to the stats/buzzpoint reports.
function initShareLinks() {
  const smsg2 = (t, ok = true) => { const m = $('#share-msg'); m.textContent = t; m.className = 'msg ' + (ok ? 'good' : 'bad'); };
  const KIND_LABEL = { stats: 'Stats', buzzpoints: 'Buzzpoints' };

  async function refresh() {
    try {
      const { links } = await api('GET', `/api/tournaments/${code}/share-links?directorToken=${encodeURIComponent(directorToken)}`);
      const ul = $('#share-list');
      ul.innerHTML = '';
      for (const l of links) {
        const url = `${location.origin}/s/${l.token}`;
        const li = el('li', {});
        // The link on one line of its own, cut short with an ellipsis rather
        // than wrapped mid-token (Copy takes the whole of it).
        const col = el('span', { className: 'pcol share-col' });
        col.append(el('span', { className: 'pname' }, KIND_LABEL[l.kind] || l.kind));
        col.append(el('code', { className: 'share-url', title: url }, url));
        col.append(el('span', { className: 'pjoined' }, `expires ${new Date(l.expiresAt).toLocaleString()}`));
        const copy = el('button', { className: 'tiny ghost' }, 'Copy');
        copy.onclick = async () => {
          try { await navigator.clipboard.writeText(url); copy.textContent = 'Copied!'; setTimeout(() => { copy.textContent = 'Copy'; }, 1200); } catch { /* ignore */ }
        };
        const revoke = el('button', { className: 'tiny ghost' }, 'Revoke');
        revoke.onclick = async () => {
          try {
            await api('DELETE', `/api/tournaments/${code}/share-links/${l.token}`, { directorToken });
            refresh();
          } catch (e) { smsg2('Could not revoke: ' + e.message, false); }
        };
        li.append(col, copy, revoke);
        ul.append(li);
      }
    } catch { /* panel stays empty */ }
  }

  const mint = (kind) => async () => {
    try {
      const { link } = await api('POST', `/api/tournaments/${code}/share-links`, { directorToken, kind });
      const url = `${location.origin}/s/${link.token}`;
      try { await navigator.clipboard.writeText(url); smsg2(`Link copied: ${url}`); }
      catch { smsg2(`Link created: ${url}`); }
      refresh();
    } catch (e) { smsg2('Could not create the link: ' + e.message, false); }
  };
  $('#share-new-stats').onclick = mint('stats');
  $('#share-new-buzzpoints').onclick = mint('buzzpoints');
  refresh();
}

// Auto-release: when every room's game in a round is final, the server makes
// the next hidden packet visible without the director clicking anything.
function initAutoRelease(t) {
  const cb = $('#auto-release');
  if (!cb) return;
  cb.checked = t.autoRelease === true;
  cb.onchange = async () => {
    try {
      await api('PUT', `/api/tournaments/${code}/auto-release`, { directorToken, enabled: cb.checked });
      msay(cb.checked
        ? 'Auto-release on.'
        : 'Auto-release off.');
    } catch (e) {
      msay('Could not change auto-release: ' + e.message, false);
      cb.checked = !cb.checked;
    }
  };
}

// Player-facing links (schedule + Discord). Anyone sees the current values;
// only the director can save.
function initLinks(t) {
  const sched = $('#link-schedule');
  const disc = $('#link-discord');
  const save = $('#links-save');
  if (!sched || !disc || !save) return;
  sched.value = t.links?.schedule || '';
  disc.value = t.links?.discord || '';
  const lmsg = $('#links-msg');
  if (!directorToken) {
    sched.disabled = disc.disabled = save.disabled = true;
    return;
  }
  save.onclick = async () => {
    try {
      const sent = { schedule: sched.value.trim(), discord: disc.value.trim() };
      const { links } = await api('PUT', `/api/tournaments/${code}/links`, { directorToken, links: sent });
      const rejected = Object.keys(sent).filter((k) => sent[k] && !links[k]);
      sched.value = links.schedule;
      disc.value = links.discord;
      lmsg.textContent = rejected.length
        ? `Saved, except the ${rejected.join(' and ')} link. Links must start with http(s)://.`
        : 'Saved.';
      lmsg.className = 'msg ' + (rejected.length ? 'bad' : 'good');
    } catch (e) {
      lmsg.textContent = 'Could not save links: ' + e.message;
      lmsg.className = 'msg bad';
    }
  };
}

// --- Tournament structure editor: phases, divisions, brackets (director only)
// A grouping is one way of splitting the teams: tournament-wide divisions
// (scope '') or one phase's brackets (scope = the phase's name). Each team
// sits in at most one group of each grouping, picked in a table: a team per
// row, a grouping per column. Saved as the structure's divisions rows
// ({ phase, name, teams }), the shape stats.js and the .yft export read.
let knownTeams = [];
let groupings = []; // [{ scope, names: [..], assign: Map(team -> name) }]

function initStructure() {
  const panel = $('#structure-panel');
  if (!panel) return;
  if (!directorToken) { panel.classList.add('hidden'); return; }

  refreshStructure();
  $('#div-add').onclick = () => addGrouping('');
  $('#bracket-add').onclick = () => {
    const free = parsePhasesText().map((p) => p.name).find((n) => !groupings.some((g) => g.scope === n));
    if (!free) { smsg('Write the phases first (Prelims: 1, 2, 3…). Brackets belong to a phase.', false); return; }
    addGrouping(free);
  };
  $('#phases-text').addEventListener('input', renderGroupings);
  $('#structure-save').onclick = saveStructure;
}

const smsg = (t, ok = true) => { const m = $('#structure-msg'); m.textContent = t; m.className = 'msg ' + (ok ? 'good' : 'bad'); };

async function refreshStructure() {
  try {
    const { structure, teams } = await api('GET', `/api/tournaments/${code}/structure?directorToken=${qt(directorToken)}`);
    knownTeams = teams || [];
    const phases = structure?.phases || [];
    $('#phases-text').value = phases.map((p) => `${p.name}: ${(p.rounds || []).join(', ')}`).join('\n');
    groupings = [];
    for (const d of structure?.divisions || []) {
      const scope = String(d.phase || '').trim();
      let g = groupings.find((x) => x.scope === scope);
      if (!g) { g = { scope, names: [], assign: new Map() }; groupings.push(g); }
      if (!g.names.includes(d.name)) g.names.push(d.name);
      for (const t of d.teams || []) {
        if (!g.assign.has(t)) g.assign.set(t, d.name);
        if (!knownTeams.includes(t)) knownTeams.push(t);
      }
    }
    renderGroupings();
  } catch { /* ignore */ }
}

function parsePhasesText() {
  return $('#phases-text').value.split('\n').map((line) => {
    const i = line.indexOf(':');
    if (i < 0) return null;
    const name = line.slice(0, i).trim();
    const rounds = line.slice(i + 1).split(',').map((s) => s.trim()).filter(Boolean);
    return name ? { name, rounds } : null;
  }).filter(Boolean);
}

function addGrouping(scope) {
  if (groupings.some((g) => g.scope === scope)) { smsg(scope ? `${scope} already has brackets.` : 'There are divisions already: add names to them.', false); return; }
  const names = scope ? ['Bracket A', 'Bracket B'] : ['Varsity', 'JV'];
  groupings.push({ scope, names, assign: new Map() });
  renderGroupings();
}

const scopeLabel = (scope) => (scope ? `${scope} brackets` : 'Divisions (whole tournament)');
const splitNames = (text) => [...new Set(text.split(',').map((x) => x.trim().replace(/\s+/g, ' ').slice(0, 60)).filter(Boolean))];

// Snake the teams (in roster order: seeds) into the grouping's groups:
// A B C C B A A B C…, so each bracket gets a fair share of the seeds.
function snake(g) {
  const n = g.names.length;
  if (!n) return;
  g.assign = new Map();
  knownTeams.forEach((t, i) => {
    const round = Math.floor(i / n), k = i % n;
    g.assign.set(t, g.names[round % 2 ? n - 1 - k : k]);
  });
}

function renderGroupings() {
  const phaseNames = parsePhasesText().map((p) => p.name);
  $('#div-count').textContent = groupings.length ? `(${groupings.length})` : '';
  const wrap = $('#div-rows');
  wrap.replaceChildren(...groupings.map((g, gi) => {
    const box = el('div', { className: 'modaq-block grouping' });
    const scope = el('select', { className: 'grouping-scope' });
    scope.setAttribute('aria-label', 'Applies to');
    const scopes = ['', ...phaseNames];
    if (!scopes.includes(g.scope)) scopes.push(g.scope);
    for (const sc of scopes) {
      const taken = sc !== g.scope && groupings.some((x) => x.scope === sc);
      scope.append(el('option', { value: sc, textContent: sc ? `${sc}: brackets in this phase` : 'Divisions: the whole tournament', disabled: taken }));
    }
    scope.value = g.scope;
    scope.onchange = () => { g.scope = scope.value; renderGroupings(); };
    const names = el('input', { className: 'grouping-names', value: g.names.join(', '), placeholder: g.scope ? 'Bracket A, Bracket B, Bracket C' : 'Varsity, JV' });
    names.setAttribute('aria-label', `${scopeLabel(g.scope)}: names, separated by commas`);
    names.onchange = () => {
      g.names = splitNames(names.value);
      for (const [t, n] of g.assign) if (!g.names.includes(n)) g.assign.delete(t);
      renderGroupings();
    };
    const seed = el('button', { type: 'button', className: 'tiny ghost', textContent: 'Split by seed' });
    seed.title = 'Snake the teams, in roster order, across these groups: A B C C B A…';
    seed.onclick = () => { snake(g); renderGroupings(); };
    const remove = el('button', { type: 'button', className: 'tiny ghost', textContent: 'Remove' });
    remove.onclick = () => { groupings.splice(gi, 1); renderGroupings(); };
    const counts = g.names.map((n) => `${n} ${[...g.assign.values()].filter((x) => x === n).length}`).join(' · ');
    box.append(
      el('div', { className: 'sound-row grouping-head' }, scope, remove),
      el('label', { className: 'select-label' }, 'Names, separated by commas'),
      el('div', { className: 'sound-row' }, names, seed),
      el('p', { className: 'hint' }, g.scope
        ? `Brackets: pools within ${g.scope}. Standings for ${g.scope} split by them.`
        : 'Divisions run the whole tournament: their own standings and individual stats in every phase.'),
      el('p', { className: 'hint grouping-counts' }, counts));
    return box;
  }));

  // The table: a team per row, a grouping per column.
  const table = $('#div-table');
  if (!groupings.length) { table.replaceChildren(); table.classList.add('hidden'); return; }
  table.classList.remove('hidden');
  if (!knownTeams.length) {
    table.replaceChildren(el('p', { className: 'hint' }, 'No teams yet. Add the roster (Teams tab) to put teams in groups before they play.'));
    return;
  }
  const head = el('tr', {}, el('th', { textContent: 'Team' }), ...groupings.map((g) => el('th', { textContent: scopeLabel(g.scope) })));
  const rows = knownTeams.map((t) => el('tr', {}, el('td', { textContent: t }), ...groupings.map((g) => {
    const sel = el('select', {}, el('option', { value: '', textContent: '—' }), ...g.names.map((n) => el('option', { value: n, textContent: n })));
    sel.setAttribute('aria-label', `${t}: ${scopeLabel(g.scope)}`);
    sel.value = g.assign.get(t) || '';
    sel.onchange = () => {
      if (sel.value) g.assign.set(t, sel.value); else g.assign.delete(t);
      renderGroupings();
    };
    return el('td', {}, sel);
  })));
  table.replaceChildren(el('table', { className: 'grouping-table' }, el('thead', {}, head), el('tbody', {}, ...rows)));
}

async function saveStructure() {
  const phases = parsePhasesText();
  const phaseNames = phases.map((p) => p.name);
  const lost = groupings.filter((g) => g.scope && !phaseNames.includes(g.scope));
  if (lost.length) { smsg(`No phase called ${lost.map((g) => `“${g.scope}”`).join(', ')}: add it under Phases, or pick another for its brackets.`, false); return; }
  const divisions = groupings.flatMap((g) => g.names.map((name) => ({
    phase: g.scope, name, teams: knownTeams.filter((t) => g.assign.get(t) === name),
  })));
  try {
    await api('PUT', `/api/tournaments/${code}/structure`, { directorToken, structure: { phases, divisions } });
    smsg('Saved. The stats pages show it within a minute.');
  } catch (e) { smsg('Could not save: ' + e.message, false); }
}

// Public stats link + YellowFruit download — no director token required to view.
// The link a director hands to moderators: it takes them through signing in
// to a request the director approves below.
// Two of them: full moderators, and players who read on their byes (who
// start with no room at all until assigned one).
function initModInvite(prefix, link) {
  const input = $(`#${prefix}-invite-link`);
  if (!input) return;
  input.value = link;
  $(`#${prefix}-invite-open`).href = link;
  const copy = $(`#${prefix}-invite-copy`);
  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(link); } catch { input.select(); document.execCommand('copy'); }
    const o = copy.textContent; copy.textContent = 'Copied!'; setTimeout(() => { copy.textContent = o; }, 1200);
  };
}
initModInvite('mod', `${location.origin}/t/${code}/join`);
initModInvite('bye', `${location.origin}/t/${code}/join?as=bye`);

function initPublicStats() {
  const link = `${location.origin}/t/${code}/stats`;
  const input = $('#stats-link');
  if (input) input.value = link;
  const open = $('#stats-open');
  if (open) open.href = link;
  const copy = $('#stats-copy');
  if (copy) copy.onclick = async () => {
    try { await navigator.clipboard.writeText(link); } catch { input.select(); document.execCommand('copy'); }
    const o = copy.textContent; copy.textContent = 'Copied!'; setTimeout(() => { copy.textContent = o; }, 1200);
  };
  const dl = $('#stats-download');
  if (dl) dl.onclick = () => { window.location = `/t/${code}/stats.zip`; };

  // Buzzpoints are director-only (answer lines): the links carry the token.
  const bq = `?directorToken=${encodeURIComponent(directorToken)}`;
  $('#buzzpoints-open').href = `/t/${code}/buzzpoints${bq}`;
  $('#buzzpoints-csv').href = `/t/${code}/buzzpoints.csv${bq}`;
  $('#buzzpoints-zip').href = `/t/${code}/buzzpoints.zip${bq}`;
  $('#buzzpoints-games').href = `/t/${code}/buzzpoints.zip${bq}&games=1`;
  initShareLinks();

  // Games in progress: which rooms are still playing, the score, where they are
  // in the packet, and how long they've been going. Public data; refreshes live.
  refreshLive();
  setInterval(refreshLive, 15000);
}

// A live game with no change for this long is flagged: a moderator who left
// the page open, or a room that needs a look.
const LIVE_IDLE_MS = 10 * 60 * 1000;

function ago(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

// One room's state, from its live game (if any) or its last finished one.
function liveStatus(g, live, now) {
  if (!g) return { key: 'none', label: 'No game yet' };
  if (!live) return { key: 'finished', label: 'Finished' };
  const quiet = now - (g.updatedAt || 0);
  if (g.updatedAt && quiet >= LIVE_IDLE_MS) return { key: 'idle', label: `Idle ${ago(quiet).replace(' ago', '')}` };
  const reg = g.regulation || 0;
  if (reg && g.currentQuestion > reg) return { key: 'overtime', label: 'Overtime' };
  return { key: 'playing', label: 'Playing' };
}

function liveRow(roomLabel, g, live, now) {
  const st = liveStatus(g, live, now);
  const row = el('div', { className: `live-row ${st.key}` });
  const status = el('div', { className: 'live-status' });
  status.append(el('span', { className: `live-pill ${st.key}` }, st.label));
  row.append(status);
  const room = el('div', { className: 'live-room' });
  room.append(el('b', {}, roomLabel));
  if (g?.round) room.append(el('small', {}, /^\d+$/.test(g.round) ? `Round ${g.round}` : g.round));
  row.append(room);
  const score = el('div', { className: 'live-score' });
  if (g?.teams?.length) {
    const top = Math.max(...g.teams.map((t) => t.total));
    const leaders = g.teams.filter((t) => t.total === top).length;
    for (const t of g.teams) {
      const line = el('div', { className: `team${t.total === top && leaders === 1 ? ' lead' : ''}` });
      line.append(el('span', {}, t.name), el('span', {}, String(t.total)));
      score.append(line);
    }
  } else score.append(el('small', {}, '—'));
  row.append(score);
  const meta = el('div', { className: 'live-meta' });
  if (g && live) {
    // Out of regulation, until the game goes past it (overtime counts on).
    const q = g.currentQuestion || 0;
    // Regulation, or the packet if it is shorter (a tie only adds questions).
    const reg = Math.min(g.regulation || Infinity, g.tuh || Infinity);
    const of = Number.isFinite(reg) && q <= reg ? reg : 0;
    meta.append(el('span', {}, of ? `Q${q} of ${of}` : `Q${q}`));
    if (of) {
      const bar = el('div', { className: 'live-bar' });
      const fill = el('i', {});
      fill.style.width = `${Math.min(100, Math.round((q / of) * 100))}%`;
      bar.append(fill);
      meta.append(bar);
    }
    const who = g.readers?.length ? g.readers.join(', ') : '';
    meta.append(el('small', {}, [who, g.updatedAt ? `updated ${ago(now - g.updatedAt)}` : ''].filter(Boolean).join(' · ')));
  } else if (g) {
    meta.append(el('small', {}, g.updatedAt ? `saved ${ago(now - g.updatedAt)}` : ''));
  }
  row.append(meta);
  return { row, key: st.key };
}

async function refreshLive() {
  try {
    const { games, finished = [], rooms = [], now } = await api('GET', `/api/tournaments/${code}/live`);
    const board = $('#live-board');
    board.innerHTML = '';
    const counts = {};
    const add = (label, g, live) => {
      const { row, key } = liveRow(label, g, live, now);
      counts[key] = (counts[key] || 0) + 1;
      board.append(row);
    };
    const label = (c, name) => name || roomNames[c] || `Room ${c}`;
    const seen = new Set();
    for (const r of rooms) {
      seen.add(r.code);
      const mine = games.filter((g) => g.room === r.code);
      if (mine.length) for (const g of mine) add(label(r.code, r.name), g, true);
      else add(label(r.code, r.name), finished.find((f) => f.room === r.code) || null, false);
    }
    // A live game from a room no longer listed still shows.
    for (const g of games) if (!seen.has(g.room)) add(label(g.room, g.roomName), g, true);
    $('#live-empty').classList.toggle('hidden', board.childElementCount > 0);
    const sum = $('#live-summary');
    sum.innerHTML = '';
    for (const [key, word] of [['playing', 'playing'], ['overtime', 'in overtime'], ['idle', 'idle'], ['finished', 'finished'], ['none', 'not started']]) {
      if (counts[key]) sum.append(el('span', { className: `live-pill ${key}` }, `${counts[key]} ${word}`));
    }
  } catch { /* stats may not exist yet; leave the panel as-is */ }
}

// --- MODAQ management (director only) --------------------------------------
const mmsg = $('#modaq-msg');
const msay = (t, ok = true) => { mmsg.textContent = t; mmsg.className = 'msg ' + (ok ? 'good' : 'bad'); };
const qt = (s) => encodeURIComponent(s);
// Something to say from the page that made this tournament (files it couldn't upload).
try {
  const note = sessionStorage.getItem(`kx_created:${code}`);
  if (note) { sessionStorage.removeItem(`kx_created:${code}`); msay(note, false); }
} catch { /* storage off */ }

function initModaq() {
  const panels = ['#packets-panel', '#results-panel', '#accounts-panel'].map((s) => $(s)).filter(Boolean);
  if (panels.length === 0) return;
  if (!directorToken) {
    // Without the director token this browser can't manage MODAQ artifacts.
    const gate = $('#modaq-gate-hint');
    if (gate) gate.textContent =
      'Open this page in the browser that created the tournament to manage it.';
    for (const panel of panels) {
      panel.querySelectorAll('button, input, select').forEach((n) => { n.disabled = true; });
    }
    return;
  }
  refreshRoster();
  refreshRosterAlerts();
  refreshPackets();
  refreshExports();
  refreshErrata();
  refreshProtests();
  $('#protests-refresh').onclick = refreshProtests;

  // One button: it opens the file picker, and choosing a file uploads it.
  $('#roster-upload').onclick = () => $('#roster-file').click();
  $('#roster-file').onchange = async () => {
    const text = await readFileText($('#roster-file'));
    $('#roster-file').value = '';
    if (!text) return;
    try {
      JSON.parse(text);
      await api('PUT', `/api/tournaments/${code}/roster`, { directorToken, roster: text });
      msay('Roster uploaded.');
      refreshRoster();
    } catch (e) { msay('Roster upload failed: ' + e.message, false); }
  };

  $('#packet-upload').onclick = async () => {
    const files = [...($('#packet-files').files || [])];
    if (!files.length) return msay('Choose packet JSON files first.', false);
    const tiebreaker = $('#packet-tiebreaker').checked;
    // A file named like a round that's already here replaces that round's
    // packet: say so first.
    let existing = [];
    let have = new Map();
    try {
      const { packets } = await api('GET', `/api/tournaments/${code}/packets?directorToken=${qt(directorToken)}`);
      have = new Map(packets.map((x) => [x.round, x]));
    } catch { /* the upload says what happened */ }
    // Rounds are numbered ("Round 3" everywhere, "R3" on the room chips), not
    // named after the file: the number after "Round" or "Packet" in the file
    // name, its only number, or else the next number free. A file named like a
    // round that's already here keeps that round; tiebreakers keep their name.
    files.sort(byFileName);
    const taken = new Set(have.keys());
    const rounds = files.map((f) => {
      const base = f.name.replace(/\.[^.]+$/, '');
      if (tiebreaker || have.has(base)) return base;
      const named = base.match(/\b(?:round|rd|packet|pkt)\.?\s*#?0*(\d+)/i);
      const only = base.match(/\d+/g);
      let n = named ? named[1] : only?.length === 1 ? String(Number(only[0])) : null;
      if (n == null || (taken.has(n) && !have.has(n))) { let k = 1; while (taken.has(String(k))) k++; n = String(k); }
      taken.add(n);
      return n;
    });
    existing = rounds.map((r) => have.get(r)).filter(Boolean);
    if (existing.length) {
      const played = existing.filter((x) => x.games > 0);
      if (!confirm(`Replace ${existing.length === 1 ? 'round' : 'rounds'} `
        + existing.map((x) => `"${x.round}"`).join(', ') + '?'
        + (played.length ? `\n\nGames already played on ${played.map((x) => `"${x.round}"`).join(', ')} keep their scores.` : ''))) return;
    }
    let ok = 0;
    const failed = [];
    for (const [fi, file] of files.entries()) {
      try {
        const packet = await readPacketFile(file);
        const round = rounds[fi];
        // Only a ticked box changes the setting: a corrected file for an
        // existing tiebreaker round mustn't turn it back into a playing round.
        // The file's own name goes too: games name their packet by it (QBJ
        // `packets`), which is what buzzpoint importers match on.
        await api('POST', `/api/tournaments/${code}/packets`, { directorToken, round, packet, source: file.name, ...(tiebreaker ? { tiebreaker } : {}) });
        ok++;
      } catch (e) { failed.push({ name: file.name, why: e.message }); }
    }
    const kind = tiebreaker ? ' tiebreaker' : '';
    msay(ok ? `Uploaded ${ok}${kind} round${ok > 1 ? 's' : ''}.${packetsOpen ? '' : ' They start hidden.'}${failedFiles(failed)}` : `Nothing uploaded.${failedFiles(failed)}`, failed.length === 0);
    $('#packet-files').value = '';
    $('#packet-tiebreaker').checked = false;
    const note = powerNote(await refreshPackets(), rounds);
    if (note) msay(mmsg.textContent + note, false);
  };

  $('#yf-import').onclick = async () => {
    const text = await readFileText($('#yf-file'));
    if (!text) return msay('Choose a .yft file first.', false);
    try {
      const yft = JSON.parse(text);
      const { updated, added, unchanged = 0 } = await api('POST', `/api/tournaments/${code}/yf-import`, { directorToken, yft });
      msay(`YellowFruit import: ${updated} game${updated === 1 ? '' : 's'} updated, ${added} added${unchanged ? `, ${unchanged} already the same` : ''}.`);
      $('#yf-file').value = '';
      refreshExports();
      refreshProtests();
    } catch (e) { msay('YellowFruit import failed: ' + e.message, false); }
  };

  $('#exports-refresh').onclick = refreshExports;
  $('#errata-refresh').onclick = refreshErrata;
  $('#tb-refresh').onclick = refreshTiebreakers;
  refreshTiebreakers();
  $('#members-refresh').onclick = refreshMembers;
  const addMember = async (bye) => {
    const identifier = $('#member-add-id').value.trim();
    if (!identifier) return msay('Enter the email or username of a registered account.', false);
    try {
      const { member } = await api('POST', `/api/tournaments/${code}/members`, { directorToken, identifier, ...(bye ? { as: 'bye' } : {}) });
      msay(bye ? `${member.username} added as a bye reader. Assign their rounds below.` : `${member.username} added as an approved moderator.`);
      $('#member-add-id').value = '';
      refreshMembers();
    } catch (e) {
      msay(e.message === 'account_not_found'
        ? `No account with that email or username. They can make one at ${location.origin}/account.`
        : 'Could not add moderator: ' + e.message, false);
    }
  };
  $('#member-add').onclick = () => addMember(false);
  $('#member-add-bye').onclick = () => addMember(true);
  refreshMembers();
  setInterval(refreshMembers, 20000);

  // Stats sync live from moderators, so keep the exports + errata + protest
  // lists fresh without the director having to click Refresh. Packets refresh
  // too, so an auto-release shows up in the list and on the release button.
  setInterval(() => {
    refreshExports(); refreshErrata(); refreshProtests(); refreshPackets(); refreshRosterAlerts();
  }, 15000);
}

async function refreshRoster() {
  try {
    const { roster } = await api('GET', `/api/tournaments/${code}/roster?directorToken=${qt(directorToken)}`);
    const { teams } = teamsFromRoster(roster);
    const players = teams.reduce((n, t) => n + t.players.length, 0);
    $('#roster-status').textContent = teams.length
      ? `· ${teams.length} team${teams.length === 1 ? '' : 's'}, ${players} player${players === 1 ? '' : 's'}`
      : '· none yet';
  } catch { /* leave as-is */ }
}

// ---- the roster editor ----
// Most directors have the roster in a registration spreadsheet. Copying its
// rows (header included) and pasting them here makes the teams; the grid is
// then the roster, edited in place -- names fixed, a player added, a team
// dropped -- and saved as the registration QBJ every room in the tournament
// reads. It can also go out as a QBJ YellowFruit imports, so the stats file
// starts with the same teams.
let rosterTeams = [];
let rosterSaved = '';
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const rosterSnapshot = () =>
  JSON.stringify(rosterTeams.map((t) => [t.name.trim(), t.players.map((p) => p.trim()).filter(Boolean)]));

async function loadStoredRoster() {
  const { roster } = await api('GET', `/api/tournaments/${code}/roster?directorToken=${qt(directorToken)}`);
  return teamsFromRoster(roster);
}

async function openRosterEditor() {
  try {
    rosterTeams = (await loadStoredRoster()).teams;
  } catch (e) { return msay('Could not load the roster: ' + e.message, false); }
  rosterSaved = rosterSnapshot();
  $('#roster-paste').value = '';
  $('#roster-paste-note').textContent = rosterTeams.length
    ? ''
    : 'No roster yet.';
  $('#roster-check').textContent = '';
  renderRosterGrid();
  $('#roster-dialog').showModal();
  $('#roster-paste').focus();
}

function rosterCount() {
  const players = rosterTeams.reduce((n, t) => n + t.players.filter((p) => p.trim()).length, 0);
  $('#roster-dialog-count').textContent = rosterTeams.length
    ? `(${plural(rosterTeams.length, 'team')}, ${plural(players, 'player')})`
    : '';
  // Every change lands here: say plainly that it isn't kept until saved.
  $('#roster-unsaved').classList.toggle('hidden', rosterSnapshot() === rosterSaved);
}

// One row per team: its name, then a box per player and one blank box at the
// end -- typing in the blank one adds a player. Pasting several cells into any
// box reads them like the paste area does.
function renderRosterGrid(focus) {
  const body = $('#roster-rows');
  body.replaceChildren();
  rosterTeams.forEach((team, ti) => {
    const tr = el('tr', { className: 'roster-row' });
    const name = el('input', {
      className: 'rt-team' + (team.placeholder ? ' rt-placeholder' : ''),
      value: team.name,
      placeholder: 'Team name',
      title: team.placeholder ? 'No team name in the sheet' : ''
    });
    name.setAttribute('aria-label', `Team ${ti + 1} name`);
    name.oninput = () => {
      team.name = name.value;
      team.placeholder = false;
      name.classList.remove('rt-placeholder');
      rosterCount();
    };
    name.onpaste = rosterPasteInto;
    const players = el('td', { className: 'rt-players' });
    const addBox = (value, pi) => {
      const box = el('input', { className: 'rt-player', value, placeholder: pi === team.players.length ? 'Add player' : '' });
      box.setAttribute('aria-label', `Team ${ti + 1}, player ${pi + 1}`);
      box.oninput = () => {
        const i = [...players.children].indexOf(box);
        team.players[i] = box.value;
        // The blank box at the end has been used: offer the next one.
        if (i === players.children.length - 1 && box.value.trim()) {
          box.placeholder = '';
          players.append(addBox('', i + 1));
        }
        rosterCount();
      };
      box.onpaste = rosterPasteInto;
      return box;
    };
    team.players.forEach((p, pi) => players.append(addBox(p, pi)));
    players.append(addBox('', team.players.length));
    const remove = el('button', { className: 'ghost tiny rt-remove', textContent: '×', title: `Remove ${team.name || 'this team'}` });
    remove.setAttribute('aria-label', `Remove team ${team.name || ti + 1}`);
    remove.onclick = () => { rosterTeams.splice(ti, 1); renderRosterGrid(); };
    tr.append(el('td', {}, name), players, el('td', {}, remove));
    body.append(tr);
  });
  rosterCount();
  if (focus === 'last') body.querySelector('tr:last-child .rt-team')?.focus();
}

function rosterPaste(text) {
  const { teams, skipped } = parseSpreadsheet(text);
  if (!teams.length) {
    $('#roster-paste-note').textContent =
      'No teams found. Copy whole rows with the header row.';
    return false;
  }
  rosterTeams = mergeTeams(rosterTeams, teams);
  renderRosterGrid();
  const unnamed = teams.filter((t) => t.placeholder).length;
  const players = teams.reduce((n, t) => n + t.players.length, 0);
  $('#roster-paste-note').textContent =
    `Added ${plural(teams.length, 'team')} (${plural(players, 'player')}).` +
    (skipped ? ` Skipped ${plural(skipped, 'row')} with no players.` : '') +
    (unnamed ? ` ${unnamed} need${unnamed === 1 ? 's' : ''} a team name (highlighted).` : '');
  return true;
}

// A paste of several cells into one grid box is a paste of rows, not a name.
function rosterPasteInto(e) {
  const text = e.clipboardData?.getData('text') ?? '';
  if (!/[\t\n]/.test(text.trim())) return;
  e.preventDefault();
  rosterPaste(text);
}

$('#roster-paste').addEventListener('paste', (e) => {
  const text = e.clipboardData?.getData('text') ?? '';
  e.preventDefault();
  if (rosterPaste(text)) $('#roster-paste').value = '';
});
$('#roster-edit').onclick = openRosterEditor;
$('#roster-add-team').onclick = () => {
  rosterTeams.push({ name: '', players: [], placeholder: false });
  renderRosterGrid('last');
};
$('#roster-clear-all').onclick = () => {
  if (rosterTeams.length && !confirm('Remove every team?')) return;
  rosterTeams = [];
  renderRosterGrid();
};
const closeRosterEditor = () => {
  if (rosterSnapshot() !== rosterSaved && !confirm('Close without saving your roster changes?')) return;
  $('#roster-dialog').close();
};
$('#roster-close').onclick = closeRosterEditor;
$('#roster-cancel').onclick = closeRosterEditor;
// Escape asks first too, when there is something to lose.
$('#roster-dialog').addEventListener('cancel', (e) => { e.preventDefault(); closeRosterEditor(); });
$('#roster-save').onclick = async () => {
  // Blank rows and blank player boxes are the editor's, not the roster's.
  const rows = [...$('#roster-rows').children];
  const used = rosterTeams
    .map((t, i) => ({ team: { ...t, players: t.players.filter((p) => p.trim()) }, row: rows[i] }))
    .filter(({ team }) => team.name.trim() || team.players.length);
  const kept = used.map((u) => u.team);
  rows.forEach((r) => r.classList.remove('rt-error'));
  const { errors } = checkTeams(kept);
  if (errors.length) {
    const lines = errors.slice(0, 4).map((x) => `${kept[x.team].name.trim() || `Team ${x.team + 1}`} ${x.message}`);
    $('#roster-check').textContent = 'Not saved: ' + lines.join('; ') +
      (errors.length > 4 ? `; and ${errors.length - 4} more` : '') + '.';
    $('#roster-check').className = 'msg bad';
    errors.forEach((x) => used[x.team].row?.classList.add('rt-error'));
    return;
  }
  try {
    await api('PUT', `/api/tournaments/${code}/roster`, {
      directorToken, roster: toStoredRoster($('#t-name').textContent, kept)
    });
    rosterTeams = kept;
    rosterSaved = rosterSnapshot();
    $('#roster-dialog').close();
    msay(`Roster saved: ${plural(kept.length, 'team')}.`);
    refreshRoster();
  } catch (e) {
    $('#roster-check').textContent = 'Could not save: ' + e.message;
    $('#roster-check').className = 'msg bad';
  }
};

// YellowFruit: File > QBJ Schema > Import Teams and Rosters Only.
// And the whole tournament as a YellowFruit file (.yft: teams, phases, rounds
// and every final game), which File > Open takes as it is.
$('#roster-yf').onclick = async () => {
  try {
    const { teams } = await loadStoredRoster();
    const name = $('#t-name').textContent;
    const stem = (name || code).replace(/[\\/:*?"<>|]+/g, '').trim() || code;
    const save = (href, download) => {
      const a = el('a', { href, download });
      document.body.append(a);
      a.click();
      setTimeout(() => { if (href.startsWith('blob:')) URL.revokeObjectURL(href); a.remove(); }, 1000);
    };
    save(`/api/tournaments/${code}/yellowfruit.yft?directorToken=${qt(directorToken)}`, `${stem}.yft`);
    if (teams.length) {
      // A second download right after the first: some browsers ask once to allow it.
      setTimeout(() => save(URL.createObjectURL(new Blob([toYellowFruitQbj(name, teams)], { type: 'application/json' })), `${stem} roster.qbj`), 400);
    }
    msay(teams.length
      ? 'Downloaded the .yft (File > Open) and roster .qbj.'
      : 'Downloaded the .yft (File > Open).');
  } catch (e) { msay('Could not build the YellowFruit file: ' + e.message, false); }
};

// Players who joined a roster room under a name the roster doesn't have —
// a sub, a late addition, or a typo the director may want to fix.
async function refreshRosterAlerts() {
  try {
    const { alerts } = await api('GET', `/api/tournaments/${code}/roster-alerts?directorToken=${qt(directorToken)}`);
    const box = $('#roster-alerts');
    box.classList.toggle('hidden', alerts.length === 0);
    $('#roster-alerts-count').textContent = alerts.length ? `(${alerts.length})` : '';
    $('#roster-alerts-list').replaceChildren(...alerts.slice().reverse().map((a) => {
      const when = new Date(a.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      return el('li', {},
        el('strong', { textContent: a.name }),
        el('span', { className: 'muted-count', textContent:
          ` ${a.team ? `· ${a.team} ` : ''}· room ${a.room} · ${when}${a.addedBy ? ` · added by ${a.addedBy}` : ''}` }));
    }));
  } catch { /* leave as-is */ }
}

$('#roster-alerts-clear').onclick = async () => {
  await api('DELETE', `/api/tournaments/${code}/roster-alerts`, { directorToken });
  refreshRosterAlerts();
};

let packetsOpen = false;
async function refreshPackets() {
  try {
    const { packets, alwaysOpen } = await api('GET', `/api/tournaments/${code}/packets?directorToken=${qt(directorToken)}`);
    // A one-room shootout reads every round as soon as it's uploaded: no
    // releasing, so no visibility to show or toggle.
    packetsOpen = alwaysOpen === true;
    $('#packets-release-hint').textContent = packetsOpen
      ? 'With one room, rounds are ready on upload.'
      : 'New rounds start hidden.';
    $('#release-next').classList.toggle('hidden', packetsOpen);
    const visibleCount = packets.filter((p) => p.visible).length;
    $('#packets-count').textContent = !packets.length ? ''
      : packetsOpen ? `(${packets.length})` : `(${visibleCount}/${packets.length} visible)`;
    updateReleaseNext(packets);
    const ul = $('#packets-list');
    ul.innerHTML = '';
    if (!packets.length) { ul.append(el('li', { className: 'empty' }, 'No round packets yet')); return; }
    packets.forEach((p, i) => {
      const li = el('li', { className: 'packet-row' });
      li.dataset.round = p.round;
      if (packets.length > 1) li.append(dragHandle(li, p));
      const nameWrap = el('span', { className: 'pname' });
      // Its place in this list is its round number — what the game files and
      // buzzpoints call it — and the label is the file it came from.
      nameWrap.append(document.createTextNode(`Round ${i + 1}`));
      if (p.round !== String(i + 1)) nameWrap.append(el('span', { className: 'packet-file' }, p.round));
      if (p.tiebreaker) nameWrap.append(el('span', { className: 'tag-badge' }, 'TB'));
      // A moderator's own upload, not the director's: which room's.
      if (p.uploadedBy) nameWrap.append(el('span', { className: 'muted-count' }, ` from room ${p.uploadedBy}`));
      // Rounds uploaded before the count was recorded don't have one.
      if (p.tossups > 0) {
        nameWrap.append(el('span', { className: 'muted-count' },
          ` ${p.tossups} tossup${p.tossups === 1 ? '' : 's'}`));
      }
      li.append(nameWrap);
      const controls = el('span', { className: 'sound-row' });
      if (!packetsOpen) controls.append(packetToggle(p, 'visibility', 'visible', 'Visible'));
      controls.append(packetToggle(p, 'tiebreaker', 'tiebreaker', 'Tiebreaker'));
      // Only on a tiebreaker pool with something to split: a playing round isn't
      // meant to leave the rotation, and a round that is already one question
      // has nothing to gain. An older round with no recorded count still offers
      // it — the server refuses if there's nothing there.
      if (p.tiebreaker && p.tossups !== 1) controls.append(splitButton(p));
      controls.append(renameButton(p, i + 1), replaceButton(p, i + 1), deleteButton(p, i + 1));
      li.append(controls);
      if (p.powerIssues) {
        li.append(el('div', { className: 'ms-check warn' },
          el('div', { className: 'ms-check-head' }, '⚠ Check the powers'),
          el('ul', { className: 'ms-check-issues' }, ...p.powerIssues.map((text) => el('li', {}, text)))));
      }
      if (p.massinger) li.append(massingerCheckRow(p.massinger));
      ul.append(li);
    });
    return packets;
  } catch { /* ignore */ }
}

// After an upload: which of these rounds have tossups with no powers (the
// rows say it too, but the list can be long).
function powerNote(packets, rounds) {
  const odd = (packets || []).map((p, i) => ({ ...p, number: i + 1 })).filter((p) => p.powerIssues && rounds.includes(p.round));
  return odd.length ? ' Check the powers: ' + odd.map((p) => `Round ${p.number}: ${p.powerIssues.join(' ')}`).join(' ') : '';
}

// MASSINGER: under each playing round, whether it gets a pick/ban and anything
// off about its subcategories, with the full list one click away.
function massingerCheckRow(c) {
  const box = el('div', { className: 'ms-check' + (c.applies ? (c.issues.length ? ' warn' : ' ok') : ' bad') });
  const head = c.applies
    ? (c.issues.length ? `⚠ Pick/ban: ${c.subcats.length} subcategories. Check:` : `✓ Pick/ban: ${c.subcats.length} subcategories`)
    : '✕ No pick/ban for this round';
  box.append(el('div', { className: 'ms-check-head' }, head));
  if (c.issues.length) {
    const ul = el('ul', { className: 'ms-check-issues' });
    for (const iss of c.issues) ul.append(el('li', {}, iss.text));
    box.append(ul);
  }
  if (c.subcats.length) {
    const det = el('details', { className: 'ms-check-list' });
    det.append(el('summary', {}, 'Subcategories'));
    det.append(el('p', {}, c.subcats.map((s) => `${s.label}${s.count > 1 ? ` ×${s.count}` : ''}`).join(' · ')));
    box.append(det);
  }
  return box;
}

// One-click release of the next round: the button always names exactly which
// packet it will make visible to moderators, so mid-tournament it's a single
// unambiguous action.
function updateReleaseNext(packets) {
  const btn = $('#release-next');
  if (!btn) return;
  // The list arrives in the director's order, so the next round is the first
  // unreleased one in it.
  const next = packets.find((p) => !p.visible && !p.tiebreaker);
  if (!next) {
    btn.disabled = true;
    btn.textContent = packets.some((p) => !p.tiebreaker) ? 'All packets released' : 'Release next packet';
    return;
  }
  btn.disabled = false;
  btn.textContent = `Release "Round ${next.round}" packet`;
  btn.onclick = async () => {
    btn.disabled = true;
    try {
      await api('PUT', `/api/tournaments/${code}/packets/${qt(next.round)}/visibility`, { directorToken, visible: true });
      msay(`Released the Round ${next.round} packet.`);
      refreshPackets();
      refreshTiebreakers();
    } catch (e) {
      msay('Could not release: ' + e.message, false);
      btn.disabled = false;
    }
  };
}

// Drag a round by its handle to move it; with the handle focused, the arrow
// keys move it one place. Pointer events rather than HTML5 drag-and-drop, which
// does nothing on a phone or tablet. The new order is saved on drop.
function dragHandle(li, p) {
  const h = el('button', {
    className: 'drag-handle', type: 'button', textContent: '⠿',
    title: 'Drag or use arrow keys to reorder'
  });
  h.setAttribute('aria-label', `Move Round ${p.round}`);

  h.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    // Listening on the document, not the handle: moving the row in the DOM
    // releases any pointer capture the handle holds, ending the drag a row in.
    const ul = li.parentElement;
    const before = rowOrder(ul);
    li.classList.add('dragging');
    const move = (ev) => {
      // Whichever row the pointer is over, put this one on that side of it.
      const over = [...ul.children].find((r) => {
        const b = r.getBoundingClientRect();
        return r !== li && ev.clientY >= b.top && ev.clientY <= b.bottom;
      });
      if (!over) return;
      const b = over.getBoundingClientRect();
      ul.insertBefore(li, ev.clientY < b.top + b.height / 2 ? over : over.nextSibling);
    };
    const up = () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', up);
      li.classList.remove('dragging');
      if (rowOrder(ul).join('\n') !== before.join('\n')) saveOrder(ul);
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
  });

  h.addEventListener('keydown', (e) => {
    const ul = li.parentElement;
    if (e.key === 'ArrowUp' && li.previousElementSibling) ul.insertBefore(li, li.previousElementSibling);
    else if (e.key === 'ArrowDown' && li.nextElementSibling) ul.insertBefore(li.nextElementSibling, li);
    else return;
    e.preventDefault();
    h.focus();
    saveOrder(ul);
  });
  return h;
}

const rowOrder = (ul) => [...ul.children].map((r) => r.dataset.round).filter(Boolean);

// Saved per move; a quick run of arrow presses collapses into one save.
let orderTimer = null;
function saveOrder(ul) {
  clearTimeout(orderTimer);
  orderTimer = setTimeout(async () => {
    try {
      const { packets } = await api('PUT', `/api/tournaments/${code}/packets-order`,
        { directorToken, rounds: rowOrder(ul) });
      updateReleaseNext(packets);
      // A row's number is its place in the list, so a move renumbers them.
      refreshPackets();
    } catch (e) {
      msay('Could not save the round order: ' + e.message, false);
      refreshPackets();
    }
  }, 300);
}

// Breaks a tiebreaker round into one round per question, so each can be
// released on its own. Confirmed first: it makes twenty rounds out of one, and
// that's a lot of list to undo by hand.
const gamesNote = (p) => (p.games > 0
  ? `\n\n${p.games} game${p.games === 1 ? ' has' : 's have'} already been played on it.`
  : '');

// A new file for one round: it keeps the round's name, place, release and
// tiebreaker setting.
function replaceButton(p, number) {
  const btn = el('button', { className: 'ghost tiny', textContent: 'Replace…' });
  btn.title = 'Upload a new file for this round';
  btn.setAttribute('aria-label', `Replace the packet for Round ${number}`);
  const pick = el('input', { type: 'file', accept: '.json,application/json', className: 'hidden' });
  btn.onclick = () => pick.click();
  pick.onchange = async () => {
    const file = pick.files?.[0];
    pick.value = '';
    if (!file) return;
    let packet;
    try {
      packet = JSON.parse(await file.text());
      if (!Array.isArray(packet.tossups) || !packet.tossups.length) throw new Error('no tossups');
    } catch { return msay(`"${file.name}" isn't a packet JSON file.`, false); }
    const was = p.tossups > 0 ? ` (${p.tossups} tossups)` : '';
    if (!confirm(`Replace Round ${number}${p.round !== String(number) ? ` ("${p.round}")` : ''}${was} with "${file.name}" (${packet.tossups.length} tossups)?`
      + (p.games > 0 ? '\n\nGames already played keep their scores.' : ''))) return;
    btn.disabled = true;
    try {
      await api('PUT', `/api/tournaments/${code}/packets/${qt(p.round)}`, { directorToken, packet, source: file.name });
      msay(`Replaced the Round ${number} packet with "${file.name}".`);
      const note = powerNote(await refreshPackets(), [p.round]);
      if (note) msay(mmsg.textContent + note, false);
      refreshTiebreakers();
    } catch (e) {
      msay('Could not replace: ' + e.message, false);
    } finally { btn.disabled = false; }
  };
  const wrap = el('span', { className: 'packet-replace' }, btn, pick);
  return wrap;
}

function renameButton(p, number) {
  const btn = el('button', { className: 'ghost tiny', textContent: 'Rename…' });
  btn.setAttribute('aria-label', `Rename the packet for Round ${number}`);
  btn.onclick = async () => {
    const to = (prompt(`New label for "${p.round}"`
      + (p.games > 0 ? `\n\n${p.games} game${p.games === 1 ? '' : 's'} already played keep the old label.` : ''), p.round) || '').trim();
    if (!to || to === p.round) return;
    btn.disabled = true;
    try {
      await api('PUT', `/api/tournaments/${code}/packets/${qt(p.round)}/rename`, { directorToken, to });
      msay(`Renamed "${p.round}" to "${to}".`);
      refreshPackets();
      refreshTiebreakers();
    } catch (e) {
      msay(e.message === 'exists' ? `There is already a packet called "${to}".` : 'Could not rename: ' + e.message, false);
      btn.disabled = false;
    }
  };
  return btn;
}

function deleteButton(p, number) {
  const btn = el('button', { className: 'ghost tiny packet-delete', textContent: 'Delete' });
  btn.setAttribute('aria-label', `Delete the packet for Round ${number}`);
  btn.onclick = async () => {
    if (!confirm(`Delete the packet for Round ${number}${p.round !== String(number) ? ` ("${p.round}")` : ''}? This can't be undone.`
      + gamesNote(p)
      + (p.games > 0 ? ' Those games stay in the stats but leave the buzzpoints download.' : '')
      + (p.visible ? '\n\nModerators will no longer be able to load it.' : ''))) return;
    btn.disabled = true;
    try {
      await api('DELETE', `/api/tournaments/${code}/packets/${qt(p.round)}`, { directorToken });
      msay(`Deleted the Round ${number} packet.`);
      refreshPackets();
      refreshTiebreakers();
    } catch (e) {
      msay('Could not delete: ' + e.message, false);
      btn.disabled = false;
    }
  };
  return btn;
}

function splitButton(p) {
  const btn = el('button', { className: 'ghost tiny', textContent: 'Split' });
  btn.title = 'Make one releasable round per tossup';
  btn.onclick = async () => {
    const count = p.tossups > 0 ? `${p.tossups} ` : '';
    if (!confirm(`Split "Round ${p.round}" into ${count}hidden tiebreaker rounds, one per tossup?

`
      + 'They replace the original round.')) return;
    btn.disabled = true;
    try {
      const { created } = await api('POST', `/api/tournaments/${code}/packets/${qt(p.round)}/split-tiebreakers`,
        { directorToken });
      msay(`Split "Round ${p.round}" into ${created.length} hidden tiebreaker round${created.length === 1 ? '' : 's'}.`);
      refreshPackets();
      refreshTiebreakers();
    } catch (e) {
      msay('Could not split: ' + e.message, false);
      btn.disabled = false;
    }
  };
  return btn;
}

// A labeled checkbox that flips one flag (visibility/tiebreaker) on a round.
function packetToggle(p, endpoint, flag, label) {
  const toggle = el('label', { className: 'toggle' });
  const cb = el('input', { type: 'checkbox' });
  cb.checked = !!p[flag];
  cb.onchange = async () => {
    try {
      await api('PUT', `/api/tournaments/${code}/packets/${qt(p.round)}/${endpoint}`, { directorToken, [flag]: cb.checked });
      refreshPackets();
      refreshTiebreakers();
    } catch (e) { msay(`Could not change ${label.toLowerCase()}: ` + e.message, false); cb.checked = !cb.checked; }
  };
  toggle.append(cb, document.createTextNode(' ' + label));
  return toggle;
}

async function refreshMembers() {
  try {
    const { members } = await api('GET', `/api/tournaments/${code}/members?directorToken=${qt(directorToken)}`);
    const pending = members.filter((m) => m.status === 'pending').length;
    $('#members-count').textContent = members.length ? `(${pending} pending / ${members.length})` : '';
    $('#members-empty').classList.toggle('hidden', members.length > 0);
    const ul = $('#members-list');
    const choices = await assignmentChoices();
    ul.innerHTML = '';
    // Pending first.
    const order = { pending: 0, approved: 1, denied: 2 };
    for (const m of [...members].sort((a, b) => (order[a.status] ?? 3) - (order[b.status] ?? 3))) {
      const li = el('li', { className: m.status === 'denied' ? 'gone' : '' });
      const col = el('span', { className: 'pcol' });
      col.append(el('span', { className: 'pname' }, m.username));
      const bye = m.scope === 'assigned' ? ' · reads on byes' : '';
      col.append(el('span', { className: 'pjoined' }, `Status: ${m.status}${bye}`));
      li.append(col);
      const actions = el('span', { className: 'sound-row' });
      const setStatus = async (status) => {
        try { await api('PUT', `/api/tournaments/${code}/members/${m.accountId}`, { directorToken, status }); refreshMembers(); }
        catch (e) { msay('Could not update account: ' + e.message, false); }
      };
      if (m.status !== 'approved') actions.append(mkBtn('Approve', 'tiny primary', () => setStatus('approved')));
      if (m.status !== 'denied') actions.append(mkBtn('Deny', 'tiny ghost', () => setStatus('denied')));
      li.append(actions);
      if (m.status === 'approved' && !m.director) li.append(memberAccessEditor(m, choices));
      ul.append(li);
    }
    renderAssignmentsByRound(members, choices);
  } catch { /* ignore */ }
}

// The rounds (in the director's order) and rooms a moderator can be assigned.
async function assignmentChoices() {
  const [{ packets }, t] = await Promise.all([
    api('GET', `/api/tournaments/${code}/packets?directorToken=${qt(directorToken)}`).catch(() => ({ packets: [] })),
    api('GET', `/api/tournaments/${code}`).catch(() => null)
  ]);
  const rooms = (t?.rooms || []).map((c) => ({ code: c, name: t.roomNames?.[c] || '' }));
  return { rounds: packets.map((p) => String(p.round)), rooms };
}
// "Round 4", or the round's own name when it already says "round"
// ("MASSINGER Round 01"), never "Round MASSINGER Round 01".
const roundName = (r) => (/\bround\b/i.test(String(r)) ? String(r) : `Round ${r}`);
const roomLabel = (rooms, rc) => { const r = rooms.find((x) => x.code === rc); return r?.name ? `${r.name} (${rc})` : `Room ${rc}`; };

// Full moderator (any room, any round: how every moderator worked before), or
// only the rounds and rooms assigned here: a player who reads on their byes
// never sees a packet their team still has to play.
function memberAccessEditor(m, { rounds, rooms }) {
  const box = el('div', { className: 'member-access' });
  const assigned = m.scope === 'assigned';
  const list = [...(m.assignments || [])];
  const save = async (scope, assignments) => {
    try {
      await api('PUT', `/api/tournaments/${code}/members/${m.accountId}/access`, { directorToken, scope, assignments });
      refreshMembers();
    } catch (e) { msay('Could not change access: ' + e.message, false); }
  };

  const mode = el('select');
  mode.setAttribute('aria-label', `What ${m.username} may moderate`);
  mode.append(
    el('option', { value: 'all' }, 'Full moderator: any room, any round'),
    el('option', { value: 'assigned' }, 'Assigned rounds only (plays the rest)')
  );
  mode.value = assigned ? 'assigned' : 'all';
  mode.onchange = () => save(mode.value, list);
  box.append(mode);
  if (!assigned) return box;

  const chips = el('ul', { className: 'assign-chips' });
  if (!list.length) chips.append(el('li', { className: 'hint' }, 'No rounds assigned yet.'));
  for (const a of list) {
    const x = mkBtn('×', 'tiny ghost', () => save('assigned', list.filter((y) => y !== a)));
    x.title = 'Remove'; x.setAttribute('aria-label', `Remove ${roundName(a.round)} in ${roomLabel(rooms, a.room)}`);
    chips.append(el('li', {}, el('span', {}, `${roundName(a.round)} · ${roomLabel(rooms, a.room)}`), x));
  }
  box.append(chips);

  const round = el('select');
  round.setAttribute('aria-label', 'Round');
  round.append(el('option', { value: '' }, 'Round…'), ...rounds.map((r) => el('option', { value: r }, roundName(r))));
  const room = el('select');
  room.setAttribute('aria-label', 'Room');
  room.append(el('option', { value: '' }, 'Room…'), ...rooms.map((r) => el('option', { value: r.code }, roomLabel(rooms, r.code))));
  const add = mkBtn('Assign', 'tiny primary', () => {
    if (!round.value || !room.value) return msay('Pick a round and a room to assign.', false);
    if (list.some((a) => a.round === round.value && a.room === room.value)) return;
    save('assigned', [...list, { round: round.value, room: room.value }]);
  });
  box.append(el('div', { className: 'row assign-add' }, round, room, add));
  if (!rounds.length || !rooms.length) {
    box.append(el('p', { className: 'hint' }, !rounds.length ? 'Upload packets first.' : 'Add rooms first.'));
  }
  return box;
}

// Who reads where, round by round, for the assigned readers: the gaps show.
function renderAssignmentsByRound(members, { rounds, rooms }) {
  const box = $('#assign-by-round');
  const scoped = members.filter((m) => m.status === 'approved' && m.scope === 'assigned');
  box.classList.toggle('hidden', scoped.length === 0);
  if (!scoped.length) return;
  const byRound = new Map();
  for (const m of scoped) for (const a of m.assignments || []) {
    if (!byRound.has(a.round)) byRound.set(a.round, []);
    byRound.get(a.round).push(`${roomLabel(rooms, a.room)}: ${m.username}`);
  }
  const order = [...rounds, ...[...byRound.keys()].filter((r) => !rounds.includes(r))];
  const ul = el('ul', { className: 'assign-rounds' });
  for (const r of order) {
    const who = byRound.get(r);
    ul.append(el('li', {}, el('strong', {}, roundName(r)), ' ', who ? who.join(' · ') : el('span', { className: 'hint' }, 'nobody assigned')));
  }
  box.replaceChildren(el('h4', {}, 'Assigned readers by round'), ul);
}
function mkBtn(text, className, onclick) {
  const b = el('button', { className }, text);
  b.onclick = onclick;
  return b;
}

const stripHtml = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/\(\*\)/g, '').replace(/\s+/g, ' ').trim();

async function refreshTiebreakers() {
  try {
    const { tossups, usage } = await api('GET', `/api/tournaments/${code}/tiebreakers?directorToken=${qt(directorToken)}`);
    $('#tb-count').textContent = tossups.length ? `(${tossups.length} questions)` : '';
    $('#tb-empty').classList.toggle('hidden', tossups.length > 0);
    // Which teams heard each tiebreaker question.
    const heard = new Map();
    for (const u of usage) {
      const key = `${u.tbRound}|${u.questionNumber}`;
      if (!heard.has(key)) heard.set(key, { teams: new Set(), where: [] });
      const h = heard.get(key);
      (u.teams || []).forEach((t) => h.teams.add(t));
      h.where.push(`Room ${u.room} · R${u.gameRound}`);
    }
    const ul = $('#tb-list');
    ul.innerHTML = '';
    for (const tu of tossups) {
      const h = heard.get(`${tu.round}|${tu.questionNumber}`);
      const li = el('li', { className: h ? 'gone' : '' });
      const col = el('span', { className: 'pcol' });
      col.append(el('span', { className: 'pname' }, `${tu.round} #${tu.questionNumber}: ${stripHtml(tu.question).slice(0, 70)}…`));
      col.append(el('span', { className: 'pjoined' },
        h ? `Heard by: ${[...h.teams].join(', ')}  (${h.where.join('; ')})` : 'Unused'));
      li.append(col);
      ul.append(li);
    }
  } catch { /* ignore */ }
}

async function refreshExports() {
  try {
    const { exports } = await api('GET', `/api/tournaments/${code}/exports?directorToken=${qt(directorToken)}`);
    $('#exports-count').textContent = exports.length ? `(${exports.length})` : '';
    $('#exports-empty').classList.toggle('hidden', exports.length > 0);
    const ul = $('#exports-list');
    ul.innerHTML = '';
    // One compact row per round: the round plus a chip per room that downloads
    // that match's QBJ (stored as ROOM-ROUND.qbj; downloaded the way stock MODAQ
    // names it, Round_N_Team_Team.qbj, N being the round's place in Packets).
    const byRound = new Map();
    for (const x of exports) {
      const base = x.filename.replace(/\.qbj$/, '');
      const dash = base.lastIndexOf('-');
      const room = dash > 0 ? base.slice(0, dash) : base;
      const round = dash > 0 ? base.slice(dash + 1) : '?';
      if (!byRound.has(round)) byRound.set(round, []);
      byRound.get(round).push({ room, x });
    }
    const numberOf = (round) => byRound.get(round).find((g) => g.x.number)?.x.number ?? null;
    const rounds = [...byRound.keys()].sort((a, b) => {
      const na = numberOf(a) ?? Number(a), nb = numberOf(b) ?? Number(b);
      return Number.isFinite(na) && Number.isFinite(nb) ? na - nb : a.localeCompare(b);
    });
    for (const round of rounds) {
      const games = byRound.get(round).sort((a, b) => a.room.localeCompare(b.room));
      const li = el('li', {});
      const number = numberOf(round);
      const head = el('span', { className: 'pname' }, `Round ${number ?? round}`);
      if (number && round !== String(number)) head.append(el('span', { className: 'packet-file' }, round));
      li.append(head);
      const chips = el('span', { className: 'export-chips' });
      for (const { room, x } of games) {
        const url = `/api/tournaments/${code}/exports/${qt(x.filename)}?directorToken=${qt(directorToken)}`;
        const teams = x.teams?.length ? x.teams.join(' vs ') : '';
        const game = el('span', { className: `export-game${x.removed ? ' removed' : ''}` });
        game.append(el('a', {
          className: 'chip', href: url, download: x.downloadName || x.filename,
          title: `${teams ? teams + ' · ' : ''}${x.downloadName || x.filename} · ${(x.size / 1024).toFixed(1)} KB · ${new Date(x.savedAt).toLocaleString()}`,
        }, roomNames[room] || room));
        if (teams) game.append(el('span', { className: 'export-teams' }, teams));
        if (!x.removed) game.append(correctGameButton(x));
        game.append(removeGameButton(x, round, room, teams));
        chips.append(game);
      }
      li.append(chips);
      ul.append(li);
    }
  } catch { /* ignore */ }
}

// Open a finished game in MODAQ to fix it (a buzz on the wrong player, a
// wrong ruling): the server makes a private correction room seeded with the
// game, and what is changed there goes straight back into these stats.
function correctGameButton(x) {
  const btn = el('button', { className: 'ghost tiny export-remove' }, 'Edit');
  btn.title = 'Correct this game in MODAQ. Changes save to the stats.';
  btn.onclick = async () => {
    // Opened now, while the click still counts, so no pop-up blocker stops it.
    const tab = window.open('about:blank', '_blank');
    btn.disabled = true;
    try {
      const r = await api('POST', `/api/tournaments/${code}/exports/${qt(x.filename)}/correct`, { directorToken });
      remember('staffToken:' + r.code, r.readerToken);
      remember('staffRole:' + r.code, 'reader');
      const url = `/modaq?room=${r.code}`;
      if (tab) tab.location = url; else location.href = url;
      msay('Opened in MODAQ. Changes save to the stats.');
    } catch (e) {
      tab?.close();
      msay(e.message, false);
    }
    btn.disabled = false;
  };
  return btn;
}

// Take a game out of the stats, or put it back. Reversible, so it asks once
// and doesn't make a ceremony of it.
function removeGameButton(x, round, room, teams) {
  const btn = el('button', { className: 'ghost tiny export-remove' }, x.removed ? 'Restore' : 'Remove');
  btn.title = x.removed ? 'Count this game in the stats again' : 'Leave this game out of the stats';
  btn.onclick = async () => {
    const what = `Round ${round}, room ${room}${teams ? ` (${teams})` : ''}`;
    if (!x.removed && !confirm(`Remove ${what} from the stats? Restore puts it back.`)) return;
    btn.disabled = true;
    try {
      await api('PUT', `/api/tournaments/${code}/exports/${qt(x.filename)}/removed`, { directorToken, removed: !x.removed });
      msay(x.removed ? `${what} counts in the stats again.` : `${what} is out of the stats.`);
      refreshExports();
    } catch (e) {
      msay('Could not change that game: ' + e.message, false);
      btn.disabled = false;
    }
  };
  return btn;
}

async function refreshErrata() {
  try {
    const { errata } = await api('GET', `/api/tournaments/${code}/errata?directorToken=${qt(directorToken)}`);
    // Errata proper (a plain, static list of corrections) and thrown-out
    // questions are different things — render them in separate lists.
    const sorted = [...errata].sort((a, b) => (b.at || 0) - (a.at || 0));
    const corrections = sorted.filter((e) => !e.thrownOut);
    const thrown = sorted.filter((e) => e.thrownOut);

    const row = (e) => {
      const li = el('li', {});
      const col = el('span', { className: 'pcol' });
      col.append(el('span', { className: 'pname' },
        `${e.questionType === 'bonus' ? 'Bonus' : 'Tossup'} ${e.questionNumber} — Round ${e.round} · Room ${e.room}`
        // From a player (the tournament lets them flag errata): who.
        + (e.source === 'player' ? ` · ${e.by || 'a player'}${e.team ? ` (${e.team})` : ''}` : '')));
      if (e.text) col.append(el('span', { className: 'pjoined', style: 'white-space: pre-line' }, e.text));
      li.append(col);
      return li;
    };

    $('#errata-count').textContent = corrections.length ? `(${corrections.length})` : '';
    $('#errata-empty').classList.toggle('hidden', corrections.length > 0);
    const ul = $('#errata-list');
    ul.innerHTML = '';
    for (const e of corrections) ul.append(row(e));

    $('#thrown-count').textContent = thrown.length ? `(${thrown.length})` : '';
    $('#thrown-empty').classList.toggle('hidden', thrown.length > 0);
    const tul = $('#thrown-list');
    tul.innerHTML = '';
    for (const e of thrown) tul.append(row(e));
  } catch { /* ignore */ }
}

// Protests players lodge in the rooms, as they happen. They reach the list
// below only once a moderator records them in MODAQ, so this is the early
// word: a short "just lodged" list, and (when the director turns it on) a
// browser notification for each new one, so a protest isn't missed while the
// director is on another tab.
const NOTIFY_KEY = 'protestNotify:' + code;
const SEEN_KEY = 'protestSeen:' + code;
const roomProtestsSince = Date.now() - 6 * 60 * 60 * 1000;   // the last few hours
let seenProtests = new Set();
try { seenProtests = new Set(JSON.parse(recall(SEEN_KEY) || '[]')); } catch { /* fresh */ }
let firstProtestPoll = true;

function protestNotifyOn() {
  return recall(NOTIFY_KEY) === '1' && 'Notification' in window && Notification.permission === 'granted';
}
function renderNotifyButton() {
  const btn = $('#protests-notify');
  if (!btn) return;
  const note = $('#protests-notify-note');
  const supported = 'Notification' in window;
  const on = protestNotifyOn();
  btn.textContent = on ? 'Notifications on' : 'Notify me';
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  btn.disabled = !supported;
  const blocked = supported && Notification.permission === 'denied';
  note.classList.toggle('hidden', !(blocked || !supported || on));
  note.textContent = !supported ? "This browser can't show notifications."
    : blocked ? 'Notifications are blocked. Allow them in site settings.'
      : 'Notifies you of new protests while this page is open.';
}
$('#protests-notify').onclick = async () => {
  if (protestNotifyOn()) { remember(NOTIFY_KEY, '0'); renderNotifyButton(); return; }
  if (!('Notification' in window)) return;
  let perm = Notification.permission;
  if (perm === 'default') perm = await Notification.requestPermission();
  remember(NOTIFY_KEY, perm === 'granted' ? '1' : '0');
  renderNotifyButton();
};
renderNotifyButton();

async function pollRoomProtests() {
  try {
    const { protests } = await api('GET', `/api/tournaments/${code}/room-protests?since=${roomProtestsSince}&directorToken=${qt(directorToken)}`);
    const ul = $('#room-protests-list');
    ul.classList.toggle('hidden', protests.length === 0);
    ul.replaceChildren(...protests.slice(-8).reverse().map((p) => {
      const when = new Date(p.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      const li = el('li', {});
      const col = el('span', { className: 'pcol' });
      col.append(el('span', { className: 'pname' }, `Just lodged — ${p.roomName || `Room ${p.room}`}${p.round ? `, round ${p.round}` : ''}, ${p.part === 'bonus' ? 'bonus on ' : ''}question ${p.cycle}`));
      col.append(el('span', { className: 'pjoined' }, `${p.byName}${p.byTeam ? ` (${p.byTeam})` : ''} · ${when}${p.reason ? ` · ${p.reason}` : ''}`));
      li.append(col);
      return li;
    }));
    const fresh = protests.filter((p) => !seenProtests.has(p.id));
    // The first look only learns what is already there: opening the console
    // shouldn't fire a notification for every protest of the afternoon.
    if (!firstProtestPoll && protestNotifyOn()) {
      for (const p of fresh) {
        const n = new Notification(`Protest: ${p.roomName || `Room ${p.room}`}, ${p.part === 'bonus' ? 'bonus on ' : ''}question ${p.cycle}`, {
          body: `${p.byName}${p.byTeam ? ` (${p.byTeam})` : ''}${p.reason ? ` — ${p.reason}` : ''}`,
          tag: `protest-${p.id}`
        });
        n.onclick = () => { window.focus(); document.querySelector(".tab[data-tab='results']")?.click(); n.close(); };
      }
    }
    for (const p of fresh) seenProtests.add(p.id);
    if (fresh.length) remember(SEEN_KEY, JSON.stringify([...seenProtests].slice(-200)));
    firstProtestPoll = false;
  } catch { /* try again next time */ }
}
pollRoomProtests();
setInterval(pollRoomProtests, 15000);

async function refreshProtests() {
  try {
    const { protests } = await api('GET', `/api/tournaments/${code}/protests?directorToken=${qt(directorToken)}`);
    const open = protests.filter((p) => p.status === 'pending' || p.status === 'matters').length;
    $('#protests-count').textContent = protests.length ? `(${open} open / ${protests.length})` : '';
    $('#protests-empty').classList.toggle('hidden', protests.length > 0);
    const ul = $('#protests-list');
    ul.innerHTML = '';
    const statusLabel = {
      pending: 'game in progress', matters: 'COULD CHANGE RESULT', moot: 'moot',
      upheld: 'UPHELD', denied: 'denied',
    };
    for (const p of protests) {
      const settled = p.status === 'moot' || p.status === 'denied';
      const li = el('li', { className: settled ? 'gone' : '' });
      const col = el('span', { className: 'pcol' });
      const what = p.type === 'bonus' ? `Bonus ${p.question}${p.part ? ` part ${p.part}` : ''}` : `Tossup ${p.question}`;
      const nameRow = el('span', { className: 'pname-wrap' });
      nameRow.append(el('span', { className: 'pname' }, `${what} — Round ${p.round} · Room ${p.room} · ${p.team}`));
      if (p.status === 'matters') nameRow.append(el('span', { className: 'offline-badge' }, 'DECIDES GAME'));
      col.append(nameRow);
      const score = p.teams.map((t) => `${t.name} ${t.total}`).join(', ');
      let detail = `${statusLabel[p.status] || p.status} · ${score}${p.reason ? ` · "${p.reason}"` : ''}`;
      if (p.ruling) {
        const adj = (p.ruling.adjustments || []).map((a) => `${a.points > 0 ? '+' : ''}${a.points} ${a.team}`).join(', ');
        detail = `${statusLabel[p.status]}${adj ? ` (${adj})` : ''}${p.ruling.note ? ` · "${p.ruling.note}"` : ''} · ${score}`;
      }
      // A protest can be settled on the score and still owe a question. That
      // is not a finished protest, and the list has to say so.
      const owes = (p.ruling?.gameplay || []).filter((g) => !g.conditional);
      if (owes.length && !p.ruling?.playedAt) {
        detail += ` · STILL TO PLAY: ${owes.map((g) => g.kind).join(', ')}`;
      }
      col.append(el('span', { className: 'pjoined' }, detail));
      li.append(col);
      // Ruling controls: rule an open protest, or clear an existing ruling.
      const actions = el('span', { className: 'sound-row' });
      if (p.ruling) {
        actions.append(mkBtn('Clear ruling', 'tiny ghost', () => ruleProtest(p, null, '', [])));
      } else if (!p.live) {
        actions.append(mkBtn('Rule…', 'tiny primary', () => toggleRuleForm(li, p)));
      }
      li.append(actions);
      ul.append(li);
    }
  } catch { /* ignore */ }
}

// Resolving a protest. The director picks one of the ACF resolutions rather
// than typing point numbers: undoing a cycle correctly means finding every buzz
// on it — the neg the protesting team took, whatever the other team scored
// answering after them, and the bonus that followed — from a match record,
// after the round, under time pressure. The server works that out (see
// server/resolution.js) and this shows it before anything is committed.
//
// The director still decides. H.11 gives them the authority; what changes is
// that they are confirming arithmetic instead of doing it.
let RESOLUTIONS = null;

async function resolutionsList() {
  if (!RESOLUTIONS) {
    try { RESOLUTIONS = (await api('GET', '/api/protest-resolutions')).resolutions; }
    catch { RESOLUTIONS = []; }
  }
  return RESOLUTIONS;
}

async function toggleRuleForm(li, p) {
  const existing = li.querySelector('.rule-form');
  if (existing) { existing.remove(); return; }
  const form = el('div', { className: 'rule-form' });
  const holder = li.querySelector('.pcol') || li;
  holder.append(form);

  const choices = await resolutionsList();
  const pick = el('select');
  for (const r of choices) pick.append(el('option', { value: r.id, textContent: `${r.label} (${r.rule})` }));

  const award = el('select', { className: 'hidden' });
  const note = el('input', { placeholder: 'Ruling note (optional)' });
  const preview = el('div', { className: 'rule-preview' });
  const actions = el('div', { className: 'sound-row' });

  // What this resolution would do, worked out from the match — shown before
  // the director commits, and refreshed whenever they change their mind.
  async function refresh() {
    const chosen = choices.find((r) => r.id === pick.value);
    preview.replaceChildren(el('div', { className: 'rule-detail', textContent: chosen?.detail || '' }));
    let out;
    try {
      out = await api('POST', `/api/tournaments/${code}/protests/preview`, {
        directorToken, room: p.room, round: p.round, type: p.type, question: p.question,
        part: p.part, team: p.team, resolution: pick.value, award: Number(award.value) || undefined
      });
    } catch (e) {
      preview.append(el('div', { className: 'rule-warn', textContent: 'Could not preview: ' + e.message }));
      return;
    }

    // The award only has a choice to offer on a tossup with powers in play.
    if (pick.value !== 'denied' && (out.awardOptions || []).length > 1) {
      if (!award.options.length) {
        for (const v of out.awardOptions) award.append(el('option', { value: String(v), textContent: `${v} points` }));
        award.value = String(out.awardOptions[0]);
      }
      award.classList.remove('hidden');
    } else {
      award.classList.add('hidden');
    }

    for (const line of out.explain || []) preview.append(el('div', { className: 'rule-line', textContent: line }));
    if (!(out.explain || []).length) preview.append(el('div', { className: 'rule-line', textContent: 'No score changes.' }));
    for (const w of out.warnings || []) preview.append(el('div', { className: 'rule-warn', textContent: w }));
    for (const g of out.gameplay || []) {
      preview.append(el('div', { className: 'rule-play' + (g.conditional ? ' rule-maybe' : '') },
        el('strong', {}, g.conditional ? 'May need playing: ' : 'Needs playing: '), `${g.why} (${g.rule})`));
    }

    actions.replaceChildren();
    actions.append(mkBtn('Apply this resolution', 'tiny primary', () => applyResolution(p, pick.value, note.value, award)));
    // Something to play means a room to play it in, and links to get the
    // teams back — the protest is not finished when the score is corrected.
    if ((out.gameplay || []).some((g) => !g.conditional)) {
      actions.append(mkBtn('Apply and open a replay room', 'tiny',
        () => applyResolution(p, pick.value, note.value, award, true)));
    }
  }

  pick.onchange = refresh;
  award.onchange = refresh;
  form.append(el('div', { className: 'sound-row' }, pick, award), preview, note, actions);
  refresh();
}

async function applyResolution(p, resolution, note, award, withReplay) {
  try {
    await api('PUT', `/api/tournaments/${code}/protests/ruling`, {
      directorToken,
      room: p.room, round: p.round, type: p.type, question: p.question, part: p.part, team: p.team,
      resolution, note, award: Number(award?.value) || undefined
    });
    if (!withReplay) {
      msay(resolution === 'denied'
        ? 'Protest denied.'
        : 'Resolved. Stats updated.');
    } else {
      const r = await api('POST', `/api/tournaments/${code}/protests/replay`, {
        directorToken, room: p.room, round: p.round, type: p.type, question: p.question,
        part: p.part, team: p.team, resolution, award: Number(award?.value) || undefined
      });
      showReplayLinks(r);
    }
    refreshProtests();
  } catch (e) { msay('Could not resolve: ' + e.message, false); }
}

// The links that bring everyone back: one for whoever reads the replacement
// questions, one to send both teams.
function showReplayLinks(r) {
  const box = $('#replay-links');
  if (!box) { msay(`Replay room ${r.room} created.`); return; }
  const url = (path) => location.origin + path;
  box.classList.remove('hidden');
  box.replaceChildren(
    el('h5', {}, `Replay room ${r.room}`),
    el('p', { className: 'hint' },
      'Send the player link to both teams. Open the reader link yourself.'),
    el('div', { className: 'sound-row' },
      el('a', { className: 'chip', href: r.reader, target: '_blank', rel: 'noopener', textContent: 'Open as reader' }),
      el('input', { readOnly: true, value: url(r.players), onclick: (e) => e.target.select() })),
    ...r.gameplay.map((g) => el('p', { className: 'hint', textContent: `${g.why} (${g.rule})` }))
  );
  msay(`Replay room ${r.room} created.`);
}

async function ruleProtest(p, status, note, adjustments) {
  try {
    await api('PUT', `/api/tournaments/${code}/protests/ruling`, {
      directorToken,
      room: p.room, round: p.round, type: p.type, question: p.question, part: p.part, team: p.team,
      status, note, adjustments,
    });
    msay(status == null ? 'Ruling cleared. The protest is open again.'
      : status === 'upheld' ? 'Protest upheld. Stats updated.'
        : 'Protest denied.');
    refreshProtests();
  } catch (e) { msay('Could not save ruling: ' + e.message, false); }
}

$('#add-rooms').onclick = async () => {
  const base = $('#room-base').value.trim() || 'Room'; // default -> "Room 1", "Room 2", …
  const qty = Math.max(1, Math.min(50, parseInt($('#room-qty').value, 10) || 1));
  $('#add-rooms').disabled = true;
  say(`Creating ${qty} room${qty > 1 ? 's' : ''}…`);
  const rooms = loadRooms();
  const startIndex = rooms.length;
  try {
    for (let i = 0; i < qty; i++) {
      const name = `${base} ${startIndex + i + 1}`;
      const r = await api('POST', '/api/rooms', { tournamentCode: code, name, directorToken });
      rooms.push({ code: r.code, name: r.name, readerToken: r.readerToken, coReaderToken: r.coReaderToken });
      saveRooms(rooms);          // persist incrementally so nothing is lost
      render();
    }
    say(`Added ${qty} room${qty > 1 ? 's' : ''}.`);
    // A second room in a shootout brings releasing back (see packetsAlwaysOpen).
    refreshPackets();
  } catch (e) {
    say('Could not create rooms: ' + e.message, false);
  }
  $('#add-rooms').disabled = false;
};

function linkRow(label, url) {
  const row = el('div', { className: 'copy-field link-row' });
  const input = el('input', { readOnly: true, value: url });
  const copy = el('button', { className: 'tiny' }, 'Copy');
  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(url); } catch { input.select(); document.execCommand('copy'); }
    const o = copy.textContent; copy.textContent = 'Copied!'; setTimeout(() => { copy.textContent = o; }, 1200);
  };
  const open = el('a', { className: 'btnlink tiny', href: url, target: '_blank', rel: 'noopener' }, 'Open');
  row.append(el('span', { className: 'link-label' }, label), input, copy, open);
  return row;
}

// ---- bulk copy (spreadsheet) ----
function roomLinks(r) {
  const o = location.origin;
  return {
    code: r.code,
    name: r.name || '',
    player: `${o}/r/${r.code}`,
    reader: r.readerToken ? `${o}/r/${r.code}?role=reader&token=${r.readerToken}` : '',
    coreader: r.coReaderToken ? `${o}/r/${r.code}?role=co-reader&token=${r.coReaderToken}` : ''
  };
}
const TSV_COLS = [['code', 'Room'], ['name', 'Name'], ['player', 'Player link'], ['reader', 'Reader link'], ['coreader', 'Co-reader link']];
function tsvTable() {
  const rooms = loadRooms().map(roomLinks);
  const head = $('#tsv-header').checked ? TSV_COLS.map((c) => c[1]).join('\t') + '\n' : '';
  return head + rooms.map((r) => TSV_COLS.map((c) => r[c[0]]).join('\t')).join('\n');
}
const tsvColumn = (field) => loadRooms().map(roomLinks).map((r) => r[field]).join('\n');

async function copyText(text, btn) {
  try { await navigator.clipboard.writeText(text); }
  catch { const ta = $('#tsv-preview'); ta.value = text; ta.select(); document.execCommand('copy'); }
  const o = btn.textContent; btn.textContent = 'Copied!'; setTimeout(() => { btn.textContent = o; }, 1200);
}
$('#copy-table').onclick = (e) => copyText(tsvTable(), e.currentTarget);
$('#copy-players').onclick = (e) => copyText(tsvColumn('player'), e.currentTarget);
$('#copy-readers').onclick = (e) => copyText(tsvColumn('reader'), e.currentTarget);
$('#copy-coreaders').onclick = (e) => copyText(tsvColumn('coreader'), e.currentTarget);
$('#tsv-header').onchange = renderBulk;
function renderBulk() {
  // Reader links are the point of the sheet: director only.
  const has = !!directorToken && loadRooms().length > 0;
  $('#bulk-panel').classList.toggle('hidden', !has);
  if (has) $('#tsv-preview').value = tsvTable();
}

function render() {
  renderBulk();
  const rooms = loadRooms();
  $('#room-count').textContent = rooms.length ? `(${rooms.length})` : '';
  $('#rooms-empty').classList.toggle('hidden', rooms.length > 0);
  const wrap = $('#rooms-list');
  wrap.innerHTML = '';
  const origin = location.origin;
  rooms.forEach((r) => {
    const card = el('div', { className: 'room-item' });
    card.append(el('div', { className: 'room-item-head' },
      el('span', { className: 'room-code' }, r.code),
      el('span', { className: 'room-name' }, r.name || '')));
    card.append(linkRow('Players', `${origin}/r/${r.code}`));
    if (moderatorView && !r.readerToken) {
      const read = el('a', { className: 'btnlink tiny primary', href: `/r/${r.code}` }, 'Read here');
      read.title = 'Moderate this room with your approved account';
      // The room page joins as reader on an approved account when it finds this.
      read.onclick = () => remember('staffRole:' + r.code, 'reader');
      card.append(el('div', { className: 'sound-row' }, read));
    }
    if (r.readerToken) card.append(linkRow('Reader', `${origin}/r/${r.code}?role=reader&token=${r.readerToken}`));
    if (r.coReaderToken) card.append(linkRow('Co-reader', `${origin}/r/${r.code}?role=co-reader&token=${r.coReaderToken}`));
    wrap.append(card);
  });
}

init();

// --- Game data API: the tournament's read-only key ---------------------------
async function loadApiAccess() {
  const box = $('#api-access');
  if (!box || !directorToken) return;
  try {
    const [{ api: access }, t] = await Promise.all([
      api('GET', `/api/tournaments/${code}/api-access?directorToken=${encodeURIComponent(directorToken)}`),
      api('GET', `/api/tournaments/${code}`),
    ]);
    const origin = location.origin;
    renderApiAccess(box, {
      api: access,
      what: 'this tournament',
      links: (key) => [
        { label: 'Every room’s current game', url: `${origin}/api/tournaments/${code}/games?key=${key}` },
      ],
      roomKeys: {
        rooms: t.rooms.map((rc) => ({ code: rc, name: t.roomNames?.[rc] || rc })),
        url: (rc, key) => `${origin}/api/rooms/${rc}/game?key=${key}`,
      },
      act: async (action, questions, room) => (await api('POST', `/api/tournaments/${code}/api-access`, { directorToken, action, questions, room })).api,
    });
  } catch (e) {
    box.replaceChildren(el('p', { className: 'msg bad', textContent: `Could not load: ${e.message}` }));
  }
}
loadApiAccess();
