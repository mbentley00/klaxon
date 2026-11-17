#!/usr/bin/env node
// Which packet was each game read on? Rewrites a QBJ's `packets` field to the
// packet file's name, worked out from the questions themselves.
//
// Why: Klaxon named a game's packet by its round label ("1", "Round 1")
// instead of the packet file's name until MODAQ/Klaxon fixed it (Nov 2026).
// Buzzpoint importers (quizbowlbuzzpoints.com's buzzpoint-migrator) match a
// game's `packets` against the set's packet file names, so those games match
// nothing. Every question in a Klaxon QBJ carries `question_hash`, a
// fingerprint of the exact text read; this hashes every question in the set's
// packet JSONs the same way and gives each game the packet its questions come
// from. A wrong round label doesn't matter, and nobody has to say which
// packet was read in which round.
//
// Usage:
//   node qbj-packet-names.mjs <packets folder> <games folder> [--out <folder>]
//
// <packets folder>  the set's packet JSONs (YAPP/MODAQ format); a packet's name
//                   is its file name without ".json", as the importer reads it.
// <games folder>    the games (.qbj or .json), searched recursively.
// --out <folder>    where to write the fixed games (same relative paths).
//                   Default: "<games folder>-fixed" beside the games folder.
//                   The input files are never changed.
//
// Prints one line per game and writes packet-matches.csv into the out folder.
// A game is only rewritten when the match is clear: most of its hashed
// questions are in one packet, and clearly more than in any other. Anything
// else is listed as NEEDS A LOOK and copied unchanged.
//
// Needs Node 18+. No packages.

import fs from 'node:fs';
import path from 'node:path';

// --- MODAQ's question_hash (src/qbj/QBJ.ts questionHash), exactly ----------
function questionHash(...parts) {
  const cleaned = parts.map((p) => (p ?? '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim());
  if (cleaned.every((p) => p === '')) return '';
  const text = cleaned.join('\u0000');
  const fnv = (seed) => {
    let h = seed;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  };
  return fnv(0x811c9dc5) + fnv(0x9e3779b9);
}

// MODAQ runs every field through he.decode before hashing. The `he` package
// is used when it's installed; otherwise this covers what packets contain in
// practice (numeric entities and the usual named ones). A question whose text
// needed anything rarer simply doesn't match: the game's other questions
// still do.
let decode = (s) => String(s ?? '')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&(quot|apos|lt|gt|nbsp|ldquo|rdquo|lsquo|rsquo|ndash|mdash|hellip|amp);/g, (_, e) => ({
    quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ', ldquo: '“', rdquo: '”',
    lsquo: '‘', rsquo: '’', ndash: '–', mdash: '—', hellip: '…', amp: '&'
  })[e]);
try { const he = (await import('he')).default; decode = (s) => he.decode(String(s ?? '')); } catch { /* fallback above */ }

// Every hash a packet question could have been read as: MODAQ reads a YAPP2
// packet's `anchored` text when it has one, the plain text otherwise. Both are
// counted, so a game matches whichever its moderator page used.
function tossupHashes(t) {
  const out = new Set();
  const variants = [[t.question, t.answer], [t.anchored?.question ?? t.question, t.anchored?.answer ?? t.answer]];
  for (const [q, a] of variants) out.add(questionHash(decode(q), decode(a)));
  out.delete('');
  return out;
}
function bonusHashes(b) {
  const out = new Set();
  const parts = Array.isArray(b.parts) ? b.parts : [];
  const answers = Array.isArray(b.answers) ? b.answers : [];
  const ap = b.anchored?.parts?.length === parts.length ? b.anchored.parts : parts;
  const aa = b.anchored?.answers?.length === answers.length ? b.anchored.answers : answers;
  for (const [leadin, ps, as] of [[b.leadin, parts, answers], [b.anchored?.leadin ?? b.leadin, ap, aa]]) {
    out.add(questionHash(decode(leadin), ...ps.map(decode), ...as.map(decode)));
  }
  out.delete('');
  return out;
}

// --- files -----------------------------------------------------------------
function walk(dir, keep) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(p, keep));
    else if (keep(entry.name)) out.push(p);
  }
  return out;
}
const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch { return null; }
};
const csv = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));

// --- main ------------------------------------------------------------------
const args = process.argv.slice(2);
const outAt = args.indexOf('--out');
const outArg = outAt >= 0 ? args.splice(outAt, 2)[1] : null;
const [packetsDir, gamesDir] = args;
if (!packetsDir || !gamesDir || !fs.existsSync(packetsDir) || !fs.existsSync(gamesDir)) {
  console.error('Usage: node qbj-packet-names.mjs <packets folder> <games folder> [--out <folder>]');
  process.exit(1);
}
const outDir = path.resolve(outArg || `${path.resolve(gamesDir).replace(/[\\/]+$/, '')}-fixed`);
if (path.resolve(outDir) === path.resolve(gamesDir)) {
  console.error('--out must be a different folder from the games: the originals are never overwritten.');
  process.exit(1);
}

// hash -> packet names it appears in
const owners = new Map();
const packetNames = [];
for (const file of walk(packetsDir, (n) => /\.json$/i.test(n))) {
  const packet = readJson(file);
  if (!packet || !Array.isArray(packet.tossups)) continue;
  const name = path.basename(file).replace(/\.json$/i, '');
  packetNames.push(name);
  const add = (h) => { if (!owners.has(h)) owners.set(h, new Set()); owners.get(h).add(name); };
  for (const t of packet.tossups) for (const h of tossupHashes(t)) add(h);
  for (const b of packet.bonuses || []) for (const h of bonusHashes(b)) add(h);
}
if (!packetNames.length) { console.error(`No packet JSONs (with tossups) in ${packetsDir}.`); process.exit(1); }
console.log(`${packetNames.length} packets read.\n`);

const rows = [['game', 'packets was', 'packets now', 'questions matched', 'questions with a hash', 'next best', 'status']];
let fixed = 0, unsure = 0;
for (const file of walk(gamesDir, (n) => /\.(qbj|json)$/i.test(n))) {
  const rel = path.relative(gamesDir, file);
  const game = readJson(file);
  if (!game || !Array.isArray(game.match_questions)) continue;

  const hashes = [];
  for (const mq of game.match_questions) {
    for (const q of [mq?.tossup_question, mq?.replacement_tossup_question, mq?.bonus?.question]) {
      if (q?.question_hash) hashes.push(q.question_hash);
    }
  }
  const votes = new Map();
  for (const h of new Set(hashes)) for (const name of owners.get(h) || []) votes.set(name, (votes.get(name) || 0) + 1);
  const ranked = [...votes].sort((a, b) => b[1] - a[1]);
  const distinct = new Set(hashes).size;
  const [best, second] = ranked;

  // Clear: over half the game's questions are in one packet, and at least
  // twice as many as in the runner-up (sets reuse a question now and then).
  const clear = best && best[1] * 2 > distinct && (!second || best[1] >= 2 * second[1]);
  const was = game.packets ?? '';
  const now = clear ? best[0] : was;
  const status = !distinct ? 'NEEDS A LOOK: no question_hash (exported before hashes, or no packet loaded)'
    : !best ? 'NEEDS A LOOK: none of its questions are in these packets'
    : !clear ? 'NEEDS A LOOK: no clear packet'
    : now === was ? 'already right' : 'fixed';
  if (clear) fixed += now !== was ? 1 : 0; else unsure++;

  const outFile = path.join(outDir, rel);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  // Same key order as the original, only `packets` replaced (or added).
  fs.writeFileSync(outFile, clear ? JSON.stringify({ ...game, packets: now }, null, 2) : fs.readFileSync(file));

  const next = second ? `${second[0]} (${second[1]})` : '';
  rows.push([rel, was, now, best ? best[1] : 0, distinct, next, status]);
  console.log(`${rel}\n    "${was}" -> "${now}"  ${best ? `${best[1]}/${distinct} questions` : ''}${next ? `, next best ${next}` : ''}  [${status}]`);
}
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'packet-matches.csv'), rows.map((r) => r.map(csv).join(',')).join('\n') + '\n');
console.log(`\n${rows.length - 1} games: ${fixed} fixed, ${unsure} need a look. Written to ${outDir}`);
