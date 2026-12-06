// Análisis de un juego Ren'Py desde una carpeta (sin ejecutar Ren'Py).
//
// La carpeta se accede con una interfaz mínima (ver fs-*.js):
//   dir.list()            -> [{ name, kind: 'file' | 'directory' }]
//   dir.dir(name)         -> dir | null
//   dir.file(name)        -> file | null
//   file.size, file.read(offset, length) -> Uint8Array

import { readFromRpa, readRpaIndex, readRpyc } from './archive.js';
import { blockOf, dialogueBlock, isEmptyExtend, restructure, stringsBlock, takeTranslates } from './renpy.js';
import { priorityOf, scanStrings } from './strings.js';

export const LANGUAGE = 'spanish';
const MAX_PRIORITY = 299;
const utf8 = new TextDecoder('utf-8');

const readAll = (f) => f.read(0, f.size);
const decodeText = (bytes) => utf8.decode(bytes).replace(/^﻿/, '');

/** Busca la(s) carpeta(s) de juego dentro de la carpeta elegida. */
export async function findGameRoots(root) {
  const isGameRoot = async (d) => {
    const names = new Set((await d.list()).filter((e) => e.kind === 'directory').map((e) => e.name));
    return names.has('game') && (names.has('renpy') || names.has('lib'));
  };

  if (await isGameRoot(root)) return [{ base: root, path: '' }];

  // ¿Eligieron directamente la carpeta "game"?
  const entries = await root.list();
  const looksLikeGameDir = entries.some((e) => e.kind === 'file' && /\.(rpa|rpyc|rpy)$/i.test(e.name));

  const found = [];
  for (const e of entries) {
    if (e.kind !== 'directory') continue;
    const d1 = await root.dir(e.name);
    if (await isGameRoot(d1)) {
      found.push({ base: d1, path: e.name });
      continue;
    }
    for (const e2 of await d1.list()) {
      if (e2.kind !== 'directory') continue;
      const d2 = await d1.dir(e2.name);
      if (await isGameRoot(d2)) found.push({ base: d2, path: e.name + '/' + e2.name });
    }
  }
  if (!found.length && looksLikeGameDir) return [{ base: null, gameDir: root, path: '' }];
  return found;
}

async function walk(dir, prefix, out, skip) {
  for (const e of await dir.list()) {
    const rel = prefix + e.name;
    if (e.kind === 'directory') {
      if (skip(rel)) continue;
      await walk(await dir.dir(e.name), rel + '/', out, skip);
    } else {
      out.set(rel, await dir.file(e.name));
    }
  }
  return out;
}

/**
 * Analiza el juego. `log(msg)` recibe mensajes de progreso.
 */
export async function analyzeGame(root, log = () => {}, { forceSlot1 = false } = {}) {
  const gameDir = root.gameDir ?? (await root.base.dir('game'));
  const base = root.base;
  const warnings = [];

  // 1. Archivos del juego (sueltos y dentro de .rpa) ------------------------
  log('Leyendo archivos del juego…');
  const disk = await walk(gameDir, '', new Map(), (rel) => /^(saves|cache)$/i.test(rel) || rel.startsWith('.'));
  const archived = new Map(); // nombre -> { file, parts }
  for (const [rel, f] of disk) {
    if (!/\.rpa$/i.test(rel)) continue;
    try {
      const idx = await readRpaIndex(f);
      for (const [name, parts] of idx) if (!archived.has(name)) archived.set(name, { file: f, parts });
      log(`Archivo ${rel}: ${idx.size} entradas.`);
    } catch (e) {
      warnings.push(`No se pudo leer ${rel}: ${e.message}`);
    }
  }

  const has = (rel) => disk.has(rel) || archived.has(rel);
  const read = async (rel) => {
    if (disk.has(rel)) return readAll(disk.get(rel));
    const a = archived.get(rel);
    return a ? readFromRpa(a.file, a.parts) : null;
  };
  const allNames = [...new Set([...disk.keys(), ...archived.keys()])].sort();

  // 2. Scripts compilados ----------------------------------------------------
  const scripts = allNames.filter((n) => /\.rpym?c$/i.test(n) && !n.startsWith('tl/'));
  const uncompiled = allNames.filter((n) => /\.rpym?$/i.test(n) && !n.startsWith('tl/') && !has(n + 'c'));
  if (uncompiled.length) {
    warnings.push(
      `Hay scripts sin compilar (${uncompiled.slice(0, 5).join(', ')}${uncompiled.length > 5 ? '…' : ''}). ` +
        'Abre el juego una vez para que Ren\'Py los compile y vuelve a analizar.',
    );
  }

  const files = [];
  const globalIds = new Set();
  let oldFormat = 0;
  for (const name of scripts) {
    let parsed;
    try {
      parsed = await readRpyc(await read(name), { forceSlot1 });
    } catch (e) {
      warnings.push(`No se pudo leer ${name}: ${e.message}`);
      continue;
    }
    let { stmts } = parsed;
    if (parsed.slot === 1) {
      oldFormat++;
      restructure(stmts, globalIds);
    }
    const tk = takeTranslates(stmts);
    for (const t of tk.translates) globalIds.add(t.identifier);

    const srcName = name.slice(0, -1); // .rpyc -> .rpy, .rpymc -> .rpym
    const renPy = srcName.replace(/\.rpym?$/i, '_ren.py');
    const sourceName = has(srcName) ? srcName : has(renPy) ? renPy : null;
    files.push({ name, srcName, sourceName, stmts, ...tk });
  }
  log(`${files.length} scripts compilados${oldFormat ? ` (${oldFormat} en formato antiguo)` : ''}.`);

  // 3. Traducciones al español que ya existan ---------------------------------
  const doneIds = new Set();
  const doneStrings = new Set();
  const tlPrefix = `tl/${LANGUAGE}/`;
  for (const name of allNames) {
    if (!name.startsWith(tlPrefix)) continue;
    if (/\.rpym?c$/i.test(name)) {
      try {
        const tk = takeTranslates((await readRpyc(await read(name))).stmts);
        for (const id of tk.langIds.get(LANGUAGE) ?? []) doneIds.add(id);
        for (const s of tk.langStrings.get(LANGUAGE) ?? []) doneStrings.add(s);
      } catch {}
    } else if (/\.rpym?$/i.test(name)) {
      parseTlSource(decodeText(await read(name)), doneIds, doneStrings);
    }
  }

  // 4. Diálogos pendientes ------------------------------------------------------
  const dialogue = []; // { tlFile, t }
  let dialogueTotal = 0;
  for (const f of files) {
    for (const t of f.translates) {
      dialogueTotal++;
      if (doneIds.has(t.identifier) || (t.alternate && doneIds.has(t.alternate))) continue;
      if (isEmptyExtend(t)) continue;
      dialogue.push({ tlFile: tlFileName(f.srcName), t });
    }
  }

  // 5. Cadenas (_(), menús, interfaz de Ren'Py) -----------------------------
  const strings = [];
  const addStrings = (list, info) => {
    for (const s of list) strings.push({ ...s, ...info });
  };

  for (const f of files) {
    const elided = f.sourceName ? f.sourceName : f.srcName;
    const info = {
      elided,
      where: 'game/' + elided,
      common: false,
      sortName: 'game\\' + elided.replace(/\//g, '\\'),
      priority: priorityOf(elided, false),
    };
    addStrings(f.menuStrings, info);
    if (f.sourceName) {
      addStrings(scanStrings(decodeText(await read(f.sourceName))), info);
    } else {
      // Sin fuente: buscamos _("...") dentro del código guardado en el .rpyc.
      addStrings(scanStrings(codeStringsOf(f.stmts).join('\n')), { ...info, line: 0 });
    }
  }

  let commonCount = 0;
  const commonDir = base ? await base.dir('renpy').then((d) => d && d.dir('common')) : null;
  if (commonDir) {
    const common = await walk(commonDir, '', new Map(), () => false);
    for (const [rel, f] of [...common].sort()) {
      if (!/(\.rpym?|_ren\.py)$/i.test(rel)) continue;
      const priority = priorityOf(rel, true);
      if (priority > MAX_PRIORITY) continue;
      commonCount++;
      addStrings(scanStrings(decodeText(await readAll(f))), {
        elided: rel,
        where: 'renpy/common/' + rel,
        common: true,
        sortName: 'renpy\\common\\' + rel.replace(/\//g, '\\'),
        priority,
      });
    }
  } else {
    warnings.push('No se encontró renpy/common: los textos de menús propios de Ren\'Py (Guardar, Cargar, Sí/No…) no se traducirán.');
  }

  strings.sort((a, b) => a.priority - b.priority || (a.sortName < b.sortName ? -1 : a.sortName > b.sortName ? 1 : 0) || a.line - b.line);
  const seen = new Set();
  const pendingStrings = [];
  for (const s of strings) {
    if (s.priority < 0 || s.priority > MAX_PRIORITY) continue;
    if (seen.has(s.text)) continue;
    seen.add(s.text);
    if (doneStrings.has(s.text)) continue;
    pendingStrings.push({ ...s, tlFile: s.common ? 'common.rpy' : tlFileName(s.elided) });
  }

  // 6. Fuentes tipográficas ------------------------------------------------------
  const fonts = [];
  const fontNames = allNames.filter((n) => /\.(ttf|otf)$/i.test(n));
  for (const n of fontNames) {
    try {
      const missing = missingChars(await read(n), SPANISH_CHARS);
      if (missing === null) continue;
      fonts.push({ font: n, missing });
    } catch {}
  }

  return {
    base,
    gameDir,
    warnings,
    stats: { scripts: files.length, dialogueTotal, commonFiles: commonCount },
    dialogue,
    strings: pendingStrings,
    fonts,
    hasSpanish: allNames.some((n) => n.startsWith(tlPrefix)),
    forceFile: disk.has(FORCE_FILE),
    texts() {
      const out = [];
      const s = new Set();
      for (const d of this.dialogue) for (const n of blockOf(d.t)) if (typeof n.what === 'string' && !s.has(n.what)) s.add(n.what), out.push(n.what);
      for (const x of this.strings) if (!s.has(x.text)) s.add(x.text), out.push(x.text);
      return out;
    },
  };
}

/** Lee identificadores y "old" de un tl/spanish/*.rpy ya escrito. */
export function parseTlSource(src, ids, strings) {
  const re = new RegExp(`^translate\\s+${LANGUAGE}\\s+([\\w.]+)\\s*:`, 'gm');
  let m;
  while ((m = re.exec(src))) if (m[1] !== 'strings' && m[1] !== 'python' && m[1] !== 'style') ids.add(m[1]);
  const reOld = /^\s+old\s+("(?:\\.|[^\\"])*")\s*$/gm;
  while ((m = reOld.exec(src))) strings.add(unquote(m[1]));
}

function unquote(lit) {
  const body = lit.slice(1, -1);
  return body.replace(/\\(.)/g, (_, c) => ({ n: '\n', r: '\r', t: '\t', a: '\x07', b: '\b', f: '\f', v: '\v' })[c] ?? c);
}

/** translation_filename: nombre del archivo tl para un script. */
export function tlFileName(elided) {
  let f = elided;
  if (f.endsWith('_ren.py')) f = f.slice(0, -7) + '.rpy';
  if (f.endsWith('m')) f = f.slice(0, -1);
  return f;
}

/** Cadenas de código Python/pantallas guardadas en el AST (para .rpyc sin fuente). */
function codeStringsOf(stmts) {
  const out = [];
  const seen = new Set();
  const visit = (v) => {
    if (typeof v === 'string') {
      if (v.includes('_(') || v.includes('_p(')) out.push(v);
      return;
    }
    if (!v || typeof v !== 'object' || seen.has(v)) return;
    seen.add(v);
    if (v instanceof Uint8Array) return;
    if (v instanceof Map) {
      for (const x of v.values()) visit(x);
      return;
    }
    for (const [k, x] of Object.entries(v)) if (k !== 'next' && k !== 'after') visit(x);
  };
  visit(stmts);
  return out;
}

// ---------------------------------------------------------------------------
// Salida

/**
 * Arma el contenido nuevo de cada archivo tl: Map nombre -> texto a agregar.
 * `tr(texto)` devuelve la traducción de un texto.
 */
export function buildOutput(project, tr) {
  const out = new Map();
  const append = (file, text) => out.set(file, (out.get(file) ?? '') + text);

  for (const d of project.dialogue) append(d.tlFile, dialogueBlock(d.t, LANGUAGE, tr));

  const byFile = new Map();
  for (const s of project.strings) {
    if (!byFile.has(s.tlFile)) byFile.set(s.tlFile, []);
    byFile.get(s.tlFile).push(s);
  }
  for (const [file, list] of byFile) append(file, stringsBlock(LANGUAGE, list, tr));
  return out;
}

export const FORCE_FILE = 'zz_renpy_localizer_spanish.rpy';
export const FORCE_BODY =
  '﻿# Generado por Ren\'Py Localizer\n' +
  '# Hace que el juego inicie en español (game/tl/spanish).\n' +
  '# Borra este archivo (y su .rpyc) para volver al idioma original.\n' +
  '\n' +
  'init 1500 python:\n' +
  '    config.language = "spanish"\n';

// ---------------------------------------------------------------------------
// ¿La fuente tiene los caracteres del español?

export const SPANISH_CHARS = 'áéíóúñÁÉÍÓÚÑüÜ¿¡';

export function missingChars(data, chars) {
  if (!data || data.length < 12) return null;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const tag = String.fromCharCode(...data.subarray(0, 4));
  if (tag === 'ttcf' || tag === 'wOFF' || tag === 'wOF2') return null;

  const numTables = dv.getUint16(4);
  let cmap = -1;
  for (let i = 0; i < numTables; i++) {
    const r = 12 + 16 * i;
    if (String.fromCharCode(...data.subarray(r, r + 4)) === 'cmap') cmap = dv.getUint32(r + 8);
  }
  if (cmap < 0) return null;

  const wanted = [...chars].map((c) => c.codePointAt(0));
  const found = new Set();
  const n = dv.getUint16(cmap + 2);
  for (let i = 0; i < n; i++) {
    const st = cmap + dv.getUint32(cmap + 4 + 8 * i + 4);
    const fmt = dv.getUint16(st);
    if (fmt === 4) {
      const segx2 = dv.getUint16(st + 6);
      const seg = segx2 / 2;
      const ends = st + 14;
      const starts = st + 16 + segx2;
      const deltas = starts + segx2;
      const ros = deltas + segx2;
      for (const c of wanted) {
        for (let j = 0; j < seg; j++) {
          const s = dv.getUint16(starts + 2 * j);
          const e = dv.getUint16(ends + 2 * j);
          if (c < s || c > e) continue;
          const ro = dv.getUint16(ros + 2 * j);
          const delta = dv.getInt16(deltas + 2 * j);
          let g;
          if (ro === 0) g = (c + delta) & 0xffff;
          else {
            g = dv.getUint16(ros + 2 * j + ro + 2 * (c - s));
            if (g) g = (g + delta) & 0xffff;
          }
          if (g) found.add(c);
          break;
        }
      }
    } else if (fmt === 12) {
      const groups = dv.getUint32(st + 12);
      for (let k = 0; k < groups; k++) {
        const a = dv.getUint32(st + 16 + 12 * k);
        const b = dv.getUint32(st + 20 + 12 * k);
        const gid = dv.getUint32(st + 24 + 12 * k);
        for (const c of wanted) if (c >= a && c <= b && gid + (c - a) !== 0) found.add(c);
      }
    }
  }
  return [...chars].filter((c) => !found.has(c.codePointAt(0))).join('');
}
