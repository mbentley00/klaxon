// A festivus day's public page (/t/CODE/day): what's on now and where to join
// it, the day's standings, each packet's stats, and the schedule. Refreshes
// itself while it's open.
import { api, $, el } from './util.js';

const code = (location.pathname.split('/')[2] || '').toUpperCase();
const KIND = { text: '', audio: 'Audio', visual: 'Visual' };
// Every time on the page is in the viewer's own time zone: an online day
// has players all over, and the director's clock is nobody else's.
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
const clock = (ms) => {
  if (!ms) return '';
  const opts = { hour: 'numeric', minute: '2-digit' };
  if (!sameDay(ms, Date.now())) opts.weekday = 'short';
  return new Date(ms).toLocaleString(undefined, opts);
};
const label = (p) => `${p.round}${KIND[p.kind] ? ` · ${KIND[p.kind]}` : ''}`;

let data = null;
let packetShown = null;
let sort = { overall: { key: 'points', dir: -1 }, packet: { key: 'points', dir: -1 } };

$('#fv-csv').href = `/api/tournaments/${code}/festivus/stats.csv`;

async function load() {
  try {
    data = await api('GET', `/api/tournaments/${code}/festivus`);
  } catch (e) {
    $('#fv-msg').textContent = e.message === 'not_festivus' ? 'This tournament isn’t a festivus day.' : 'Tournament not found. Check the link.';
    $('#fv-msg').className = 'msg bad';
    return;
  }
  $('#fv-name').textContent = data.name;
  document.title = `${data.name} — Klaxon`;
  const links = [];
  if (data.links?.schedule) links.push(el('a', { className: 'chip', href: data.links.schedule, target: '_blank', rel: 'noopener noreferrer' }, 'Schedule ↗'));
  if (data.links?.discord) links.push(el('a', { className: 'chip', href: data.links.discord, target: '_blank', rel: 'noopener noreferrer' }, 'Discord ↗'));
  $('#fv-links').replaceChildren(...links);
  render();
}

function render() {
  renderNow();
  renderTable($('#fv-overall'), data.stats.overall, 'overall', true);
  renderPackets();
  renderSchedule();
}

function roomLine(r) {
  const st = data.status[r.code];
  const n = st?.players ?? 0;
  return el('li', {},
    el('span', { className: 'pcol' },
      el('span', { className: 'pname' }, r.name || `Room ${r.code}`),
      el('span', { className: 'pjoined' }, [r.moderator ? `Moderator: ${r.moderator}` : '', `${n} player${n === 1 ? '' : 's'} here`].filter(Boolean).join(' · '))),
    // Always as a player, even in a browser that moderated this room earlier.
    el('a', { className: 'btnlink tiny', href: `/r/${r.code}?as=player` }, 'Join →'));
}

function renderNow() {
  const slot = data.day.slots.find((s) => s.id === data.day.current);
  const ul = $('#fv-now');
  if (!slot) {
    $('#fv-now-title').textContent = 'On now';
    const next = data.day.slots[0];
    ul.replaceChildren(el('li', {}, el('span', { className: 'pjoined' },
      data.day.slots.length ? `Nothing yet.${next?.startsAt ? ` First up at ${clock(next.startsAt)}: ${next.name}.` : ''}` : 'The schedule isn’t up yet.')));
    return;
  }
  $('#fv-now-title').textContent = `On now · ${slot.name}${slot.startsAt ? ` (${clock(slot.startsAt)})` : ''}`;
  const items = [];
  for (const p of slot.packets) {
    items.push(el('li', { className: 'fv-packet-head' }, el('span', { className: 'pname' }, label(p)),
      p.kind !== 'text' ? el('span', { className: 'hint' }, ' Played outside Klaxon; join the room to get on the grid.') : ''));
    for (const r of p.rooms) items.push(roomLine(r));
  }
  ul.replaceChildren(...items);
}

const COLS = (vals, withPackets) => [
  { key: 'rank', label: '#', sortable: false },
  { key: 'name', label: 'Player' },
  ...(withPackets ? [{ key: 'packets', label: 'Packets' }] : []),
  ...vals.map((v) => ({ key: `v${v}`, label: String(v), value: (r) => r.counts[v] || 0 })),
  { key: 'points', label: 'Points' },
  { key: 'tuh', label: 'TUH' },
  { key: 'pp20', label: 'PP20' }
];

function renderTable(table, rows, which, withPackets) {
  const cols = COLS(data.stats.values, withPackets);
  const s = sort[which];
  const get = (r, c) => (c.value ? c.value(r) : r[c.key]);
  // The rank is by points whatever the sort, so it stays a place in the standings.
  const ranked = rows.map((r, i) => ({ ...r, rank: i + 1 }));
  const col = cols.find((c) => c.key === s.key) || cols.find((c) => c.key === 'points');
  ranked.sort((a, b) => {
    const x = get(a, col), y = get(b, col);
    if (typeof x === 'string' || typeof y === 'string') return s.dir * String(x).localeCompare(String(y));
    return s.dir * ((x ?? -Infinity) - (y ?? -Infinity)) || a.rank - b.rank;
  });
  const head = el('tr', {}, ...cols.map((c) => el('th', {
    className: c.sortable === false ? '' : 'fv-sort' + (c.key === s.key ? (s.dir < 0 ? ' desc' : ' asc') : ''),
    onclick: c.sortable === false ? null : () => {
      sort[which] = { key: c.key, dir: s.key === c.key ? -s.dir : (c.key === 'name' ? 1 : -1) };
      render();
    }
  }, c.label)));
  const body = ranked.map((r) => el('tr', {}, ...cols.map((c) => {
    const v = get(r, c);
    return el(c.key === 'name' ? 'th' : 'td', c.key === 'name' ? { scope: 'row' } : {}, v == null ? '—' : String(v));
  })));
  if (!body.length) body.push(el('tr', {}, el('td', { colSpan: cols.length, className: 'hint' }, 'No scores yet.')));
  table.replaceChildren(el('thead', {}, head), el('tbody', {}, ...body));
}

function renderPackets() {
  const list = data.stats.packets;
  if (!list.some((p) => p.round === packetShown)) packetShown = list.find((p) => p.live)?.round || list[0]?.round || null;
  $('#fv-packet-tabs').replaceChildren(...list.map((p) => el('button', {
    type: 'button', className: `tiny ${p.round === packetShown ? '' : 'ghost'}`,
    onclick: () => { packetShown = p.round; render(); }
  }, `${p.round}${p.live ? ' •' : ''}`)));
  const p = list.find((x) => x.round === packetShown);
  if (!p) {
    $('#fv-packet-meta').textContent = 'No packet has been played yet.';
    $('#fv-packet').replaceChildren();
    return;
  }
  const rooms = p.rooms.map((c) => data.day.slots.flatMap((s) => s.packets).flatMap((x) => x.rooms).find((r) => r.code === c)?.name || c);
  $('#fv-packet-meta').textContent = [KIND[p.kind], p.slot?.name, rooms.length ? `Room${rooms.length > 1 ? 's' : ''}: ${rooms.join(', ')}` : '',
    p.live ? 'being played now' : ''].filter(Boolean).join(' · ');
  renderTable($('#fv-packet'), p.rows, 'packet', false);
}

function renderSchedule() {
  const ul = $('#fv-schedule');
  $('#fv-zone').textContent = ZONE ? `Times are in your time zone (${ZONE.replace(/_/g, ' ')}).` : '';
  const items = data.day.slots.map((s) => el('li', { className: s.id === data.day.current ? 'fv-on' : '' },
    el('span', { className: 'pcol' },
      el('span', { className: 'pname' }, `${s.startsAt ? clock(s.startsAt) + ' · ' : ''}${s.name}${s.id === data.day.current ? ' — on now' : ''}`),
      el('span', { className: 'pjoined' }, s.packets.map((p) =>
        `${label(p)}${p.rooms.length ? ` (${p.rooms.map((r) => r.name || r.code).join(', ')})` : ''}`).join('   |   ') || 'Packets to come'))));
  ul.replaceChildren(...(items.length ? items : [el('li', {}, el('span', { className: 'pjoined' }, 'The schedule isn’t up yet.'))]));
}

load();
setInterval(() => { if (document.visibilityState === 'visible') load(); }, 20000);
