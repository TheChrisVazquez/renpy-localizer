// Orquesta una traducción completa de un juego.

import { TranslationCache } from './cache.js';
import { cleanupArtifacts, runDriver, setForceSpanish, snapshotArtifacts } from './game.js';
import { finish, finishSegments, prepare, segmentsOf } from './textproc.js';
import { createTranslator } from './translator.js';

export const PHASES = [
  { id: 'collect', label: 'Extraer textos del juego' },
  { id: 'translate', label: 'Traducir con Google' },
  { id: 'apply', label: 'Escribir game/tl/spanish' },
  { id: 'verify', label: 'Verificar con Ren\'Py' },
];

export async function runJob(game, { apiKey, forceSpanish }, ui, signal) {
  const artifacts = snapshotArtifacts(game);
  const cache = new TranslationCache();
  const log = (m) => ui.log(m);
  const stats = {
    dialogue: 0,
    strings: 0,
    unique: 0,
    fromCache: 0,
    translated: 0,
    fallback: 0,
    unchanged: 0,
  };

  try {
    // 1. Extraer ---------------------------------------------------------
    ui.phase('collect', 'Arrancando Ren\'Py del juego para extraer los textos…');
    const col = await runDriver(game, 'collect', { signal, onLog: (l) => log('[ren\'py] ' + l) });

    for (const it of col.items) {
      if (it.kind === 'dialogue') stats.dialogue++;
      else stats.strings++;
    }
    log(`Ren'Py ${col.version}: ${stats.dialogue} diálogos y ${stats.strings} cadenas de interfaz pendientes.`);
    if (col.archived_sources) log(`Se leyeron ${col.archived_sources} scripts desde los archivos .rpa (sin extraerlos al juego).`);
    if (col.no_source?.length) {
      ui.warn(
        `Estos scripts no traen código fuente (.rpy), solo compilado: se traduce su diálogo, ` +
          `pero no los textos de menús/pantallas que contengan: ${col.no_source.join(', ')}`,
      );
    }
    for (const f of col.fonts ?? []) {
      if (f.used && f.missing) {
        ui.warn(`La fuente ${f.font} (usada por el juego) no tiene estos caracteres: ${f.missing} — se verían como cuadros.`);
      }
    }

    const texts = [...new Set(col.items.map((i) => i.text))];
    stats.unique = texts.length;
    const final = new Map();

    // 2. Traducir ----------------------------------------------------------
    ui.phase('translate', texts.length ? 'Preparando textos…' : 'No hay textos nuevos que traducir.');
    const pending = [];
    for (const text of texts) {
      const prep = prepare(text);
      if (prep.skip) {
        final.set(text, prep.text);
        stats.unchanged++;
      } else if (cache.has(text)) {
        final.set(text, cache.get(text));
        stats.fromCache++;
      } else {
        pending.push(prep);
      }
    }
    if (stats.fromCache) log(`${stats.fromCache} textos salen de la caché local (traducidos antes).`);
    if (stats.unchanged) log(`${stats.unchanged} textos no necesitan traducción (vacíos, solo símbolos o variables).`);

    let done = texts.length - pending.length;
    ui.progress(done, texts.length);

    if (pending.length) {
      const tr = createTranslator({ apiKey, signal, onWait: (m) => log(m) });
      ui.phase('translate', `Traduciendo ${pending.length} textos con Google (modo ${tr.mode})…`);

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
            } else {
              fallback.push(pending[i]);
            }
          });
          ui.progress(done, texts.length);
          await cache.save();
        },
      );

      if (fallback.length) {
        log(
          `${fallback.length} textos alteraron etiquetas/variables al traducirse completos; ` +
            'se traducen por tramos para conservar el formato exacto…',
        );
        const segs = [...new Set(fallback.flatMap(segmentsOf))];
        const segMap = new Map();
        await tr.translate(segs, async (idx, out) => {
          idx.forEach((i, k) => segMap.set(segs[i], out[k]));
        });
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
    }

    // 3. Escribir ----------------------------------------------------------
    let files = [];
    if (texts.length) {
      ui.phase('apply', 'Generando archivos de traducción con Ren\'Py…');
      const input = Object.fromEntries(texts.map((t) => [t, final.get(t)]));
      const app = await runDriver(game, 'apply', { input, signal, onLog: (l) => log('[ren\'py] ' + l) });
      files = app.files;
      if (app.untranslated) {
        ui.warn(`${app.untranslated} textos quedaron en inglés porque cambiaron entre pasos. Vuelve a ejecutar la traducción.`);
      }
      log(`Escritos ${files.length} archivos en game/tl/spanish.`);
    } else {
      ui.phase('apply', 'Nada que escribir: el juego ya estaba traducido.');
    }

    // 4. Verificar ---------------------------------------------------------
    ui.phase('verify', 'Cargando el juego con la traducción para verificarla…');
    const ver = await runDriver(game, 'verify', { signal, onLog: (l) => log('[ren\'py] ' + l) });
    const v = ver.verify;
    log(`Ren'Py cargó la traducción: ${v.says} diálogos y ${v.strings} cadenas en español.`);
    if (ver.items.length) ui.warn(`Quedan ${ver.items.length} textos sin traducir. Ejecuta la traducción de nuevo.`);
    for (const e of v.errors) ui.warn(`Error de formato en ${e.file}:${e.line}: ${e.error} — ${e.text}`);

    let force = null;
    if (game.gamedir) {
      force = await setForceSpanish(game, forceSpanish);
      if (force === 'created') log('El juego iniciará en español (game/zz_renpy_localizer_spanish.rpy).');
      if (force === 'removed') log('Se quitó el arranque forzado en español.');
    }

    const samples = pickSamples(texts, final);

    return {
      ok: v.errors.length === 0 && ver.items.length === 0,
      stats,
      files,
      verify: { says: v.says, strings: v.strings, errors: v.errors, remaining: ver.items.length },
      force,
      samples,
    };
  } finally {
    await cache.save().catch(() => {});
    await cleanupArtifacts(artifacts);
  }
}

function pickSamples(texts, final) {
  const changed = texts.filter((t) => final.get(t) && final.get(t) !== t && t.length > 12);
  const n = Math.min(12, changed.length);
  const out = [];
  for (let i = 0; i < n; i++) {
    const t = changed[Math.floor((i * changed.length) / n)];
    out.push({ en: t, es: final.get(t) });
  }
  return out;
}
