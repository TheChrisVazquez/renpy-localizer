// Reproduce lo que hace Ren'Py al generar traducciones (renpy/translation):
// código canónico de los diálogos, bloques "translate", identificadores y
// formato de los archivos tl/<idioma>/*.rpy.

import { md5Hex } from './md5.js';

const cls = (n) => (n && typeof n === 'object' && n.__class__) || '';
const isA = (n, name) => cls(n).endsWith('.' + name);
const isSay = (n) => isA(n, 'Say') || isA(n, 'TranslateSay');

// ---------------------------------------------------------------------------
// Código canónico (Say.get_code, UserStatement.get_code)

/** renpy.translation.encode_say_string */
export function encodeSayString(s) {
  s = s.replace(/\\/g, '\\\\');
  s = s.replace(/\n/g, '\\n');
  s = s.replace(/"/g, '\\"');
  s = s.replace(/(?<= ) /g, '\\ ');
  return '"' + s + '"';
}

/** renpy.translation.quote_unicode */
export function quoteUnicode(s) {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\x07/g, '\\a')
    .replace(/\x08/g, '\\b')
    .replace(/\f/g, '\\f')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
    .replace(/\v/g, '\\v');
}

function argumentsCode(a) {
  let args = (a.arguments ?? []).map((x) => [...x]);
  let starred = new Set(a.starred_indexes ?? []);
  let dstarred = new Set(a.doublestarred_indexes ?? []);

  // ArgumentInfo antiguo (extrapos / extrakw).
  if (a.starred_indexes === undefined && (a.extrapos || a.extrakw)) {
    const length = args.length + (a.extrapos ? 1 : 0) + (a.extrakw ? 1 : 0);
    if (a.extrapos) {
      starred = new Set([length - 1]);
      args.push([null, a.extrapos]);
    }
    if (a.extrakw) {
      dstarred = new Set([length - 1]);
      args.push([null, a.extrakw]);
    }
    if (a.extrapos && a.extrakw) starred = new Set([length - 2]);
  }

  const l = args.map(([kw, expr], i) => {
    if (starred.has(i)) return '*' + expr;
    if (dstarred.has(i)) return '**' + expr;
    if (kw !== null && kw !== undefined) return `${kw}=${expr}`;
    return expr;
  });
  return '(' + l.join(', ') + ')';
}

export function sayCode(n, filter) {
  const rv = [];
  if (n.who) rv.push(n.who);
  if (n.attributes !== null && n.attributes !== undefined) rv.push(...n.attributes);
  if (n.temporary_attributes && n.temporary_attributes.length) {
    rv.push('@');
    rv.push(...n.temporary_attributes);
  }
  let what = n.what;
  if (filter) what = filter(what);
  rv.push(encodeSayString(what));
  if (n.interact === false) rv.push('nointeract');
  if (n.identifier && n.explicit_identifier) {
    rv.push('id');
    rv.push(n.identifier);
  }
  if (n.arguments) rv.push(argumentsCode(n.arguments));
  if (n.with_) {
    rv.push('with');
    rv.push(n.with_);
  }
  return rv.join(' ');
}

export function nodeCode(n, filter) {
  if (isSay(n)) return sayCode(n, filter);
  if (isA(n, 'UserStatement')) return n.line;
  throw new Error('Sentencia no traducible: ' + cls(n));
}

// ---------------------------------------------------------------------------
// Recorrido del AST (equivalente a get_children)

function childBlocks(n) {
  const out = [];
  const c = cls(n);
  if (Array.isArray(n.block)) out.push(n.block);
  if (Array.isArray(n.code_block)) out.push(n.code_block);
  if (Array.isArray(n.subparses)) for (const sp of n.subparses) if (sp && Array.isArray(sp.block)) out.push(sp.block);
  if (c.endsWith('.If') && Array.isArray(n.entries)) for (const e of n.entries) if (Array.isArray(e?.[1])) out.push(e[1]);
  if (c.endsWith('.Menu') && Array.isArray(n.items)) for (const it of n.items) if (Array.isArray(it?.[2])) out.push(it[2]);
  return out;
}

/** Todas las sentencias en el orden de get_children. */
export function collapse(stmts, out = []) {
  for (const n of stmts) {
    if (!n || typeof n !== 'object') continue;
    out.push(n);
    for (const b of childBlocks(n)) collapse(b, out);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reestructuración (solo para .rpyc antiguos sin ranura 2)

const RESTRUCTURE = ['Init', 'Label', 'Menu', 'While', 'If', 'UserStatement', 'TranslateBlock', 'TranslateEarlyBlock'];
const enc = new TextEncoder();

export function restructure(stmts, globalIds) {
  const st = { label: null, alternate: null, identifiers: new Set(), pre: new Set() };

  for (const i of collapse(stmts)) {
    if (isA(i, 'Say') && i.identifier !== undefined && i.identifier !== null) st.pre.add(i.identifier);
  }

  const idExists = (id) => st.identifiers.has(id) || globalIds.has(id);

  const unique = (label, digest) => {
    const base = label === null ? digest : label.replace(/\./g, '_') + '_' + digest;
    let i = 0;
    let suffix = '';
    for (;;) {
      const id = base + suffix;
      if (!idExists(id) && !st.pre.has(id)) return id;
      i++;
      suffix = '_' + i;
    }
  };

  const createTranslate = (block) => {
    let bytes = [];
    for (const n of block) bytes.push(...enc.encode(nodeCode(n) + '\r\n'));
    const digest = md5Hex(Uint8Array.from(bytes)).slice(0, 8);
    let identifier = unique(st.label, digest);

    let idIdentifier = null;
    for (const n of block) if (isSay(n) && n.identifier !== undefined && n.identifier !== null) idIdentifier = n.identifier;

    let alternate = null;
    if (st.alternate !== null) {
      alternate = unique(st.alternate, digest);
      identifier = idIdentifier || identifier;
    } else if (idIdentifier !== null) {
      alternate = identifier;
      identifier = idIdentifier;
    }

    st.identifiers.add(identifier);
    if (alternate !== null) st.identifiers.add(alternate);

    return {
      __class__: 'renpy.ast.Translate',
      identifier,
      alternate,
      language: null,
      block,
      filename: block[0].filename,
      linenumber: block[0].linenumber,
    };
  };

  const callback = (children) => {
    const out = [];
    let group = [];
    for (const i of children) {
      if (isA(i, 'Label') && !i.hide) {
        if (String(i.name).startsWith('_')) st.alternate = i.name;
        else {
          st.label = i.name;
          st.alternate = null;
        }
      }
      if (!isA(i, 'Translate')) {
        if (RESTRUCTURE.some((r) => isA(i, r))) for (const b of childBlocks(i)) callback(b);
      }
      if (isA(i, 'Say')) {
        group.push(i);
        out.push(createTranslate(group));
        group = [];
      } else if (i.translatable === true) {
        group.push(i);
      } else {
        if (group.length) {
          out.push(createTranslate(group));
          group = [];
        }
        out.push(i);
      }
    }
    if (group.length) out.push(createTranslate(group));
    children.splice(0, children.length, ...out);
  };

  callback(stmts);
  return stmts;
}

// ---------------------------------------------------------------------------
// Lo que Ren'Py toma de cada archivo (take_translates)

/**
 * Devuelve {
 *   translates: [nodo Translate/TranslateSay con language None],
 *   menuStrings: [{ line, text }],
 *   langIds: Map idioma -> Set(identificadores),
 *   langStrings: Map idioma -> Set(textos old),
 * }
 */
export function takeTranslates(stmts) {
  const translates = [];
  const menuStrings = [];
  const langIds = new Map();
  const langStrings = new Map();
  const add = (map, lang, v) => {
    if (!map.has(lang)) map.set(lang, new Set());
    map.get(lang).add(v);
  };

  for (const n of collapse(stmts)) {
    if (isA(n, 'Menu')) {
      for (const it of n.items ?? []) {
        let s = it?.[0];
        if (typeof s !== 'string') continue;
        s = s.replace(/%%/g, '%'); // config.old_substitutions (True por defecto)
        menuStrings.push({ line: n.linenumber, text: s });
      }
    } else if (isA(n, 'Translate') || isA(n, 'TranslateSay')) {
      if (n.language === null || n.language === undefined) translates.push(n);
      else {
        add(langIds, n.language, n.identifier);
      }
    } else if (isA(n, 'TranslateString')) {
      if (n.language !== null && n.language !== undefined) add(langStrings, n.language, n.old);
    }
  }
  return { translates, menuStrings, langIds, langStrings };
}

export function blockOf(t) {
  return isA(t, 'TranslateSay') ? [t] : t.block ?? [];
}

export function isEmptyExtend(t) {
  return blockOf(t).every((n) => nodeCode(n) === 'extend ""');
}

// ---------------------------------------------------------------------------
// Escritura de archivos tl (mismo formato que renpy/translation/generation.py)

/** Bloque de diálogo traducido. `tr(texto)` devuelve la traducción. */
export function dialogueBlock(t, language, tr) {
  const block = blockOf(t);
  let s = `# ${t.filename}:${t.linenumber}\n`;
  s += `translate ${language} ${String(t.identifier).replace(/\./g, '_')}:\n\n`;
  for (const n of block) s += '    # ' + nodeCode(n) + '\n';
  for (const n of block) s += '    ' + nodeCode(n, tr) + '\n';
  return s + '\n';
}

export function stringsBlock(language, list, tr) {
  let s = `translate ${language} strings:\n\n`;
  for (const x of list) {
    s += `    # ${x.where}:${x.line}\n`;
    s += `    old "${quoteUnicode(x.text)}"\n`;
    s += `    new "${quoteUnicode(tr(x.text))}"\n\n`;
  }
  return s;
}
