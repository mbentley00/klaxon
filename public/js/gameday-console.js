// The director console's Gameday tab, for a tournament with team phones on
// (see server/gameday.js): the phones' link, updates for the teams, the
// schedule with start times and room changes, and how to find each room.
import { api, el } from './util.js';

const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
// "1", "01" and "Round 1" are the same round (as in server/gameday.js).
const roundKey = (label) => {
  const s = String(label ?? '').trim().toLowerCase();
  const m = /\bround\s*0*(\d+)\b/.exec(s) || /^0*(\d+)$/.exec(s);
  return m ? m[1] : s;
};
const clock = (t) => { const [h, m] = t.split(':').map(Number); return `${(h + 11) % 12 + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
const ERR = {
  room_in_use: 'Another game is in that room that round. Move it first.',
  no_times: 'Set a start time first.',
  bad_minutes: 'Type how many minutes.',
  empty_message: 'Type an update first.',
  no_game: 'That game isn’t on the schedule any more. Reload the page.',
  forbidden: 'Only the director can do that.'
};

// "Round, room, team, team", one game per line, as typed or pasted from a
// spreadsheet. Rooms go by name or code; teams have to be on the roster when
// there is one. { rows, errors }.
export function readSchedule(text, rooms, teams) {
  const rows = [], errors = [], used = new Map();
  text.split(/\r?\n/).forEach((raw, i) => {
    if (!raw.trim()) return;
    const cells = raw.split(raw.includes('\t') ? '\t' : ',').map((c) => c.trim());
    const bad = (why) => errors.push(`Line ${i + 1}: ${why}`);
    const [typed, roomText, a, b] = cells;
    if (!rows.length && !errors.length && /^round$/i.test(typed)) return;   // a header
    if (cells.filter(Boolean).length !== 4) return bad('needs a round, a room and two teams.');
    const room = rooms.find((r) => r.code === roomText.toUpperCase() || norm(r.name) === norm(roomText))
      || rooms.find((r) => norm(r.name) === `room ${norm(roomText)}`);
    if (!room) return bad(`no room called “${roomText}”.`);
    // One label per round: the first one typed.
    const round = rows.find((r) => roundKey(r.round) === roundKey(typed))?.round ?? typed;
    const pair = [];
    for (const name of [a, b]) {
      const known = teams.find((t) => norm(t) === norm(name));
      if (!known && teams.length) return bad(`no team called “${name}” on the roster.`);
      pair.push(known || name);
    }
    if (norm(pair[0]) === norm(pair[1])) return bad('a team can’t play itself.');
    for (const [what, k] of [[room.name, `r:${room.code}`], [pair[0], `t:${norm(pair[0])}`], [pair[1], `t:${norm(pair[1])}`]]) {
      const key = `${roundKey(round)}|${k}`;
      if (used.has(key)) return bad(`${what} already has a game in round ${round} (line ${used.get(key)}).`);
      used.set(key, i + 1);
    }
    rows.push({ round, room: room.code, teams: pair });
  });
  return { rows, errors };
}

export function mountGameday(root, { code, directorToken }) {
  let data = null;
  let editing = null;   // the schedule as text, while it's being edited
  const message = (id) => el('p', { className: 'msg', role: 'status', id });
  const notes = { post: message('gd-post-msg'), sched: message('gd-sched-msg'), places: message('gd-places-msg') };
  const say = (where, text, ok = true) => { notes[where].textContent = text; notes[where].className = `msg ${ok ? 'good' : 'bad'}`; };
  const panel = (title, ...kids) => el('section', { className: 'panel' }, el('h3', {}, title), ...kids);
  const button = (text, onclick, className = 'tiny') => el('button', { type: 'button', className, onclick }, text);

  async function load() {
    try { data = await api('GET', `/api/tournaments/${code}/gameday/admin?directorToken=${encodeURIComponent(directorToken)}`); }
    catch (e) { if (!data) root.replaceChildren(panel('Gameday', el('p', { className: 'msg bad' }, `Could not load: ${e.message}`))); return false; }
    return true;
  }
  async function send(where, body, done) {
    try {
      data = await api('POST', `/api/tournaments/${code}/gameday/admin`, { directorToken, ...body });
      say(where, done);
      render();
      return true;
    } catch (e) {
      say(where, ERR[e.message] || `Could not save: ${e.message}`, false);
      return false;
    }
  }

  // ---- the link ----
  function linkPanel() {
    const full = location.origin + data.url;
    const input = el('input', { readOnly: true, value: full });
    input.setAttribute('aria-label', 'Team phone link');
    const copy = button('Copy', async () => {
      try { await navigator.clipboard.writeText(full); } catch { input.select(); document.execCommand('copy'); }
      copy.textContent = 'Copied!';
      setTimeout(() => { copy.textContent = 'Copy'; }, 1200);
    }, 'copy-btn ghost tiny');
    const qr = el('div', { className: 'gd-qr' });
    import('./vendor-qrcode.js').then(({ default: qrcode }) => {
      const q = qrcode(0, 'M');
      q.addData(full);
      q.make();
      qr.innerHTML = q.createSvgTag({ cellSize: 4, margin: 16, scalable: true, alt: 'QR code for the team phone link' });
    }).catch(() => { /* the link is there without it */ });
    const open = el('a', { className: 'btnlink tiny', href: full, target: '_blank', rel: 'noopener' }, 'Open');
    const phones = data.teams.filter((t) => t.claimed);
    const without = data.teams.filter((t) => !t.claimed).map((t) => t.name);
    const off = phones.filter((t) => !t.connected).map((t) => t.name);
    return panel('Team phones',
      el('p', { className: 'hint' }, 'One phone per team. They scan this, choose their team and leave the phone on the table. Share it with teams only.'),
      el('div', { className: 'gd-link' }, qr, el('div', {},
        el('span', { className: 'copy-field' }, input, copy, open),
        el('p', {}, data.teams.length ? `${phones.length} of ${data.teams.length} teams have a phone.` : 'No teams yet. Add the roster on the Packets & roster tab.'),
        without.length && phones.length ? el('p', { className: 'hint' }, `None yet: ${without.join(', ')}.`) : '',
        off.length ? el('p', { className: 'hint' }, `Not connected now: ${off.join(', ')}.`) : '')));
  }

  // ---- updates ----
  function postPanel() {
    const input = el('input', { id: 'gd-post', maxLength: 300, placeholder: 'e.g. Lunch is in the commons after round 4' });
    input.setAttribute('aria-label', 'Update for teams');
    const post = async () => { const text = input.value; if (await send('post', { message: text }, 'Posted.')) document.getElementById('gd-post').value = ''; };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') post(); });
    return panel('Updates for teams',
      el('p', { className: 'hint' }, 'Shown on team phones between matches, never during one.'),
      el('div', { className: 'sound-row gd-post' }, input, button('Post', post, 'primary tiny')),
      notes.post,
      el('ul', { className: 'players' }, ...data.messages.map((m) => el('li', {},
        el('span', { className: 'pcol' }, el('span', {}, m.text),
          el('span', { className: 'pjoined' }, new Date(m.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }))),
        button('Remove', () => send('post', { deleteMessage: m.id }, 'Removed.'), 'ghost tiny')))));
  }

  // ---- the schedule ----
  function scheduleText() {
    const name = (c) => data.rooms.find((r) => r.code === c)?.name || c;
    const cells = data.schedule.map((g) => [g.round, name(g.room), ...g.teams]);
    const sep = cells.some((c) => c.some((x) => x.includes(','))) ? '\t' : ', ';
    return cells.map((c) => c.join(sep)).join('\n');
  }
  function editor() {
    const box = el('textarea', { id: 'gd-sched-text', className: 'field', rows: 10, value: editing, spellcheck: false, placeholder: '1, Room 1, Team A, Team B' });
    box.setAttribute('aria-label', 'Schedule, one game per line');
    box.oninput = () => { editing = box.value; };
    const save = async () => {
      const { rows, errors } = readSchedule(editing, data.rooms, data.teams.map((t) => t.name));
      if (errors.length) { say('sched', errors.slice(0, 5).join(' ') + (errors.length > 5 ? ` And ${errors.length - 5} more.` : ''), false); return; }
      try { await api('PUT', `/api/tournaments/${code}/schedule`, { directorToken, schedule: rows }); }
      catch (e) { say('sched', ERR[e.message] || `Could not save: ${e.message}`, false); return; }
      editing = null;
      await load();
      say('sched', 'Schedule saved.');
      render();
    };
    return [
      el('p', { className: 'hint' }, 'One game per line: round, room, team, team. You can paste rows from a spreadsheet.'),
      box,
      el('div', { className: 'row' }, button('Save schedule', save, 'primary tiny'),
        data.schedule.length ? button('Cancel', () => { editing = null; say('sched', ''); render(); }, 'ghost tiny') : '')
    ];
  }
  function rounds() {
    const labels = [...new Set(data.schedule.map((g) => g.round))];
    const timeInputs = [];
    const saveTimes = () => send('sched', { times: Object.fromEntries(timeInputs.map((i) => [i.dataset.round, i.value])) }, 'Start times saved.');
    const blocks = labels.map((round) => {
      const t = Object.entries(data.times).find(([r]) => roundKey(r) === roundKey(round))?.[1];
      const time = el('input', { type: 'time', value: t?.at || '', onchange: saveTimes });
      time.dataset.round = round;
      time.setAttribute('aria-label', `Start time, round ${round}`);
      timeInputs.push(time);
      return el('div', { className: 'gd-round' },
        el('div', { className: 'gd-round-head' }, el('strong', {}, /^\d+$/.test(round) ? `Round ${round}` : round), time,
          t?.was ? el('span', { className: 'hint' }, `was ${clock(t.was)}`) : ''),
        ...data.schedule.filter((g) => g.round === round).map((g) => {
          const pick = el('select', {}, ...data.rooms.map((r) => el('option', { value: r.code, selected: r.code === g.room }, r.name)));
          if (!data.rooms.some((r) => r.code === g.room)) pick.prepend(el('option', { value: '', selected: true }, 'No room'));
          pick.setAttribute('aria-label', `Room for ${g.teams.join(' vs ')}`);
          pick.onchange = async () => {
            const to = data.rooms.find((r) => r.code === pick.value)?.name;
            if (!await send('sched', { move: { round, teams: g.teams, room: pick.value } }, `Moved to ${to}. Both teams’ phones say so.`)) pick.value = g.room;
          };
          return el('div', { className: 'gd-game' }, el('span', {}, g.teams.join(' vs ')), pick);
        }));
    });
    const from = el('select', { id: 'gd-push-from' }, ...labels.map((r) => el('option', { value: r }, /^\d+$/.test(r) ? `round ${r}` : r)));
    from.setAttribute('aria-label', 'From which round');
    const by = el('input', { type: 'number', value: 10, min: -600, max: 600, style: 'width:5em' });
    by.setAttribute('aria-label', 'Minutes');
    return [
      el('p', { className: 'hint' }, 'Changing a game’s room here tells both teams.'),
      ...blocks,
      el('div', { className: 'sound-row gd-push' }, el('span', {}, 'Push back'), from, el('span', {}, 'and later by'), by, el('span', {}, 'minutes'),
        button('Push back', () => send('sched', { push: { round: from.value, minutes: by.value } }, 'Start times changed.'))),
      data.swiss ? '' : el('p', {}, button('Edit schedule', () => { editing = scheduleText(); say('sched', ''); render(); }, 'ghost tiny'))
    ];
  }
  function schedulePanel() {
    if (data.swiss && !data.schedule.length) return panel('Schedule', el('p', { className: 'hint' }, 'Rounds appear here once you publish them on the Schedule tab.'));
    if (!data.swiss && editing == null && !data.schedule.length) editing = '';
    return panel('Schedule', ...(editing != null ? editor() : rounds()), notes.sched);
  }

  // ---- finding the rooms ----
  function placesPanel() {
    const inputs = data.rooms.map((r) => {
      const i = el('input', { value: r.place, maxLength: 80, placeholder: 'e.g. Second floor, by the stairs' });
      i.dataset.room = r.code;
      i.setAttribute('aria-label', `How to find ${r.name}`);
      return i;
    });
    return panel('Finding the rooms',
      data.rooms.length ? el('p', { className: 'hint' }, 'Shown under the room’s name on team phones. Rename rooms in Edit settings.') : el('p', { className: 'hint' }, 'Add rooms on the Rooms tab first.'),
      ...data.rooms.map((r, k) => el('div', { className: 'gd-game' }, el('span', {}, r.name), inputs[k])),
      data.rooms.length ? button('Save', () => send('places', { places: Object.fromEntries(inputs.map((i) => [i.dataset.room, i.value])) }, 'Saved.'), 'primary tiny') : '',
      notes.places);
  }

  function render() { root.replaceChildren(linkPanel(), postPanel(), schedulePanel(), placesPanel()); }

  load().then((ok) => { if (ok) render(); });
  // Who has a phone changes as teams arrive. Not while something is being typed.
  setInterval(async () => {
    if (document.visibilityState !== 'visible' || root.offsetParent === null || editing != null) return;
    if (root.contains(document.activeElement) && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) return;
    const before = JSON.stringify(data), typed = [...root.querySelectorAll('input')].some((i) => i.value !== i.defaultValue && !i.readOnly && i.type !== 'number');
    if (typed) return;
    if (await load() && JSON.stringify(data) !== before) render();
  }, 15000);
  return { reload: async () => { if (await load()) render(); } };
}
