// What a tossup is worth: "20/15/10/-5" is a superpower, a power, a get and a
// neg. One to three values for a right answer, biggest first, then what a wrong
// interruption costs (0: no negs). Used by the pages and by the server, so both
// read a scheme the same way. Pure: no DOM.
export const DEFAULT_SCHEME = '15/10/-5';
export const MAX_VALUE = 1000;

export const PRESETS = [
  ['15/10/-5', 'powers'],
  ['15/10/0', 'powers, no negs'],
  ['20/15/10/-5', 'superpowers'],
  ['20/15/10/0', 'superpowers, no negs'],
  ['20/10/0', '20-point powers, no negs'],
  ['10/-5', 'no powers'],
  ['10/0', 'no powers, no negs']
];

/** { correct: [biggest…get], neg } or null when it isn't a scheme. "20/15/10" has no negs. */
export function parseScheme(text) {
  const parts = String(text ?? '').trim().replace(/[−–]/g, '-').split(/\s*\/\s*/);
  if (!parts.every((p) => /^-?\d{1,4}$/.test(p))) return null;
  const nums = parts.map(Number);
  if (nums.some((n) => Math.abs(n) > MAX_VALUE)) return null;
  const neg = nums[nums.length - 1] <= 0 ? nums.pop() : 0;
  if (nums.length < 1 || nums.length > 3) return null;
  if (nums.some((n, i) => n <= 0 || (i > 0 && n >= nums[i - 1]))) return null;
  return { correct: nums, neg: neg || 0 };
}

/** The scheme as it is stored, or null. */
export function normalizeScheme(text) {
  const s = parseScheme(text);
  return s ? [...s.correct, s.neg].join('/') : null;
}

export const readScheme = (text) => parseScheme(text) || parseScheme(DEFAULT_SCHEME);
/** Every value, the neg (or 0) last. */
export const schemeValues = (text) => { const s = readScheme(text); return [...s.correct, s.neg]; };
export const schemeText = (text) => schemeValues(text).join(' / ').replace('-', '−');
