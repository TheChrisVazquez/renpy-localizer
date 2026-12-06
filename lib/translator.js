// Clientes de Google Translate:
//  - gratuito (endpoint público translate.googleapis.com, sin clave)
//  - Cloud Translation API v2 con API key (más rápido y estable)

const FREE_URL = 'https://translate.googleapis.com/translate_a/t?client=gtx&dt=t';
const CLOUD_URL = 'https://translation.googleapis.com/language/translate/v2';

export class FatalTranslateError extends Error {}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('cancelado'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(signal.reason ?? new Error('cancelado'));
      },
      { once: true },
    );
  });

function decodeEntities(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

class HttpError extends Error {
  constructor(status, body) {
    super(`HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

async function freeRequest(texts, { source, target, signal }) {
  const url = `${FREE_URL}&sl=${encodeURIComponent(source)}&tl=${encodeURIComponent(target)}`;
  const body = texts.map((t) => 'q=' + encodeURIComponent(t)).join('&');
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body,
    signal: AbortSignal.any([signal, AbortSignal.timeout(60000)].filter(Boolean)),
  });
  const raw = await res.text();
  if (!res.ok) throw new HttpError(res.status, raw.slice(0, 300));

  let data = JSON.parse(raw);
  if (typeof data === 'string') data = [data];
  if (!Array.isArray(data)) throw new Error('respuesta inesperada del traductor');
  return data.map((d) => (Array.isArray(d) ? d[0] : d));
}

async function cloudRequest(texts, { source, target, apiKey, signal }) {
  const res = await fetch(`${CLOUD_URL}?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ q: texts, source, target, format: 'text' }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(60000)].filter(Boolean)),
  });
  const raw = await res.text();
  if (!res.ok) {
    let msg = raw.slice(0, 300);
    try {
      msg = JSON.parse(raw).error.message;
    } catch {}
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      throw new FatalTranslateError(`La API key fue rechazada por Google (${res.status}): ${msg}`);
    }
    throw new HttpError(res.status, msg);
  }
  const data = JSON.parse(raw);
  return data.data.translations.map((t) => t.translatedText);
}

/**
 * Crea un traductor. translate(texts[]) -> traducciones[] (mismo orden).
 */
export function createTranslator({ apiKey, source = 'en', target = 'es', signal, onWait } = {}) {
  const useKey = Boolean(apiKey && apiKey.trim());
  const opts = { source, target, apiKey: apiKey?.trim(), signal };
  const request = useKey ? cloudRequest : freeRequest;

  const limits = useKey
    ? { maxItems: 100, maxChars: 20000, concurrency: 6, pause: 0 }
    : { maxItems: 40, maxChars: 4500, concurrency: 2, pause: 250 };

  async function withRetry(texts) {
    const delays = [1000, 2000, 5000, 10000, 20000, 40000, 60000];
    for (let attempt = 0; ; attempt++) {
      try {
        const out = await request(texts, opts);
        if (out.length !== texts.length) {
          const err = new Error('cantidad de respuestas distinta');
          err.splitBatch = true;
          throw err;
        }
        return out.map((t, i) => {
          let s = typeof t === 'string' ? t : '';
          if (s.includes('&') && !texts[i].includes('&')) s = decodeEntities(s);
          return s;
        });
      } catch (e) {
        if (e instanceof FatalTranslateError || signal?.aborted) throw e;
        if (attempt >= delays.length) {
          const why = e.status === 429 ? 'Google está limitando las solicitudes (429)' : e.message;
          throw new FatalTranslateError(
            `No se pudo traducir tras varios intentos: ${why}. ` +
              'El progreso quedó guardado; vuelve a intentarlo en unos minutos' +
              (useKey ? '.' : ' o usa una API key.'),
          );
        }
        // Si un lote falla por su forma, probamos partirlo.
        const splittable =
          e.splitBatch || (e instanceof HttpError && [400, 413, 414].includes(e.status));
        if (texts.length > 1 && splittable) {
          const mid = Math.ceil(texts.length / 2);
          const a = await withRetry(texts.slice(0, mid));
          const b = await withRetry(texts.slice(mid));
          return a.concat(b);
        }
        const wait = delays[attempt];
        onWait?.(`Reintentando en ${Math.round(wait / 1000)} s (${e.message})`);
        await sleep(wait, signal);
      }
    }
  }

  function makeBatches(texts) {
    const batches = [];
    let cur = [];
    let chars = 0;
    texts.forEach((t, i) => {
      const len = t.length;
      if (cur.length && (cur.length >= limits.maxItems || chars + len > limits.maxChars)) {
        batches.push(cur);
        cur = [];
        chars = 0;
      }
      cur.push(i);
      chars += len;
    });
    if (cur.length) batches.push(cur);
    return batches;
  }

  /**
   * Traduce `texts`; llama a onBatch(indices, traducciones) cuando termina cada lote.
   */
  async function translate(texts, onBatch) {
    const result = new Array(texts.length);
    const batches = makeBatches(texts);
    let next = 0;

    async function worker() {
      while (next < batches.length) {
        if (signal?.aborted) throw signal.reason ?? new Error('cancelado');
        const idx = batches[next++];
        const out = await withRetry(idx.map((i) => texts[i]));
        idx.forEach((i, k) => (result[i] = out[k]));
        await onBatch?.(idx, out);
        if (limits.pause) await sleep(limits.pause, signal);
      }
    }

    await Promise.all(Array.from({ length: Math.min(limits.concurrency, batches.length) }, worker));
    return result;
  }

  return { translate, mode: useKey ? 'api-key' : 'gratuito' };
}
