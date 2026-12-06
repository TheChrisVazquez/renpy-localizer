// Extracción de cadenas traducibles _("..."), __("...") y _p("""...""")
// igual que renpy/translation/scanstrings.py.

/** renpy.lexer.list_logical_lines (simplificado: solo nos importa el texto). */
export function logicalLines(src) {
  const data = src.replace(/^﻿/, '') + '\n\n';
  const rv = [];
  let pos = 0;
  let number = 1;
  const n = data.length;

  while (pos < n) {
    const start = number;
    let line = '';
    let depth = 0;

    while (pos < n) {
      const c = data[pos];

      if (c === '\n' && !depth) {
        if (/\S/.test(line)) rv.push({ line: start, text: line });
        pos++;
        number++;
        line = '';
        break;
      }
      if (c === '\n') number++;
      if (c === '\r') {
        pos++;
        continue;
      }
      if (c === '\\' && data[pos + 1] === '\n') {
        pos += 2;
        number++;
        line += '\\\n';
        continue;
      }
      if ('([{'.includes(c)) depth++;
      if ('}])'.includes(c) && depth) depth--;

      if (c === '#') {
        while (pos < n && data[pos] !== '\n') pos++;
        continue;
      }

      if (c === '"' || c === "'" || c === '`') {
        const delim = c;
        let s = c;
        pos++;
        let escape = false;
        let triple = false;
        if (pos < n - 1 && data[pos] === delim && data[pos + 1] === delim) {
          s += delim + delim;
          pos += 2;
          triple = true;
        }
        while (pos < n) {
          const d = data[pos];
          if (d === '\n') number++;
          if (d === '\r') {
            pos++;
            continue;
          }
          if (escape) {
            escape = false;
            pos++;
            s += d;
            continue;
          }
          if (d === delim) {
            if (!triple) {
              pos++;
              s += d;
              break;
            }
            if (pos < n - 2 && data[pos + 1] === delim && data[pos + 2] === delim) {
              pos += 3;
              s += delim + delim + delim;
              break;
            }
          }
          if (d === '\\') escape = true;
          s += d;
          pos++;
        }
        line += s;
        continue;
      }

      line += c;
      pos++;
    }
  }
  return rv;
}

const STRING_RE = new RegExp(
  String.raw`\b_[_p]?\s*(\((?:[\s\\\n]*[uU]?(?:` +
    String.raw`"""(?:\\.|\\\n|"{1,2}|[^\\"])*?"""` +
    String.raw`|'''(?:\\.|\\\n|'{1,2}|[^\\'])*?'''` +
    String.raw`|"(?:\\.|\\\n|[^\\"])*"` +
    String.raw`|'(?:\\.|\\\n|[^\\'])*'` +
    String.raw`))+\s*\))`,
  'g',
);

const SIMPLE_ESC = { '\\': '\\', "'": "'", '"': '"', a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\n': '' };

/** Decodifica el contenido de un literal de cadena de Python (no raw). */
function pyUnescape(body) {
  let out = '';
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== '\\' || i === body.length - 1) {
      out += c;
      continue;
    }
    const e = body[++i];
    if (e in SIMPLE_ESC) out += SIMPLE_ESC[e];
    else if (e >= '0' && e <= '7') {
      let oct = e;
      while (oct.length < 3 && body[i + 1] >= '0' && body[i + 1] <= '7') oct += body[++i];
      out += String.fromCharCode(parseInt(oct, 8));
    } else if (e === 'x' && /^[0-9a-fA-F]{2}/.test(body.slice(i + 1, i + 3))) {
      out += String.fromCharCode(parseInt(body.slice(i + 1, i + 3), 16));
      i += 2;
    } else if (e === 'u' && /^[0-9a-fA-F]{4}/.test(body.slice(i + 1, i + 5))) {
      out += String.fromCharCode(parseInt(body.slice(i + 1, i + 5), 16));
      i += 4;
    } else if (e === 'U' && /^[0-9a-fA-F]{8}/.test(body.slice(i + 1, i + 9))) {
      out += String.fromCodePoint(parseInt(body.slice(i + 1, i + 9), 16));
      i += 8;
    } else {
      out += '\\' + e;
    }
  }
  return out;
}

/** eval() de "( 'a' "b" )": concatena los literales. */
export function evalStringGroup(expr) {
  let s = expr.trim();
  if (s.startsWith('(')) s = s.slice(1);
  if (s.endsWith(')')) s = s.slice(0, -1);
  let out = '';
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/[\s\\]/.test(c)) {
      i++;
      continue;
    }
    if (c === 'u' || c === 'U') {
      i++;
      continue;
    }
    const q3 = s.slice(i, i + 3);
    const delim = q3 === '"""' || q3 === "'''" ? q3 : c;
    i += delim.length;
    let body = '';
    while (i < s.length) {
      if (s[i] === '\\') {
        body += s[i] + (s[i + 1] ?? '');
        i += 2;
        continue;
      }
      if (s.startsWith(delim, i)) break;
      body += s[i];
      i++;
    }
    i += delim.length;
    out += pyUnescape(body);
  }
  return out;
}

/** renpy.minstore._p */
export function underscoreP(s) {
  const lines = s.split('\n').map((l) => l.trim());
  if (lines.length && !lines[0]) lines.shift();
  if (lines.length && !lines[lines.length - 1]) lines.pop();
  let rv = '';
  let para = [];
  for (const l of lines) {
    if (!l) {
      rv += para.join(' ') + '\n\n';
      para = [];
    } else if (/\{p[^}]*\}$/.test(l)) {
      para.push(l);
      rv += para.join(' ');
      para = [];
    } else para.push(l);
  }
  return rv + para.join(' ');
}

/** scan_strings: [{ line, text }] de un archivo fuente. */
export function scanStrings(src) {
  const rv = [];
  for (const { line, text } of logicalLines(src)) {
    STRING_RE.lastIndex = 0;
    let m;
    while ((m = STRING_RE.exec(text))) {
      let s = m[1].replace(/\\\n/g, '');
      s = evalStringGroup(s.trim());
      if (m[0].startsWith('_p')) s = underscoreP(s);
      if (s) rv.push({ line, text: s });
    }
  }
  return rv;
}

// Prioridades de renpy/translation/scanstrings.py
export const REGULAR_PRIORITIES = [
  ['script.rpy', 5, 'script.rpy'],
  ['options.rpy', 10, 'options.rpy'],
  ['gui.rpy', 20, 'gui.rpy'],
  ['screens.rpy', 30, 'screens.rpy'],
  ['', 100, 'launcher.rpy'],
];

export const COMMON_PRIORITIES = [
  ['_compat/', 420, 'obsolete.rpy'],
  ['_layout/', 410, 'obsolete.rpy'],
  ['00layout.rpy', 400, 'obsolete.rpy'],
  ['00console.rpy', 320, 'developer.rpy'],
  ['_developer/', 310, 'developer.rpy'],
  ['_errorhandling.rpym', 220, 'error.rpy'],
  ['00gamepad.rpy', 210, 'error.rpy'],
  ['00gltest.rpy', 200, 'error.rpy'],
  ['00gallery.rpy', 180, 'common.rpy'],
  ['00compat.rpy', 180, 'common.rpy'],
  ['00updater.rpy', 170, 'common.rpy'],
  ['00gamepad.rpy', 160, 'common.rpy'],
  ['00iap.rpy', 150, 'common.rpy'],
  ['', 50, 'common.rpy'],
];

export function priorityOf(elided, common) {
  const pl = common ? COMMON_PRIORITIES : REGULAR_PRIORITIES;
  for (const [prefix, p] of pl) if (elided.startsWith(prefix)) return p;
  return 500;
}
