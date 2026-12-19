// Experimental: the room's half of a moderator's post-round scorecard (see
// MODAQ's src/scorecard). What only the server saw: how long buzzes waited for
// the buzzer to be cleared, the clears taken back, withdrawals, players asking
// whether the buzzer was stuck, protests, errata. Staff only, and nothing here
// is shown to players.
//
// "This round" is everything since `since` (when the moderator's screen
// started timing it) and, in a room that has moved on to another packet, since
// that happened. In a tournament room the buzzes are also matched on the
// round, which the buzz log stamps.

const median = (values) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

// Reconstruct buzz-to-resolution waits by walking accepted buzzes alongside
// buzzer resets, queue-mode next_buzz pops, withdrawals, and undone clears.
// This handles default lock mode, queue mode, and restored accidental clears
// accurately instead of always matching a reset to the cycle's first buzz.
function computeBuzzToRuling(buzzes, entries) {
  const events = [];
  for (const b of buzzes) {
    if (!b.accepted) continue;
    events.push({ at: b.at, order: 0, kind: 'buzz', buzz: b });
  }
  for (const e of entries) {
    if (e.type === 'withdraw' || e.type === 'next_buzz' || e.type === 'reset_buzzer' || e.type === 'restore_buzzes' || e.type === 'accidental') {
      events.push({ at: e.at, order: 1, kind: e.type, entry: e });
    }
  }
  events.sort((a, b) => a.at - b.at || a.order - b.order);

  const waits = [];
  let pending = [];
  const droppedByClear = new Map();

  for (const ev of events) {
    if (ev.kind === 'buzz') {
      const b = ev.buzz;
      if (!pending.some((p) => p.playerId === b.playerId)) {
        pending.push({
          at: b.at,
          floorAt: pending.length === 0 ? b.at : null,
          playerId: b.playerId,
          question: b.question ?? null,
          accidental: b.accidental === true
        });
      }
      continue;
    }

    const e = ev.entry;
    // One buzz taken back with no penalty leaves the queue like a withdrawal,
    // but can be undone.
    if (ev.kind === 'withdraw' || ev.kind === 'accidental') {
      const wasHead = pending[0]?.playerId === e.playerId;
      if (ev.kind === 'accidental' && e.id) {
        droppedByClear.set(e.id, pending.filter((p) => p.playerId === e.playerId).map((p) => ({ ...p, accidental: false })));
      }
      pending = pending.filter((p) => p.playerId !== e.playerId);
      if (wasHead && pending[0] && pending[0].floorAt == null) pending[0].floorAt = e.at;
      continue;
    }

    if (ev.kind === 'next_buzz') {
      const head = pending.shift();
      if (head && !head.accidental) {
        const start = head.floorAt ?? head.at;
        if (e.at >= start) waits.push({ question: head.question ?? e.question ?? null, ms: e.at - start });
      }
      if (pending[0]) pending[0].floorAt = e.at;
      continue;
    }

    if (ev.kind === 'reset_buzzer') {
      if (e.judged === true) {
        const head = pending[0];
        if (head && !head.accidental) {
          const start = head.floorAt ?? head.at;
          if (e.at >= start) waits.push({ question: head.question ?? e.question ?? null, ms: e.at - start });
        }
      } else if (e.id && pending.length) {
        droppedByClear.set(e.id, pending.map((p) => ({ ...p, accidental: false })));
      }
      pending = [];
      continue;
    }

    if (ev.kind === 'restore_buzzes') {
      const restored = e.clearId ? droppedByClear.get(e.clearId) : null;
      if (restored?.length) {
        const existing = new Set(pending.map((p) => p.playerId));
        const back = restored.filter((p) => !existing.has(p.playerId));
        pending = [...back, ...pending].sort((a, b) => a.at - b.at);
        if (pending[0] && pending[0].floorAt == null) pending[0].floorAt = pending[0].at;
      }
    }
  }

  return waits;
}

export function roundSummary(room, { since = 0, round = null, errata = [] } = {}) {
  const log = room.log || [];
  // A room's next packet starts a new game; nothing before it is this round
  let from = Number(since) || 0;
  for (const e of log) if (e.type === 'next_game' && e.at > from) from = e.at;

  const inRound = (b) => b.at >= from && (round == null || b.round == null || String(b.round) === String(round));
  const buzzes = (room.buzzLog || []).filter(inRound);
  const entries = log.filter(inRound);   // (entries from before they carried a round count by time alone)

  const waits = computeBuzzToRuling(buzzes, entries);

  const protests = (room.protests || []).filter((p) => p.at >= from &&
    (round == null || p.round == null || String(p.round) === String(round)));
  const byStatus = {};
  for (const p of protests) byStatus[p.status] = (byStatus[p.status] || 0) + 1;

  const withdrawals = entries.filter((e) => e.type === 'withdraw');
  const roomErrata = (errata || []).filter((e) => e.source !== 'player').filter((e) =>
    String(e?.room || '').toUpperCase() === room.code && (round == null || String(e?.round ?? '') === String(round)));

  // Un-undone clears that dropped a waiting buzz without scoring it
  const accidentalClears = entries.filter(
    (e) => !e.restored && (e.type === 'accidental' || (e.type === 'reset_buzzer' && e.judged === false && e.dropped?.length))
  ).length;

  return {
    since: from,
    buzzes: buzzes.length,
    acceptedBuzzes: buzzes.filter((b) => b.accepted).length,
    buzzToRuling: {
      count: waits.length,
      medianMs: median(waits.map((w) => w.ms)),
      slowest: [...waits].sort((a, b) => b.ms - a.ms).slice(0, 3)
    },
    accidentalClears,
    undoneClears: entries.filter((e) => e.type === 'restore_buzzes').length,
    withdrawals: {
      count: withdrawals.length,
      byPlayer: withdrawals.filter((e) => e.byPlayer).length,
      free: withdrawals.filter((e) => e.free).length
    },
    stuckAlerts: entries.filter((e) => e.type === 'stuck_alert').length,
    protests: { count: protests.length, byStatus },
    errata: {
      count: roomErrata.length,
      thrownOut: roomErrata.filter((e) => e.thrownOut).length
    }
  };
}
