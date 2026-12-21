import { el } from './util.js';

// People who asked to join a tournament room under a name its roster doesn't
// have (role 'pending'). Nobody plays off the roster, so the moderator answers
// each one: add them (they go on the tournament roster, and in the game being
// read they're linked at once), say which roster player they really are (a
// typo, a nickname), or turn them away. Shared by the reader view and the
// scoresheet; the MODAQ page has its own copy in BuzzPanel.
//
// `act(action, payload)` sends a reader_action and resolves with its answer.
export function renderJoinRequests(box, state, act) {
  const pending = (state?.members || []).filter((m) => m.role === 'pending');
  box.classList.toggle('hidden', pending.length === 0);
  // Don't rebuild under someone typing a name or choosing a player.
  if (box.contains(document.activeElement) && box.dataset.key === pending.map((m) => m.id).join(',')) return;
  box.dataset.key = pending.map((m) => m.id).join(',');
  box.replaceChildren();
  if (!pending.length) return;
  box.append(el('h4', {}, pending.length === 1 ? 'Asking to join' : `Asking to join (${pending.length})`));
  for (const m of pending) {
    const team = m.team || '';
    const msg = el('span', { className: 'jr-msg', role: 'status' });
    const fail = (r) => { msg.textContent = r?.error === 'no_request' ? 'Already answered.'
      : r?.error === 'name_taken' ? 'Someone here already has that name. Add them under a different one, or choose the player below if it\'s the same person.' : `Couldn't do that (${r?.error || 'no answer'}).`; };
    // Says they're a player who is already here, on another device. Two people
    // must never share a name, so it takes a yes.
    if (m.sameAs) {
      const same = el('button', { type: 'button', className: 'tiny primary' }, 'Same person');
      same.onclick = async () => {
        const r = await act('approve_join', { playerId: m.id, same: true });
        if (!r?.ok) fail(r);
      };
      const not = el('button', { type: 'button', className: 'tiny ghost' }, 'Turn away');
      not.onclick = async () => {
        const r = await act('deny_join', { playerId: m.id });
        if (!r?.ok) fail(r);
      };
      box.append(el('div', { className: 'jr-row' },
        el('div', { className: 'jr-who-line' }, 'Another device says it is ', el('strong', {}, m.sameAs.name), team ? ` · ${team}` : '', ', who is already in this room'),
        el('div', { className: 'jr-actions' }, same, not), msg));
      continue;
    }
    const name = el('input', { type: 'text', value: m.name, maxLength: 60, className: 'jr-name', ariaLabel: `Name to add ${m.name} as` });
    const add = el('button', { type: 'button', className: 'tiny primary' }, `Add to ${team || 'their team'}`);
    add.onclick = async () => {
      const r = await act('approve_join', { playerId: m.id, name: name.value.trim() || m.name, team });
      if (!r?.ok) fail(r);
    };
    const roster = (state.roster?.teams || []).find((t) => t.name === team)?.players || [];
    const already = new Set((state.members || []).filter((x) => x.role === 'player' && x.rosterTeam === team).map((x) => x.rosterPlayer));
    // Someone already here can be picked too: this is then another device of theirs.
    const choices = roster;
    const isWho = choices.length ? el('select', { className: 'jr-who', ariaLabel: `${m.name} is really…` },
      el('option', { value: '' }, 'or they are…'),
      ...choices.map((p) => el('option', { value: p }, already.has(p) ? p + ', already here' : p))) : null;
    if (isWho) {
      isWho.onchange = async () => {
        if (!isWho.value) return;
        const r = await act('approve_join', { playerId: m.id, name: isWho.value, team, same: already.has(isWho.value) });
        if (!r?.ok) fail(r);
      };
    }
    const deny = el('button', { type: 'button', className: 'tiny ghost' }, 'Turn away');
    deny.onclick = async () => {
      const r = await act('deny_join', { playerId: m.id });
      if (!r?.ok) fail(r);
    };
    box.append(el('div', { className: 'jr-row' },
      el('div', { className: 'jr-who-line' }, el('strong', {}, m.name), team ? ` · ${team}` : '', ' · not on the roster'),
      el('div', { className: 'jr-actions' }, name, add, ...(isWho ? [isWho] : []), deny),
      msg));
  }
}
