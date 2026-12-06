// Protección del texto de Ren'Py antes de mandarlo al traductor, y
// validación/reconstrucción al recibirlo.
//
// Ren'Py mezcla texto con:
//   {tag} {/tag} {w=0.2} {#comentario}   etiquetas de texto
//   [variable] [obj.attr!t]               interpolación
//   {{  [[                                llaves/corchetes literales
//   %s %(nombre)s %A %%                   formatos de Python / strftime
// Nada de eso puede cambiar al traducir, o el juego falla o se ve mal.

const OPEN = '⟦'; // ⟦
const CLOSE = '⟧'; // ⟧
const FMT_RE = /%(?:\([^)]*\))?[-#0+]*\d*(?:\.\d+)?[a-zA-Z%]/y;
const LETTER_RE = /[A-Za-z]/;

/**
 * Divide un texto de Ren'Py en partes de texto y "tokens" intocables.
 * Devuelve null si el texto tiene llaves/corchetes mal formados.
 */
export function tokenize(s) {
  const parts = [];
  let buf = '';
  const flush = () => {
    if (buf) parts.push({ t: 'text', v: buf });
    buf = '';
  };

  let i = 0;
  while (i < s.length) {
    const c = s[i];

    if (c === '{') {
      if (s[i + 1] === '{') {
        flush();
        parts.push({ t: 'esc', v: '{{' });
        i += 2;
        continue;
      }
      const j = s.indexOf('}', i + 1);
      if (j < 0) return null;
      const inner = s.slice(i + 1, j);
      if (inner.includes('{')) return null;
      flush();
      parts.push({ t: 'tag', v: s.slice(i, j + 1) });
      i = j + 1;
      continue;
    }

    if (c === '[') {
      if (s[i + 1] === '[') {
        flush();
        parts.push({ t: 'esc', v: '[[' });
        i += 2;
        continue;
      }
      let depth = 0;
      let j = i;
      for (; j < s.length; j++) {
        if (s[j] === '[') depth++;
        else if (s[j] === ']') {
          depth--;
          if (depth === 0) break;
        }
      }
      if (j >= s.length) return null;
      flush();
      parts.push({ t: 'interp', v: s.slice(i, j + 1) });
      i = j + 1;
      continue;
    }

    if (c === '%') {
      FMT_RE.lastIndex = i;
      const m = FMT_RE.exec(s);
      if (m) {
        flush();
        parts.push({ t: 'fmt', v: m[0] });
        i += m[0].length;
        continue;
      }
    }

    buf += c;
    i++;
  }
  flush();
  return parts;
}

const isToken = (p) => p.t !== 'text';
const hasLetters = (s) => LETTER_RE.test(s);

/**
 * Prepara un texto para traducir.
 * Resultado:
 *   { skip: true, text }            -> no se traduce (se deja igual)
 *   { skip: false, prefix, suffix, core, tokens, tagOrder, protectedText, ... }
 */
export function prepare(text) {
  if (text === '{#language name and font}') {
    return { skip: true, text: 'Español', reason: 'language-name' };
  }

  const parts = tokenize(text);
  if (!parts) return { skip: true, text, reason: 'malformed' };

  // Prefijo: etiquetas y espacios al inicio (se conservan tal cual).
  let start = 0;
  let prefix = '';
  while (start < parts.length) {
    const p = parts[start];
    if (p.t === 'tag' || p.t === 'esc') {
      prefix += p.v;
      start++;
    } else if (p.t === 'text' && !p.v.trim()) {
      prefix += p.v;
      start++;
    } else break;
  }

  let end = parts.length;
  let suffix = '';
  while (end > start) {
    const p = parts[end - 1];
    if (p.t === 'tag' || p.t === 'esc') {
      suffix = p.v + suffix;
      end--;
    } else if (p.t === 'text' && !p.v.trim()) {
      suffix = p.v + suffix;
      end--;
    } else break;
  }

  const core = parts.slice(start, end).map((p) => ({ ...p }));

  // Espacios al borde del núcleo.
  if (core.length && core[0].t === 'text') {
    const lead = core[0].v.match(/^\s*/)[0];
    prefix += lead;
    core[0].v = core[0].v.slice(lead.length);
  }
  if (core.length && core[core.length - 1].t === 'text') {
    const last = core[core.length - 1];
    const trail = last.v.match(/\s*$/)[0];
    suffix = trail + suffix;
    last.v = last.v.slice(0, last.v.length - trail.length);
  }

  const plain = core.filter((p) => p.t === 'text').map((p) => p.v).join('');
  if (!hasLetters(plain)) return { skip: true, text, reason: 'no-letters' };

  const tokens = [];
  const tagOrder = [];
  let protectedText = '';
  for (let i = 0; i < core.length; i++) {
    const p = core[i];
    if (p.t === 'text') {
      protectedText += p.v;
    } else {
      const k = tokens.length;
      // ¿Iba pegado al texto de al lado? (p. ej. "{b}we" o "word[x]")
      const prev = core[i - 1];
      const next = core[i + 1];
      tokens.push({
        ...p,
        glueBefore: Boolean(prev && (prev.t !== 'text' || /\S$/.test(prev.v))),
        glueAfter: Boolean(next && (next.t !== 'text' || /^\S/.test(next.v))),
      });
      if (p.t === 'tag') tagOrder.push(k);
      protectedText += OPEN + k + CLOSE;
    }
  }

  return {
    skip: false,
    text,
    prefix,
    suffix,
    core,
    tokens,
    tagOrder,
    protectedText,
    newlines: countNewlines(plain),
    hasFmt: core.some((p) => p.t === 'fmt'),
  };
}

function countNewlines(s) {
  let n = 0;
  for (const c of s) if (c === '\n') n++;
  return n;
}

/** Escapa lo que el traductor haya agregado y que Ren'Py interpretaría. */
function escapePlain(s, hasFmt) {
  let r = s.replace(/\{/g, '{{').replace(/\[/g, '[[');
  if (hasFmt) r = r.replace(/%/g, '%%');
  return r;
}

/**
 * Reconstruye el texto a partir de la traducción del texto protegido.
 * Devuelve { ok: true, text } o { ok: false, reason }.
 */
export function finish(prep, translated) {
  if (typeof translated !== 'string') return { ok: false, reason: 'sin respuesta' };

  let t = translated.replace(new RegExp(OPEN + '\\s*(\\d+)\\s*' + CLOSE, 'g'), OPEN + '$1' + CLOSE);
  t = t.trim();

  const pieces = t.split(new RegExp(OPEN + '(\\d+)' + CLOSE));
  // pieces: [texto, idx, texto, idx, ..., texto]
  const seen = new Array(prep.tokens.length).fill(0);
  const tagSeq = [];
  let plain = '';

  for (let i = 0; i < pieces.length; i++) {
    if (i % 2 === 1) {
      const k = Number(pieces[i]);
      if (!(k >= 0 && k < prep.tokens.length)) return { ok: false, reason: 'marcador desconocido' };
      seen[k]++;
      if (prep.tokens[k].t === 'tag') tagSeq.push(k);
    } else {
      if (pieces[i].includes(OPEN) || pieces[i].includes(CLOSE)) {
        return { ok: false, reason: 'marcador dañado' };
      }
      plain += pieces[i];
    }
  }

  if (seen.some((n) => n !== 1)) return { ok: false, reason: 'marcadores perdidos o duplicados' };
  if (tagSeq.join(',') !== prep.tagOrder.join(',')) return { ok: false, reason: 'etiquetas reordenadas' };
  if (countNewlines(plain) !== prep.newlines) return { ok: false, reason: 'saltos de línea alterados' };
  if (!plain.trim()) return { ok: false, reason: 'traducción vacía' };

  // Google suele meter espacios junto a los marcadores: se quitan si el
  // original no los tenía.
  let out = '';
  let glueNext = false;
  for (let i = 0; i < pieces.length; i++) {
    if (i % 2 === 1) {
      const tk = prep.tokens[Number(pieces[i])];
      if (tk.glueBefore) out = out.replace(/ +$/, '');
      out += tk.v;
      glueNext = tk.glueAfter;
    } else {
      let piece = pieces[i];
      if (glueNext) piece = piece.replace(/^ +/, '');
      out += escapePlain(latamFix(piece), prep.hasFmt);
      glueNext = false;
    }
  }

  return { ok: true, text: prep.prefix + out + prep.suffix };
}

/**
 * Plan B: traducir cada tramo de texto por separado (entre etiquetas y por
 * línea). La estructura queda garantizada; la calidad puede ser algo menor.
 * Devuelve la lista de fragmentos a traducir.
 */
export function segmentsOf(prep) {
  const segs = [];
  for (const p of prep.core) {
    if (p.t !== 'text') continue;
    for (const line of p.v.split('\n')) {
      const core = line.trim();
      if (core && hasLetters(core)) segs.push(core);
    }
  }
  return segs;
}

/** Ensambla el plan B. `map` traduce cada fragmento de segmentsOf(). */
export function finishSegments(prep, map) {
  let out = '';
  for (const p of prep.core) {
    if (p.t !== 'text') {
      out += p.v;
      continue;
    }
    out += p.v
      .split('\n')
      .map((line) => {
        const core = line.trim();
        if (!core || !hasLetters(core)) return line;
        const lead = line.match(/^\s*/)[0];
        const trail = line.match(/\s*$/)[0];
        let tr = map.get(core);
        if (typeof tr !== 'string' || !tr.trim()) tr = core;
        tr = tr.replace(/\s*\n\s*/g, ' ').trim();
        tr = tr.replace(new RegExp('[' + OPEN + CLOSE + ']', 'g'), '');
        return lead + escapePlain(latamFix(tr), prep.hasFmt) + trail;
      })
      .join('\n');
  }
  return prep.prefix + out + prep.suffix;
}

// ---------------------------------------------------------------------------
// Ajustes a español latinoamericano.
// Solo cambios inequívocos: "coger" es vulgar en buena parte de LatAm.
// ---------------------------------------------------------------------------

const LATAM_WORDS = [
  ['coger', 'tomar'], ['coge', 'toma'], ['coges', 'tomas'], ['cogemos', 'tomamos'],
  ['cogen', 'toman'], ['cogí', 'tomé'], ['cogiste', 'tomaste'], ['cogió', 'tomó'],
  ['cogimos', 'tomamos'], ['cogieron', 'tomaron'], ['cogido', 'tomado'], ['cogida', 'tomada'],
  ['cogidos', 'tomados'], ['cogidas', 'tomadas'], ['cogiendo', 'tomando'], ['cogeré', 'tomaré'],
  ['cogerás', 'tomarás'], ['cogerá', 'tomará'], ['cogeremos', 'tomaremos'], ['cogerán', 'tomarán'],
  ['cogería', 'tomaría'], ['cógelo', 'tómalo'], ['cógela', 'tómala'], ['cógelos', 'tómalos'],
  ['cógelas', 'tómalas'], ['cógeme', 'tómame'], ['cogerlo', 'tomarlo'], ['cogerla', 'tomarla'],
  ['cogerlos', 'tomarlos'], ['cogerlas', 'tomarlas'], ['cogerte', 'tomarte'], ['cogerme', 'tomarme'],
  ['zumo', 'jugo'], ['zumos', 'jugos'],
];

const LATAM_RE = new RegExp(
  '(?<![\\p{L}\\p{N}])(' + LATAM_WORDS.map(([a]) => a).join('|') + ')(?![\\p{L}\\p{N}])',
  'giu',
);
const LATAM_MAP = new Map(LATAM_WORDS);

function matchCase(src, rep) {
  if (src === src.toUpperCase() && src !== src.toLowerCase() && src.length > 1) return rep.toUpperCase();
  if (src[0] === src[0].toUpperCase() && src[0] !== src[0].toLowerCase()) {
    return rep[0].toUpperCase() + rep.slice(1);
  }
  return rep;
}

export function latamFix(s) {
  return s.replace(LATAM_RE, (m) => matchCase(m, LATAM_MAP.get(m.toLowerCase()) ?? m));
}

export const MARK = { OPEN, CLOSE };
