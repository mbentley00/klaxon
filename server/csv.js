// One CSV cell. Quoted when it has to be, and never a formula: a name someone
// typed that starts with = + - @ would otherwise run when the file is opened in
// a spreadsheet. Plain numbers ("-5") are left alone.
export const csvCell = (v) => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
