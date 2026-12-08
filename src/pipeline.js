// Flujo completo: textos pendientes -> Google -> archivos tl/spanish.
// Independiente del navegador: recibe adaptadores para escribir y para caché.

import { blockOf } from './renpy.js';
import { analyzeGame, buildOutput, FORCE_BODY, FORCE_FILE, LANGUAGE, parseTlSource } from './project.js';
import { finish, finishSegments, prepare, segmentsOf, tokenize } from './textproc.js';
import { createTranslator } from './translator.js';

/**
 * Traduce los textos pendientes del proyecto.
 * Devuelve { final: Map original->traducción, stats }.
 */
export async function translateProject(project, { apiKey, cache, signal, ui }) {
  const texts = project.texts();
  const final = new Map();
  const stats = { unique: texts.length, unchanged: 0, fromCache: 0, translated: 0, fallback: 0 };

  const pending = [];
  for (const text of texts) {
    const prep = prepare(text);
    if (prep.skip) {
      final.set(text, prep.text);
      stats.unchanged++;
    } else if (cache.has(text)) {
      final.set(text, cache.get(text));
      stats.fromCache++;
    } else pending.push(prep);
  }
  if (stats.fromCache) ui.log(`${stats.fromCache} textos salen de la caché (traducidos antes).`);
  if (stats.unchanged) ui.log(`${stats.unchanged} textos no necesitan traducción (solo símbolos, variables o etiquetas).`);

  let done = texts.length - pending.length;
  ui.progress(done, texts.length);
  if (!pending.length) return { final, stats };

  const tr = createTranslator({ apiKey, signal, onWait: (m) => ui.log(m) });
  ui.log(`Traduciendo ${pending.length} textos con Google (modo ${tr.mode})…`);

  const fallback = [];
  await tr.translate(
    pending.map((p) => p.protectedText),
    async (idx, out) => {
      idx.forEach((i, k) => {
        const r = finish(pending[i], out[k]);
        if (r.ok) {
          final.set(pending[i].text, r.text);
          cache.set(pending[i].text, r.text);
          stats.translated++;
          done++;
        } else fallback.push(pending[i]);
      });
      ui.progress(done, texts.length);
      await cache.save();
    },
  );

  if (fallback.length) {
    ui.log(`${fallback.length} textos alteraban etiquetas o variables; se traducen por tramos para conservar el formato exacto…`);
    const segs = [...new Set(fallback.flatMap(segmentsOf))];
    const segMap = new Map();
    await tr.translate(segs, async (idx, out) => idx.forEach((i, k) => segMap.set(segs[i], out[k])));
    for (const prep of fallback) {
      const t = finishSegments(prep, segMap);
      final.set(prep.text, t);
      cache.set(prep.text, t);
      stats.fallback++;
      done++;
    }
    ui.progress(done, texts.length);
    await cache.save();
  }
  return { final, stats };
}

/** Firma estructural: etiquetas en orden + variables/formatos (sin orden). */
function structure(s) {
  const parts = tokenize(s);
  if (!parts) return null;
  const tags = parts.filter((p) => p.t === 'tag').map((p) => p.v);
  const other = parts.filter((p) => p.t === 'interp' || (p.t === 'fmt' && p.v !== '%%')).map((p) => p.v).sort();
  return tags.join('') + '|' + other.join('');
}

/** Comprueba que cada traducción conserve etiquetas y variables del original. */
export function checkTranslations(final) {
  const errors = [];
  for (const [src, dst] of final) {
    if (typeof dst !== 'string') {
      errors.push({ text: src, error: 'sin traducción' });
      continue;
    }
    const a = structure(src);
    if (a === null) continue; // el original ya venía mal formado: se dejó igual
    if (a !== structure(dst)) errors.push({ text: src, translated: dst, error: 'etiquetas o variables distintas' });
  }
  return errors;
}

/**
 * Escribe los archivos. `writer` (rutas relativas a la carpeta game):
 *   readText(rel) -> string | null
 *   writeText(rel, text)
 *   remove(rel)
 */
export async function writeOutput(project, final, writer, { forceSpanish }) {
  const tr = (s) => {
    const t = final.get(s);
    if (typeof t !== 'string') throw new Error('Falta la traducción de: ' + s);
    return t;
  };
  const out = buildOutput(project, tr);
  const written = [];
  // Lo que había antes de lo agregado, para poder reescribir al editar.
  const prefixes = new Map();

  for (const [file, text] of out) {
    const rel = `tl/${LANGUAGE}/${file}`;
    const prev = await writer.readText(rel);
    // Igual que Ren'Py: BOM al crear; un salto de línea antes de lo agregado.
    const prefix = prev === null ? '﻿\n' : prev + (prev.endsWith('\n') ? '' : '\n') + '\n';
    prefixes.set(rel, { prefix, body: prefix + text });
    await writer.writeText(rel, prefix + text);
    written.push(rel);
  }

  let force = 'unchanged';
  if (forceSpanish) {
    await writer.writeText(FORCE_FILE, FORCE_BODY);
    force = 'created';
  } else {
    const prev = await writer.readText(FORCE_FILE);
    if (prev !== null && prev.includes("Ren'Py Localizer")) {
      await writer.remove(FORCE_FILE);
      await writer.remove(FORCE_FILE + 'c');
      force = 'removed';
    }
  }
  return { written, force, prefixes };
}

/** ¿La traducción `dst` conserva etiquetas y variables de `src`? */
export function sameStructure(src, dst) {
  const a = structure(src);
  return a === null || a === structure(dst);
}

/**
 * Reescribe los archivos de esta pasada con las traducciones de `final`
 * (tras editar alguna). Solo toca los archivos que cambian.
 */
export async function rewriteOutput(project, final, writer, prefixes) {
  const out = buildOutput(project, (s) => final.get(s));
  const changed = [];
  for (const [file, text] of out) {
    const rel = `tl/${LANGUAGE}/${file}`;
    const p = prefixes.get(rel);
    if (!p || p.body === p.prefix + text) continue;
    await writer.writeText(rel, p.prefix + text);
    p.body = p.prefix + text;
    changed.push(rel);
  }
  return changed;
}

/** Relee los tl escritos y confirma que no quede nada pendiente. */
export async function verifyWritten(project, writer, written) {
  const ids = new Set();
  const olds = new Set();
  for (const rel of written) parseTlSource((await writer.readText(rel)) ?? '', ids, olds);
  const missingDialogue = project.dialogue.filter((d) => !ids.has(String(d.t.identifier).replace(/\./g, '_'))).length;
  const missingStrings = project.strings.filter((s) => !olds.has(s.text)).length;
  return { missingDialogue, missingStrings };
}

/** Todo junto. */
export async function runAll(root, { apiKey, forceSpanish, cache, writer, signal, ui, project = null }) {
  ui.phase('analyze', 'Analizando el juego…');
  project ??= await analyzeGame(root, (m) => ui.log(m));
  for (const w of project.warnings) ui.warn(w);
  for (const f of project.fonts) if (f.missing) ui.warn(`La fuente ${f.font} no tiene: ${f.missing} (esos caracteres se verían como cuadros si el juego la usa).`);

  const dialogueLines = project.dialogue.reduce((n, d) => n + blockOf(d.t).filter((x) => typeof x.what === 'string').length, 0);
  ui.log(`Pendiente: ${dialogueLines} líneas de diálogo y ${project.strings.length} textos de interfaz/menús.`);

  ui.phase('translate', 'Traduciendo…');
  const { final, stats } = await translateProject(project, { apiKey, cache, signal, ui });

  const errors = checkTranslations(final);
  if (errors.length) {
    throw new Error(`${errors.length} traducciones no conservaron el formato; no se escribió nada.\n` + errors.slice(0, 5).map((e) => '• ' + e.text).join('\n'));
  }

  ui.phase('write', 'Escribiendo game/tl/spanish…');
  if (signal?.aborted) throw signal.reason ?? new Error('Cancelado');
  const { written, force, prefixes } = await writeOutput(project, final, writer, { forceSpanish });

  ui.phase('verify', 'Verificando lo escrito…');
  const v = writer.canRead ? await verifyWritten(project, writer, written) : null;
  if (v && (v.missingDialogue || v.missingStrings)) {
    ui.warn(`Faltan ${v.missingDialogue} diálogos y ${v.missingStrings} textos en los archivos escritos.`);
  }

  const samples = [];
  const changed = [...final].filter(([a, b]) => a !== b && a.length > 12);
  for (let i = 0; i < Math.min(12, changed.length); i++) {
    const [en, es] = changed[Math.floor((i * changed.length) / Math.min(12, changed.length))];
    samples.push({ en, es });
  }

  return {
    ok: !v || (!v.missingDialogue && !v.missingStrings),
    stats: { ...stats, dialogue: dialogueLines, strings: project.strings.length },
    written,
    force,
    verify: v,
    samples,
    // Para el editor de traducciones.
    project,
    final,
    prefixes,
    order: project.texts(),
  };
}
