// The director console's Day tab, for a festivus tournament (see
// server/festivus.js): which slot is on now, the slots (which packets run side
// by side in each, in which rooms, read by whom), moderator links to hand out,
// and importing all of it from the organisers' spreadsheet.
//
// A slot is its start time. Times are moments: the director picks them in
// their own zone, and every page shows them in the viewer's.
import { api, el } from './util.js';
import { readXlsx, parseSchedule, zonedTime } from './schedule-import.js';

const KINDS = [['text', 'Text'], ['audio', 'Audio'], ['visual', 'Visual']];
// What MODAQ can score a text packet with (a get is 10 there).
const TEXT_SCHEMES = ['15/10/-5', '20/15/10/-5', '20/10/0', '10/-5'];
const kids = (...xs) => xs.filter((x) => x != null && x !== false && x !== '');
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || 'your time zone';
const pad = (n) => String(n).padStart(2, '0');
// <input type=datetime-local> speaks the browser's own zone.
const toInput = (ms) => { if (!ms) return ''; const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const fromInput = (v) => { if (!v) return null; const ms = new Date(v).getTime(); return Number.isFinite(ms) ? ms : null; };
const timeText = (ms) => (ms ? new Date(ms).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }) : '');
const slotLabel = (s) => (s.startsAt ? timeText(s.startsAt) : 'No time set');
const byTime = (a, b) => (a.startsAt ?? Infinity) - (b.startsAt ?? Infinity);
// Zones a spreadsheet's times are likely in, for the import.
const ZONE_CHOICES = [...new Set([ZONE, 'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'Europe/London', 'UTC'])];

async function copy(text, button) {
  try { await navigator.clipboard.writeText(text); } catch {
    const ta = el('textarea', { value: text }); document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
  }
  if (button) { const was = button.textContent; button.textContent = 'Copied!'; setTimeout(() => { button.textContent = was; }, 1200); }
}

export function mountFestivus(root, { code, directorToken }) {
  let loaded = null;     // GET /festivus/admin
  let day = null;        // the day being edited
  let dirty = false;
  let preview = null;    // a spreadsheet being imported

  const panel = (title, ...rest) => el('section', { className: 'panel' }, el('h3', {}, title), ...kids(...rest));
  const button = (text, onclick, className = 'tiny') => el('button', { type: 'button', className, onclick }, text);
  const msg = el('p', { className: 'msg', role: 'status' });
  const say = (text, ok = true) => { msg.textContent = text; msg.className = `msg ${ok ? 'good' : 'bad'}`; };
  const changed = () => { dirty = true; say(''); render(); };

  async function load() {
    try {
      loaded = await api('GET', `/api/tournaments/${code}/festivus/admin?directorToken=${encodeURIComponent(directorToken)}`);
    } catch (e) {
      root.replaceChildren(panel('Day', el('p', { className: 'msg bad' }, `Could not load: ${e.message}`)));
      return;
    }
    if (!dirty) day = structuredClone(loaded.day);
    for (const s of day.slots) s.mods ||= {};
    day.scoring ||= {};
    render();
  }

  // A file is stored under a safe copy of its name ("Jet Lag: The Game" is
  // "Jet Lag_ The Game"): the same as server/festivus.js fileKey.
  const fileKey = (r) => String(r ?? '').trim().replace(/[^A-Za-z0-9 _.-]/g, '_').replace(/\.+/g, '.').replace(/^[._]+|[._]+$/g, '').slice(0, 60) || 'round';
  const uploaded = (round) => loaded.rounds.some((r) => fileKey(r) === fileKey(round));
  // Every packet the day knows: uploaded files, audio/visual ones, and text
  // packets named in a slot whose file hasn't come yet (by the day's name).
  const packetNames = () => {
    const named = [...Object.keys(day.media), ...day.slots.flatMap((s) => s.packets.map((p) => p.round))];
    return [...new Set([...named, ...loaded.rounds.filter((r) => !named.some((n) => fileKey(n) === fileKey(r)))])];
  };
  const kindOf = (round) => day.media[round]?.kind || 'text';
  const roomName = (c) => loaded.rooms.find((r) => r.code === c)?.name || c;
  const modLink = (c) => {
    const r = loaded.rooms.find((x) => x.code === c);
    return r ? `${location.origin}/r/${r.code}?role=reader&token=${r.readerToken}` : '';
  };
  const coLink = (r) => `${location.origin}/r/${r.code}?role=co-reader&token=${r.coReaderToken}`;
  const used = (round) => day.slots.some((s) => s.packets.some((p) => p.round === round));

  async function save() {
    // The server can't know the director's zone: each slot's name is its time as written here.
    for (const s of day.slots) s.name = slotLabel(s);
    day.slots.sort(byTime);
    try {
      const r = await api('PUT', `/api/tournaments/${code}/festivus`, { directorToken, day });
      day = structuredClone(r.day);
      loaded.day = r.day;
      dirty = false;
      render();
      say('Saved. Rooms and the day page have it now.');
    } catch (e) {
      render();
      say(`Could not save: ${e.message}`, false);
    }
  }
  function discard() { day = structuredClone(loaded.day); dirty = false; say(''); render(); }

  async function setCurrent(slot) {
    if (dirty) return say('Save or discard your changes first.', false);
    try {
      await api('POST', `/api/tournaments/${code}/festivus/current`, { directorToken, slot });
      day.current = slot;
      loaded.day.current = slot;
      const s = day.slots.find((x) => x.id === slot);
      say(s ? `${slotLabel(s)} is on now.` : 'Nothing is on now.');
    } catch (e) { say(`Could not change it: ${e.message}`, false); }
    render();
  }

  async function newLinks(r, btn) {
    if (!confirm(`New moderator links for ${r.name || r.code}? The old link stops working: whoever has it goes back to the room as a player.`)) return;
    btn.disabled = true;
    try {
      const t = await api('POST', `/api/tournaments/${code}/rooms/${r.code}/new-links`, { directorToken });
      Object.assign(r, { readerToken: t.readerToken, coReaderToken: t.coReaderToken });
      render();
      say(`New links for ${r.name || r.code}. The old ones no longer work.`);
    } catch (e) { say(`Could not make new links: ${e.message}`, false); btn.disabled = false; }
  }

  // The message to paste for one slot's moderators: who reads what, where.
  function slotMessage(s) {
    const lines = [`${loaded.name || 'Festivus'} — ${slotLabel(s)}`];
    for (const p of s.packets) {
      for (const c of p.rooms) {
        const who = s.mods?.[c];
        const what = kindOf(p.round) === 'text' ? p.round : `${p.round} (${kindOf(p.round)}: score on the grid)`;
        lines.push(`${roomName(c)} · ${what}${who ? ` — ${who}` : ''}: ${modLink(c)}`);
      }
    }
    return lines.join('\n');
  }

  // --- unsaved changes ---
  function saveBar() {
    if (!dirty) return null;
    return el('div', { className: 'fv-savebar' },
      el('strong', {}, 'Unsaved changes'),
      button('Save', save, 'primary tiny'), button('Discard', discard, 'ghost tiny'));
  }

  // --- now playing ---
  // What's on and the next two (the whole day is in the schedule below).
  function nearNow() {
    const all = [...day.slots].sort(byTime);
    let at = all.findIndex((s) => s.id === day.current);
    if (at < 0) at = all.findIndex((s) => s.startsAt && s.startsAt >= Date.now() - 30 * 60000);
    if (at < 0) at = 0;
    return all.slice(at, at + 3);
  }
  function nowPanel() {
    const list = el('ul', { className: 'players fv-now' });
    for (const s of nearNow()) {
      const on = day.current === s.id;
      const what = s.packets.map((p) => `${p.round}${kindOf(p.round) !== 'text' ? ` (${kindOf(p.round)})` : ''}`
        + (p.rooms.length ? ` in ${p.rooms.map((c) => roomName(c) + (s.mods?.[c] ? ` (${s.mods[c]})` : '')).join(', ')}` : ' — no room')).join(' · ') || 'No packets';
      list.append(el('li', { className: on ? 'fv-on' : '' },
        el('span', { className: 'pcol' },
          el('span', { className: 'pname' }, `${slotLabel(s)}${on ? ' — on now' : ''}`),
          el('span', { className: 'pjoined' }, what)),
        on ? button('Stop', () => setCurrent(null), 'tiny ghost') : button('Start', () => setCurrent(s.id))));
    }
    if (!day.slots.length) list.append(el('li', {}, el('span', { className: 'pjoined' }, 'No slots yet. Import your spreadsheet or add them below.')));
    const link = `${location.origin}/t/${code}/day`;
    return panel('Now playing',
      list,
      el('p', { className: 'hint' }, 'Day page for players: ',
        el('a', { href: link, target: '_blank', rel: 'noopener' }, link), ' ',
        button('Copy', (e) => copy(link, e.target), 'tiny ghost')));
  }

  // --- moderator links ---
  function linksPanel() {
    const list = el('ul', { className: 'players fv-links' });
    for (const r of loaded.rooms) {
      const busy = day.slots.find((s) => s.id === day.current)?.mods?.[r.code];
      list.append(el('li', {},
        el('span', { className: 'pcol' },
          el('span', { className: 'pname' }, r.name || r.code),
          el('span', { className: 'pjoined' }, busy ? `Reading now: ${busy}` : r.code)),
        el('span', { className: 'fv-link-actions' },
          button('Copy moderator link', (e) => copy(modLink(r.code), e.target)),
          button('Second moderator', (e) => copy(coLink(r), e.target), 'tiny ghost'),
          button('New link', (e) => newLinks(r, e.target), 'tiny ghost'))));
    }
    if (!loaded.rooms.length) list.append(el('li', {}, el('span', { className: 'pjoined' }, 'Add rooms on the Rooms tab.')));
    return panel('Moderator links',
      el('p', { className: 'hint' }, 'One link per room, good all day. New link cuts off the old one.'),
      list);
  }

  // --- a packet's points and kind ---
  function pointsControl(round) {
    const media = kindOf(round) !== 'text';
    const cur = day.scoring[round] || '';
    const set = (v) => { if (v) day.scoring[round] = v; else delete day.scoring[round]; changed(); };
    if (!media) {
      return el('label', { className: 'hint fv-points' }, 'Points ',
        el('select', { onchange: (e) => set(e.target.value) },
          el('option', { value: '', selected: !cur }, `${loaded.scheme} (default)`),
          ...TEXT_SCHEMES.filter((sc) => sc !== loaded.scheme).map((sc) => el('option', { value: sc, selected: cur === sc }, sc))));
    }
    return el('label', { className: 'hint fv-points' }, 'Points ',
      el('input', { value: cur, placeholder: loaded.scheme, maxLength: 30, className: 'fv-pts', title: `Like 10, or 20/10/-5. Empty: ${loaded.scheme}.`,
        onchange: (e) => set(e.target.value.trim()) }));
  }
  function kindControl(round) {
    // An uploaded file is a text packet: an audio or visual one has no file.
    const file = uploaded(round);
    return el('select', { ariaLabel: 'Kind', title: file ? 'Uploaded: read in MODAQ' : 'Text: read in MODAQ. Audio and visual: scored on the grid.',
      disabled: file, onchange: (e) => {
        if (e.target.value === 'text') delete day.media[round]; else day.media[round] = { kind: e.target.value };
        delete day.scoring[round];   // text and grid points aren't the same kind of thing
        changed();
      } }, ...KINDS.map(([v, label]) => el('option', { value: v, selected: kindOf(round) === v }, label)));
  }
  // A packet renamed in a slot: its kind and points go with it if nothing else uses the old name.
  function rename(p, to) {
    const from = p.round;
    to = to.replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!to || to === from) return render();
    p.round = to;
    if (!used(from)) {
      if (day.media[from] && !uploaded(to)) day.media[to] ||= day.media[from];
      if (day.scoring[from]) day.scoring[to] ||= day.scoring[from];
      delete day.media[from];
      delete day.scoring[from];
    }
    changed();
  }

  // --- slots ---
  // Push this slot and every later one back (or forward) by some minutes.
  function pushBack(s, minutes) {
    const ms = minutes * 60000;
    for (const x of day.slots) if (x.startsAt && s.startsAt && x.startsAt >= s.startsAt) x.startsAt += ms;
    changed();
  }

  function slotCard(s) {
    const at = el('input', { type: 'datetime-local', value: toInput(s.startsAt), className: 'fv-slot-time', ariaLabel: 'Start time',
      title: `Start time, in ${ZONE}`, onchange: (e) => { s.startsAt = fromInput(e.target.value); day.slots.sort(byTime); changed(); } });
    const mins = el('input', { type: 'number', value: 15, step: 5, className: 'fv-qs', title: 'Minutes (negative to bring forward)' });
    const packets = el('div', { className: 'fv-packets' });
    const list = `fv-packets-${code}`;
    for (const p of s.packets) {
      const name = el('input', { value: p.round, maxLength: 60, className: 'fv-packet-pick', ariaLabel: 'Packet',
        onchange: (e) => rename(p, e.target.value) });
      name.setAttribute('list', list);   // read-only as a property
      const status = kindOf(p.round) === 'text' && !uploaded(p.round)
        ? el('span', { className: 'hint fv-nofile', title: 'Upload it on the Packets tab under this name, or the moderator adds it in MODAQ.' }, 'No file yet') : null;
      // Move a packet to another slot (it keeps its rooms where they're free).
      const others = day.slots.filter((x) => x !== s);
      const moveTo = others.length ? el('select', { title: 'Move to another slot', onchange: (e) => {
        const to = day.slots.find((x) => x.id === e.target.value);
        if (!to) return;
        s.packets = s.packets.filter((q) => q !== p);
        const taken = new Set(to.packets.flatMap((q) => q.rooms));
        const existing = to.packets.find((q) => q.round === p.round);
        if (existing) existing.rooms = [...new Set([...existing.rooms, ...p.rooms.filter((c) => !taken.has(c))])];
        else to.packets.push({ round: p.round, rooms: p.rooms.filter((c) => !taken.has(c)) });
        changed();
      } }, el('option', { value: '' }, 'Move to…'), ...others.map((x) => el('option', { value: x.id }, slotLabel(x)))) : null;
      const rooms = el('span', { className: 'fv-rooms' }, ...loaded.rooms.map((r) => {
        const box = el('input', { type: 'checkbox', checked: p.rooms.includes(r.code), onchange: (e) => {
          // A room reads one packet at a time: ticking it here takes it off the slot's other packets.
          if (e.target.checked) for (const q of s.packets) q.rooms = q.rooms.filter((c) => c !== r.code);
          p.rooms = e.target.checked ? [...p.rooms, r.code] : p.rooms.filter((c) => c !== r.code);
          changed();
        } });
        return el('label', { className: 'fv-room' }, box, ` ${r.name || r.code}`);
      }));
      // Who moderates each of this packet's rooms in this slot.
      const mods = el('div', { className: 'fv-mods' }, ...p.rooms.map((c) => el('label', { className: 'fv-mod' },
        el('span', { className: 'hint' }, `${roomName(c)}:`),
        el('input', { value: s.mods?.[c] || '', placeholder: 'Moderator', maxLength: 60, onchange: (e) => {
          s.mods ||= {};
          if (e.target.value.trim()) s.mods[c] = e.target.value.trim(); else delete s.mods[c];
          changed();
        } }),
        button('Link', (e) => copy(modLink(c), e.target), 'tiny ghost'))));
      packets.append(el('div', { className: 'fv-packet' },
        el('div', { className: 'fv-row' }, ...kids(name, kindControl(p.round), status, pointsControl(p.round), rooms, moveTo,
          button('Remove', () => { s.packets = s.packets.filter((q) => q !== p); changed(); }, 'tiny ghost'))),
        ...kids(p.rooms.length ? mods : null)));
    }
    return el('div', { className: `fv-slot${day.current === s.id ? ' fv-on' : ''}` },
      el('div', { className: 'fv-row' }, at, ...kids(day.current === s.id ? el('strong', {}, 'On now') : null,
        day.current === s.id ? button('Stop', () => setCurrent(null), 'tiny ghost')
          : loaded.day.slots.some((x) => x.id === s.id) ? button('Start', () => setCurrent(s.id)) : null),
        button('Remove slot', () => { day.slots = day.slots.filter((x) => x !== s); if (day.current === s.id) day.current = null; changed(); }, 'tiny ghost')),
      packets,
      el('div', { className: 'fv-row' }, ...kids(
        button('+ Packet', () => {
          // The next room nobody in this slot has yet, and a packet not in it yet.
          const free = loaded.rooms.find((r) => !s.packets.some((p) => p.rooms.includes(r.code)));
          const unused = packetNames().filter((r) => !s.packets.some((p) => p.round === r) && !used(r));
          let round = unused[0];
          for (let n = 1; !round; n++) if (!packetNames().includes(`New packet ${n}`)) round = `New packet ${n}`;
          s.packets.push({ round, rooms: free ? [free.code] : [] });
          changed();
        }),
        s.packets.some((p) => p.rooms.length)
          ? button('Copy moderator links', (e) => copy(slotMessage(s), e.target), 'tiny ghost') : null,
        s.startsAt ? el('span', { className: 'fv-push' }, button('Push back', () => pushBack(s, Number(mins.value) || 0), 'tiny ghost'), mins,
          el('span', { className: 'hint' }, 'min, this slot and later')) : null)));
  }

  function slotsPanel() {
    const list = el('div', { className: 'fv-slots' }, ...[...day.slots].sort(byTime).map(slotCard));
    const addSlot = () => {
      const last = [...day.slots].sort(byTime).at(-1);
      day.slots.push({ id: `s${Date.now().toString(36)}`, name: '',
        startsAt: last?.startsAt ? last.startsAt + 30 * 60000 : null, packets: [], mods: {} });
      changed();
    };
    const noRooms = !loaded.rooms.length && el('p', { className: 'msg bad' }, 'No rooms yet. Add them on the Rooms tab.');
    const names = el('datalist', { id: `fv-packets-${code}` }, ...packetNames().map((r) => el('option', { value: r })));
    return panel('Schedule',
      el('p', { className: 'hint' }, `Times are in ${ZONE}; players see theirs. Type a packet’s name, or pick an uploaded one. Tick two rooms to run a packet twice. A room finishes its packet before it moves on.`),
      importRow(), ...kids(preview ? previewBox() : null),
      noRooms, names, list,
      el('div', { className: 'row' }, button('+ Slot', addSlot), button('Save', save, 'primary')),
      msg);
  }

  // --- importing the spreadsheet ---
  function importRow() {
    const file = el('input', { type: 'file', accept: '.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', className: 'fv-import-file',
      onchange: async (e) => {
        const f = e.target.files?.[0];
        if (!f) return;
        try {
          const parsed = parseSchedule(await readXlsx(await f.arrayBuffer()));
          preview = { file: f.name, parsed, date: loaded.date || new Date().toISOString().slice(0, 10), zone: parsed.zone || ZONE };
          say('');
        } catch (err) {
          preview = null;
          say(err.message === 'no_grid'
            ? 'No schedule found. The sheet needs a row of room headings (Room 1, Room 2…) with start times down the side.'
            : err.message === 'no_slots' ? 'The sheet has room headings but no times with packets under them.'
              : 'That isn’t an .xlsx file. In Google Sheets: File › Download › Microsoft Excel.', false);
        }
        render();
      } });
    return el('div', { className: 'fv-row fv-import' }, el('label', { className: 'btnlink tiny ghost' }, 'Import a spreadsheet (.xlsx)', file));
  }

  function previewBox() {
    const { parsed } = preview;
    const roomFor = (name) => loaded.rooms.find((r) => (r.name || '').trim().toLowerCase() === name.trim().toLowerCase());
    const missing = parsed.rooms.filter((n) => !roomFor(n));
    const count = new Set(parsed.slots.flatMap((s) => s.packets.map((p) => p.round))).size;
    const av = Object.entries(parsed.media);
    const date = el('input', { type: 'date', value: preview.date, onchange: (e) => { preview.date = e.target.value; } });
    const zone = el('select', { onchange: (e) => { preview.zone = e.target.value; } },
      ...[...new Set([preview.zone, ...ZONE_CHOICES])].map((z) => el('option', { value: z, selected: z === preview.zone }, z)));
    const clock = (m) => new Date(2000, 0, 1, Math.floor(m / 60), m % 60).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    return el('div', { className: 'fv-preview' },
      el('p', {}, el('strong', {}, preview.file), ` — ${parsed.slots.length} slots, ${count} packets, ${parsed.rooms.length} rooms.`),
      el('div', { className: 'fv-row' }, el('label', { className: 'hint' }, 'Date ', date), el('label', { className: 'hint' }, 'Times in ', zone)),
      av.length ? el('p', { className: 'hint' }, `Audio/visual: ${av.map(([r, k]) => `${r} (${k})`).join(', ')}. Everything else is text; change any packet’s kind after importing.`)
        : el('p', { className: 'hint' }, 'Every packet comes in as text; mark audio and visual ones after importing.'),
      missing.length ? el('p', { className: 'hint' }, `New rooms: ${missing.join(', ')}.`) : null,
      el('ol', { className: 'fv-preview-list' }, ...parsed.slots.map((s) => el('li', {},
        el('strong', {}, clock(s.minutes)), ' ', s.packets.map((p) => `${p.round}${p.kind !== 'text' ? ` (${p.kind})` : ''} · ${p.rooms.map((i) => parsed.rooms[i]).join(', ')}`).join(' | ')))),
      el('div', { className: 'row' },
        button(day.slots.length ? 'Replace the schedule with this' : 'Use this schedule', (e) => applyImport(e.target), 'primary tiny'),
        button('Cancel', () => { preview = null; render(); }, 'ghost tiny')));
  }

  async function applyImport(btn) {
    const { parsed } = preview;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(preview.date)) return say('Pick the date of the day.', false);
    if (day.slots.length && !confirm('Replace every slot on the Day tab with the spreadsheet’s? Nothing is saved until you press Save.')) return;
    btn.disabled = true;
    try {
      // A room for each of the sheet's room columns: the one with that name, or a new one.
      const codes = [];
      for (const name of parsed.rooms) {
        let r = loaded.rooms.find((x) => (x.name || '').trim().toLowerCase() === name.trim().toLowerCase());
        if (!r) {
          const made = await api('POST', '/api/rooms', { tournamentCode: code, name, directorToken });
          r = { code: made.code, name: made.name, readerToken: made.readerToken, coReaderToken: made.coReaderToken };
          loaded.rooms.push(r);
        }
        codes.push(r.code);
      }
      const media = {};
      for (const [round, kind] of Object.entries(parsed.media)) if (!uploaded(round)) media[round] = { kind };
      day.slots = parsed.slots.map((s, i) => ({
        id: `s${Date.now().toString(36)}${i}`,
        name: '',
        startsAt: zonedTime(preview.date, s.minutes, preview.zone),
        packets: s.packets.map((p) => ({ round: p.round, rooms: p.rooms.map((ri) => codes[ri]) })),
        mods: Object.fromEntries(Object.entries(s.mods).map(([ri, who]) => [codes[ri], who])),
      }));
      day.media = media;
      for (const r of Object.keys(day.scoring)) if (!used(r)) delete day.scoring[r];
      day.current = null;
      preview = null;
      dirty = true;
      render();
      say(`Imported. Check the kinds and points, then Save.`);
    } catch (e) {
      btn.disabled = false;
      say(`Could not import: ${e.message}`, false);
    }
  }

  function render() {
    if (!loaded || !day) return;
    root.replaceChildren(...kids(saveBar(), nowPanel(), slotsPanel(), linksPanel()));
  }

  load();
  return { reload: load };
}
