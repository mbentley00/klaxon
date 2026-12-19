// A scoring <select>: the usual schemes, and "Custom…", which opens a box for
// each value. The select's own value is always a scheme the server takes, so
// the pages read it like any other select; an unfinished custom scheme sets
// data-invalid to what is wrong with it.
import { el } from './util.js';
import { PRESETS, normalizeScheme, parseScheme, readScheme, schemeText } from './scoring.js';

export function schemePicker(select) {
  const custom = el('option', { value: 'custom', textContent: 'Custom…' });
  select.replaceChildren(...PRESETS.map(([v, what]) => el('option', { value: v, textContent: `${schemeText(v)} (${what})` })), custom);
  const field = (label, hint, max = 1000, min = 1) => {
    const input = el('input', { type: 'number', step: '1', min: String(min), max: String(max) });
    return { input, label: el('label', {}, label, input, el('span', { className: 'hint' }, hint)) };
  };
  const f = {
    super: field('Superpower', 'Before (+). Blank: none.'),
    power: field('Power', 'Before (*). Blank: none.'),
    get: field('Correct answer', ''),
    neg: field('Neg', '0: no negs.', 0, -1000)
  };
  const note = el('p', { className: 'msg bad', role: 'alert' });
  const box = el('div', { className: 'scheme-custom hidden' },
    el('div', { className: 'scheme-values' }, ...Object.values(f).map((x) => x.label)), note);
  select.after(box);
  let last = PRESETS[0][0];

  const fill = (text) => {
    const s = readScheme(text), c = s.correct;
    f.get.input.value = c[c.length - 1];
    f.power.input.value = c.length > 1 ? c[c.length - 2] : '';
    f.super.input.value = c.length > 2 ? c[0] : '';
    f.neg.input.value = s.neg;
  };
  const check = () => {
    const v = Object.fromEntries(Object.entries(f).map(([k, x]) => [k, x.input.value.trim()]));
    const text = [v.super, v.power, v.get].filter(Boolean).join('/') + '/' + (v.neg || '0');
    const bad = v.super && !v.power ? 'A superpower needs a power too.'
      : !v.get ? 'Say what a correct answer is worth.'
        : Number(v.neg) > 0 ? 'A neg is 0 or less.'
          : !parseScheme(text) ? 'Use whole numbers, biggest first: superpower, power, correct answer.' : '';
    note.textContent = bad;
    if (bad) select.dataset.invalid = bad;
    else { delete select.dataset.invalid; custom.value = normalizeScheme(text); }
  };
  const show = () => {
    const on = select.selectedOptions[0] === custom;
    box.classList.toggle('hidden', !on);
    if (!on) { last = select.value; delete select.dataset.invalid; note.textContent = ''; }
  };
  // Ahead of the page's own listeners: "Custom…" starts from what was chosen.
  select.addEventListener('change', () => {
    if (select.selectedOptions[0] === custom) { fill(last); check(); }
    show();
  });
  for (const x of Object.values(f)) {
    x.input.addEventListener('input', () => { check(); select.dispatchEvent(new Event('scheme')); });
  }
  return {
    set(text) {
      const v = normalizeScheme(text) || PRESETS[0][0];
      if (PRESETS.some(([p]) => p === v)) select.value = v;
      else { fill(v); check(); custom.selected = true; }
      show();
    }
  };
}
