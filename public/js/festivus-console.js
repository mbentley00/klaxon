// The director console's Day tab, for a festivus tournament (see
// server/festivus.js): which slot is on now, the slots (which packets run side
// by side in each, in which rooms, read by whom), moderator links to hand out,
// and the audio and visual packets (no file, just a name and a question count).
//
// Everything here can change while the day runs. Times are moments: the
// director picks them in their own time zone, and every page shows them in
// the viewer's.
import { api, el } from './util.js';

const KIND_LABEL = { text: 'Read in MODAQ', audio: 'Audio', visual: 'Visual' };
// What MODAQ can score a text packet with (a get is 10 there).
const TEXT_SCHEMES = ['15/10/-5', '20/15/10/-5', '20/10/0', '10/-5'];
const kids = (...xs) => xs.filter((x) => x != null && x !== false && x !== '');
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || 'your time zone';
const pad = (n) => String(n).padStart(2, '0');
// <input type=datetime-local> speaks the browser's own zone.
const toInput = (ms) => { if (!ms) return ''; const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const fromInput = (v) => { if (!v) return null; const ms = new Date(v).getTime(); return Number.isFinite(ms) ? ms : null; };
const timeText = (ms) => (ms ? new Date(ms).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }) : '');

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

  const packetNames = () => [...loaded.rounds, ...Object.keys(day.media)];
  const kindOf = (round) => day.media[round]?.kind || 'text';
  const roomName = (c) => loaded.rooms.find((r) => r.code === c)?.name || c;
  const modLink = (c) => {
    const r = loaded.rooms.find((x) => x.code === c);
    return r ? `${location.origin}/r/${r.code}?role=reader&token=${r.readerToken}` : '';
  };
  const coLink = (r) => `${location.origin}/r/${r.code}?role=co-reader&token=${r.coReaderToken}`;

  async function save() {
    try {
      const r = await api('PUT', `/api/tournaments/${code}/festivus`, { directorToken, day });
      day = structuredClone(r.day);
      loaded.day = r.day;
      dirty = false;
      render();
      say('Saved. Rooms, moderators and the day page have the new schedule.');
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
      say(slot ? `${day.slots.find((s) => s.id === slot)?.name} is on now.` : 'Nothing is on now.');
    } catch (e) { say(`Could not change it: ${e.message}`, false); }
    render();
  }

  async function newLinks(r, btn) {
    if (!confirm(`New moderator links for ${r.name || r.code}? Anyone using the old link stops being a moderator there and is sent back to the room as a player.`)) return;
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
    const lines = [`${loaded.name || 'Festivus'} — ${s.name}${s.startsAt ? ` (${timeText(s.startsAt)})` : ''}`];
    for (const p of s.packets) {
      for (const c of p.rooms) {
        const who = s.mods?.[c];
        const what = kindOf(p.round) === 'text' ? p.round : `${p.round} (${kindOf(p.round)} — mark points on the grid)`;
        lines.push(`${roomName(c)} · ${what}${who ? ` — ${who}` : ''}: ${modLink(c)}`);
      }
    }
    return lines.join('\n');
  }

  // --- unsaved changes ---
  function saveBar() {
    if (!dirty) return null;
    return el('div', { className: 'fv-savebar' },
      el('strong', {}, 'Unsaved changes to the day'),
      button('Save', save, 'primary tiny'), button('Discard', discard, 'ghost tiny'));
  }

  // --- now playing ---
  function nowPanel() {
    const list = el('ul', { className: 'players fv-now' });
    for (const s of day.slots) {
      const on = day.current === s.id;
      const what = s.packets.map((p) => `${p.round}${kindOf(p.round) !== 'text' ? ` (${kindOf(p.round)})` : ''}`
        + (p.rooms.length ? ` in ${p.rooms.map((c) => roomName(c) + (s.mods?.[c] ? ` (${s.mods[c]})` : '')).join(', ')}` : ' — no room')).join(' · ') || 'No packets';
      list.append(el('li', { className: on ? 'fv-on' : '' },
        el('span', { className: 'pcol' },
          el('span', { className: 'pname' }, `${s.startsAt ? timeText(s.startsAt) + ' · ' : ''}${s.name}${on ? ' — on now' : ''}`),
          el('span', { className: 'pjoined' }, what)),
        on ? button('Stop', () => setCurrent(null), 'tiny ghost') : button('Start this slot', () => setCurrent(s.id))));
    }
    if (!day.slots.length) list.append(el('li', {}, el('span', { className: 'pjoined' }, 'Add slots below, then save.')));
    const link = `${location.origin}/t/${code}/day`;
    return panel('Now playing',
      el('p', { className: 'hint' }, 'The slot that’s on is what players see first on the day page, and where an audio or visual room’s moderator lands.'),
      list,
      el('p', { className: 'hint' }, 'Day page for players (schedule in their own time zone, rooms, standings, stats): ',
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
      el('p', { className: 'hint' }, 'A room’s moderator link works all day, for whoever has it. When a room changes hands, send the next moderator the link — or press New link so the last one can’t keep reading there. Moderators who also play use the day page’s Join links, which always join as a player. Each slot below can copy a message with its moderators and their links.'),
      list);
  }

  // --- audio / visual packets ---
  // Each packet's points. Left on "Tournament", a packet scores the way the
  // tournament does; moderators can still change their own room's.
  function pointsControl(round, media) {
    const cur = day.scoring[round] || '';
    const set = (v) => { if (v) day.scoring[round] = v; else delete day.scoring[round]; changed(); };
    if (!media) {
      return el('label', { className: 'hint fv-points' }, 'Points ',
        el('select', { onchange: (e) => set(e.target.value) },
          el('option', { value: '', selected: !cur }, `Tournament (${loaded.scheme})`),
          ...TEXT_SCHEMES.map((sc) => el('option', { value: sc, selected: cur === sc }, sc))));
    }
    return el('label', { className: 'hint fv-points' }, 'Points ',
      el('input', { value: cur, placeholder: loaded.scheme, maxLength: 30, className: 'fv-pts', title: 'Like 10, or 20/10/-5. Empty: the tournament’s.',
        onchange: (e) => set(e.target.value.trim()) }));
  }

  function pointsPanel() {
    const rows = el('div', { className: 'fv-media' }, ...loaded.rounds.map((r) => el('div', { className: 'fv-row' },
      el('strong', {}, r), el('span', { className: 'hint' }, 'Read in MODAQ'), pointsControl(r, false))));
    return panel('Points per packet',
      el('p', { className: 'hint' }, 'Packets can score differently. Text packets use a scheme MODAQ reads; audio and visual packets (below) can use any values. Moderators can change the points for their own room too.'),
      loaded.rounds.length ? rows : el('p', { className: 'hint' }, 'Upload text packets on the Packets tab.'));
  }

  function mediaPanel() {
    const rows = el('div', { className: 'fv-media' });
    for (const [name, m] of Object.entries(day.media)) {
      const kind = el('select', { onchange: (e) => { m.kind = e.target.value; changed(); } },
        el('option', { value: 'audio', selected: m.kind === 'audio' }, 'Audio'),
        el('option', { value: 'visual', selected: m.kind === 'visual' }, 'Visual'));
      const qs = el('input', { type: 'number', min: 1, max: 100, value: m.questions, className: 'fv-qs',
        onchange: (e) => { m.questions = Number(e.target.value) || 1; changed(); } });
      rows.append(el('div', { className: 'fv-row' },
        el('strong', {}, name), kind, el('label', { className: 'hint' }, qs, ' questions'), pointsControl(name, true),
        button('Remove', () => {
          delete day.media[name];
          delete day.scoring[name];
          for (const s of day.slots) s.packets = s.packets.filter((p) => p.round !== name);
          changed();
        }, 'tiny ghost')));
    }
    const nameIn = el('input', { placeholder: 'e.g. Audio: Film scores', maxLength: 60 });
    const kindIn = el('select', {}, el('option', { value: 'audio' }, 'Audio'), el('option', { value: 'visual' }, 'Visual'));
    const qsIn = el('input', { type: 'number', min: 1, max: 100, value: 20, className: 'fv-qs' });
    const add = () => {
      const name = nameIn.value.replace(/\s+/g, ' ').trim();
      if (!name) return nameIn.focus();
      if (packetNames().includes(name)) return say(`There’s already a packet called “${name}”.`, false);
      day.media[name] = { kind: kindIn.value, questions: Number(qsIn.value) || 20 };
      changed();
    };
    return panel('Audio & visual packets',
      el('p', { className: 'hint' }, 'Played somewhere else (a stream, a slideshow). The room’s moderator marks each player’s points on a grid. Text packets are uploaded on the Packets tab.'),
      rows,
      el('div', { className: 'fv-row' }, nameIn, kindIn, el('label', { className: 'hint' }, qsIn, ' questions'), button('Add', add)));
  }

  // --- slots ---
  // Push this slot and every later one back (or forward) by some minutes.
  function pushBack(i, minutes) {
    const ms = minutes * 60000;
    for (const s of day.slots.slice(i)) if (s.startsAt) s.startsAt += ms;
    changed();
  }

  function slotCard(s, i) {
    const name = el('input', { value: s.name, maxLength: 60, className: 'fv-slot-name', onchange: (e) => { s.name = e.target.value; changed(); } });
    const at = el('input', { type: 'datetime-local', value: toInput(s.startsAt), title: `Start time, in ${ZONE}`,
      onchange: (e) => { s.startsAt = fromInput(e.target.value); changed(); } });
    const move = (d) => { const j = i + d; if (j < 0 || j >= day.slots.length) return; [day.slots[i], day.slots[j]] = [day.slots[j], day.slots[i]]; changed(); };
    const mins = el('input', { type: 'number', value: 15, step: 5, className: 'fv-qs', title: 'Minutes (negative to bring forward)' });
    const packets = el('div', { className: 'fv-packets' });
    for (const p of s.packets) {
      const sel = el('select', { onchange: (e) => { p.round = e.target.value; changed(); } },
        ...packetNames().map((r) => el('option', { value: r, selected: r === p.round }, `${r}${kindOf(r) !== 'text' ? ` (${kindOf(r)})` : ''}`)));
      // Move a packet to another slot (it keeps its rooms where they're free).
      const others = day.slots.filter((x) => x !== s);
      const moveTo = others.length ? el('select', { title: 'Move this packet to another slot', onchange: (e) => {
        const to = day.slots.find((x) => x.id === e.target.value);
        if (!to) return;
        s.packets = s.packets.filter((q) => q !== p);
        const taken = new Set(to.packets.flatMap((q) => q.rooms));
        const existing = to.packets.find((q) => q.round === p.round);
        if (existing) existing.rooms = [...new Set([...existing.rooms, ...p.rooms.filter((c) => !taken.has(c))])];
        else to.packets.push({ round: p.round, rooms: p.rooms.filter((c) => !taken.has(c)) });
        changed();
      } }, el('option', { value: '' }, 'Move to…'), ...others.map((x) => el('option', { value: x.id }, x.name))) : null;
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
        el('div', { className: 'fv-row' }, ...kids(sel, el('span', { className: 'hint' }, KIND_LABEL[kindOf(p.round)]), rooms, moveTo,
          button('Remove', () => { s.packets = s.packets.filter((q) => q !== p); changed(); }, 'tiny ghost'))),
        ...kids(p.rooms.length ? mods : null)));
    }
    const unused = packetNames().filter((r) => !s.packets.some((p) => p.round === r));
    return el('div', { className: `fv-slot${day.current === s.id ? ' fv-on' : ''}` },
      el('div', { className: 'fv-row' }, name, at,
        button('↑', () => move(-1), 'tiny ghost'), button('↓', () => move(1), 'tiny ghost'),
        button('Remove slot', () => { day.slots.splice(i, 1); if (day.current === s.id) day.current = null; changed(); }, 'tiny ghost')),
      packets,
      el('div', { className: 'fv-row' }, ...kids(
        unused.length
          ? button('+ Packet', () => {
            // The next room nobody in this slot has yet.
            const free = loaded.rooms.find((r) => !s.packets.some((p) => p.rooms.includes(r.code)));
            s.packets.push({ round: unused[0], rooms: free ? [free.code] : [] });
            changed();
          })
          : el('span', { className: 'hint' }, packetNames().length ? 'Every packet is in this slot.' : 'Upload packets or add an audio/visual one first.'),
        s.packets.some((p) => p.rooms.length)
          ? button('Copy this slot’s moderator links', (e) => copy(slotMessage(s), e.target), 'tiny ghost') : null,
        s.startsAt ? el('span', { className: 'fv-push' }, button('Push back', () => pushBack(i, Number(mins.value) || 0), 'tiny ghost'), mins,
          el('span', { className: 'hint' }, 'min, this slot and later')) : null)));
  }

  function slotsPanel() {
    const list = el('div', { className: 'fv-slots' }, ...day.slots.map(slotCard));
    const addSlot = () => {
      const last = day.slots.at(-1);
      day.slots.push({ id: `s${Date.now().toString(36)}`, name: `Slot ${day.slots.length + 1}`,
        startsAt: last?.startsAt ? last.startsAt + 60 * 60000 : null, packets: [], mods: {} });
      changed();
    };
    const noRooms = !loaded.rooms.length && el('p', { className: 'msg bad' }, 'This tournament has no rooms yet. Add them on the Rooms tab.');
    return panel('Slots',
      el('p', { className: 'hint' }, `Each slot runs its packets side by side. Tick a room for each one; tick two rooms to run a popular packet twice. Change anything at any time — a room keeps the packet it’s reading until its moderator moves on. Times are in your time zone (${ZONE}); players see them in theirs.`),
      noRooms, list,
      el('div', { className: 'row' }, button('+ Slot', addSlot), button('Save the day', save, 'primary')),
      msg);
  }

  function render() {
    if (!loaded || !day) return;
    root.replaceChildren(...kids(saveBar(), nowPanel(), slotsPanel(), linksPanel(), mediaPanel(), pointsPanel()));
  }

  load();
  return { reload: load };
}
