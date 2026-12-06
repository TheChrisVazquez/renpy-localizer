// zlib, archivos .rpa y lectura de .rpyc.

import { unpickle } from './pickle.js';

/** Descomprime datos zlib (Uint8Array -> Uint8Array). */
export async function inflate(data) {
  const ds = new DecompressionStream('deflate');
  const stream = new Blob([data]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const latin1Bytes = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
const utf8Strict = new TextDecoder('utf-8', { fatal: true });

function fixName(k) {
  if (k instanceof Uint8Array) return new TextDecoder().decode(k);
  // En Python 2 los nombres venían como bytes (los leemos como latin-1).
  if (/[\u0080-ÿ]/.test(k) && !/[^\u0000-ÿ]/.test(k)) {
    try {
      return utf8Strict.decode(latin1Bytes(k));
    } catch {}
  }
  return k;
}

/**
 * Lee el índice de un .rpa.
 * `file` debe tener size y read(offset, length) -> Promise<Uint8Array>.
 * Devuelve Map nombre -> [{ offset, length, prefix }].
 */
export async function readRpaIndex(file) {
  const head = new TextDecoder('latin1').decode(await file.read(0, Math.min(64, file.size)));
  const first = head.split('\n')[0];
  const parts = first.trim().split(/\s+/);

  let offset;
  let key = 0;
  if (parts[0] === 'RPA-3.0' && parts.length >= 3) {
    offset = parseInt(parts[1], 16);
    key = parseInt(parts[2], 16);
  } else if (parts[0] === 'RPA-2.0' && parts.length >= 2) {
    offset = parseInt(parts[1], 16);
  } else {
    throw new Error(`formato de archivo no soportado (${parts[0] || 'desconocido'})`);
  }

  const raw = await file.read(offset, file.size - offset);
  const index = unpickle(await inflate(raw));
  const out = new Map();

  for (const [k, list] of index) {
    const name = fixName(k).replace(/\\/g, '/');
    if (!list || !list.length) continue;
    const parts = list.map((e) => {
      let prefix = e[2] ?? '';
      if (typeof prefix === 'string') prefix = latin1Bytes(prefix);
      return {
        offset: Number(BigInt(e[0]) ^ BigInt(key)),
        length: Number(BigInt(e[1]) ^ BigInt(key)),
        prefix,
      };
    });
    out.set(name, parts);
  }
  return out;
}

/** Lee un archivo de dentro de un .rpa (prefijo + datos, como Ren'Py). */
export async function readFromRpa(file, parts) {
  const chunks = [];
  for (const p of parts) {
    if (p.prefix?.length) chunks.push(p.prefix);
    chunks.push(await file.read(p.offset, p.length));
  }
  if (chunks.length === 1) return chunks[0];
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

/**
 * Lee un .rpyc. Devuelve { stmts, slot } usando la ranura 2 (ya con los
 * bloques de traducción que Ren'Py usa al cargar) o la 1 si no hay 2.
 */
export async function readRpyc(bytes, { forceSlot1 = false } = {}) {
  const header = new TextDecoder('latin1').decode(bytes.subarray(0, 10));
  let data;
  let slot = 1;

  if (header === 'RENPY RPC2') {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const slots = new Map();
    for (let pos = 10; pos + 12 <= bytes.length; pos += 12) {
      const s = dv.getUint32(pos, true);
      const start = dv.getUint32(pos + 4, true);
      const len = dv.getUint32(pos + 8, true);
      if (s === 0) break;
      slots.set(s, [start, len]);
    }
    slot = slots.has(2) && !forceSlot1 ? 2 : 1;
    const [start, len] = slots.get(slot) ?? [];
    if (start === undefined) throw new Error('rpyc sin datos');
    data = await inflate(bytes.subarray(start, start + len));
  } else {
    data = await inflate(bytes);
  }

  const root = unpickle(data);
  // (data, stmts)
  const stmts = Array.isArray(root) ? root[1] : null;
  if (!Array.isArray(stmts)) throw new Error('rpyc con formato desconocido');
  return { stmts, slot };
}
