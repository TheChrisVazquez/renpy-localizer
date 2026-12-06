// Adaptadores para el navegador: carpetas (File System Access API o
// <input webkitdirectory>), escritura, ZIP y caché en localStorage.

const fileAdapter = (f) => ({
  name: f.name,
  size: f.size,
  async read(offset, length) {
    return new Uint8Array(await f.slice(offset, offset + length).arrayBuffer());
  },
  text: () => f.text(),
});

/** Carpeta real con permiso de escritura (Chrome / Edge). */
export function handleDir(handle) {
  return {
    name: handle.name,
    handle,
    async list() {
      const out = [];
      for await (const [name, h] of handle.entries()) out.push({ name, kind: h.kind });
      return out;
    },
    async dir(name) {
      try {
        return handleDir(await handle.getDirectoryHandle(name));
      } catch {
        return null;
      }
    },
    async file(name) {
      try {
        return fileAdapter(await (await handle.getFileHandle(name)).getFile());
      } catch {
        return null;
      }
    },
  };
}

/** Escritura dentro de la carpeta game (FileSystemDirectoryHandle). */
export function handleWriter(gameHandle) {
  const split = (rel) => rel.split('/').filter(Boolean);
  const parent = async (parts, create) => {
    let d = gameHandle;
    for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p, { create });
    return d;
  };
  return {
    canRead: true,
    async readText(rel) {
      try {
        const parts = split(rel);
        const d = await parent(parts, false);
        return await (await (await d.getFileHandle(parts.at(-1))).getFile()).text();
      } catch {
        return null;
      }
    },
    async writeText(rel, text) {
      const parts = split(rel);
      const d = await parent(parts, true);
      const fh = await d.getFileHandle(parts.at(-1), { create: true });
      const w = await fh.createWritable();
      await w.write(new Blob([text], { type: 'text/plain;charset=utf-8' }));
      await w.close();
    },
    async remove(rel) {
      try {
        const parts = split(rel);
        const d = await parent(parts, false);
        await d.removeEntry(parts.at(-1));
      } catch {}
    },
  };
}

/** Carpeta virtual a partir de <input type="file" webkitdirectory>. */
export function fileListDir(fileList) {
  const root = { dirs: new Map(), files: new Map() };
  let top = null;
  for (const f of fileList) {
    const parts = (f.webkitRelativePath || f.name).split('/');
    top ??= parts[0];
    let node = root;
    for (const p of parts.slice(1, -1)) {
      if (!node.dirs.has(p)) node.dirs.set(p, { dirs: new Map(), files: new Map() });
      node = node.dirs.get(p);
    }
    node.files.set(parts.at(-1), f);
  }
  const wrap = (node, name) => ({
    name,
    node,
    async list() {
      return [
        ...[...node.dirs.keys()].map((n) => ({ name: n, kind: 'directory' })),
        ...[...node.files.keys()].map((n) => ({ name: n, kind: 'file' })),
      ];
    },
    async dir(n) {
      return node.dirs.has(n) ? wrap(node.dirs.get(n), n) : null;
    },
    async file(n) {
      return node.files.has(n) ? fileAdapter(node.files.get(n)) : null;
    },
  });
  return wrap(root, top ?? '');
}

/** Escritura en memoria (para descargar como ZIP). `gameDir` es de solo lectura. */
export function zipWriter(gameDir) {
  const mem = new Map();
  const removed = new Set();
  const find = async (rel) => {
    const parts = rel.split('/');
    let d = gameDir;
    for (const p of parts.slice(0, -1)) {
      d = d && (await d.dir(p));
    }
    return d ? d.file(parts.at(-1)) : null;
  };
  return {
    canRead: true,
    files: mem,
    removed,
    async readText(rel) {
      if (mem.has(rel)) return mem.get(rel);
      if (removed.has(rel)) return null;
      const f = await find(rel);
      return f ? new TextDecoder().decode(await f.read(0, f.size)) : null;
    },
    async writeText(rel, text) {
      mem.set(rel, text);
    },
    async remove(rel) {
      mem.delete(rel);
      removed.add(rel);
    },
  };
}

// ---------------------------------------------------------------------------
// ZIP sin compresión

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** files: [{ name, text }] -> Blob */
export function makeZip(files) {
  const enc = new TextEncoder();
  const chunks = [];
  const central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();

  for (const f of files) {
    const name = enc.encode(f.name);
    const data = enc.encode(f.text);
    const crc = crc32(data);

    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // nombres UTF-8
    local.setUint16(8, 0, true);
    local.setUint16(10, dosTime, true);
    local.setUint16(12, dosDate, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, name.length, true);
    local.setUint16(28, 0, true);
    chunks.push(local.buffer, name, data);

    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true);
    cd.setUint16(6, 20, true);
    cd.setUint16(8, 0x0800, true);
    cd.setUint16(10, 0, true);
    cd.setUint16(12, dosTime, true);
    cd.setUint16(14, dosDate, true);
    cd.setUint32(16, crc, true);
    cd.setUint32(20, data.length, true);
    cd.setUint32(24, data.length, true);
    cd.setUint16(28, name.length, true);
    cd.setUint32(42, offset, true);
    central.push(cd.buffer, name);

    offset += 30 + name.length + data.length;
  }

  const cdSize = central.reduce((n, c) => n + (c.byteLength ?? c.length), 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...chunks, ...central, end.buffer], { type: 'application/zip' });
}

// ---------------------------------------------------------------------------
// Caché de traducciones en el navegador

export function localCache(key = 'renpy-localizer:en-es') {
  let map = new Map();
  try {
    map = new Map(Object.entries(JSON.parse(localStorage.getItem(key) || '{}')));
  } catch {}
  let dirty = false;
  return {
    has: (k) => map.has(k),
    get: (k) => map.get(k),
    set(k, v) {
      map.set(k, v);
      dirty = true;
    },
    async save() {
      if (!dirty) return;
      dirty = false;
      try {
        localStorage.setItem(key, JSON.stringify(Object.fromEntries(map)));
      } catch {
        // Sin espacio: la caché es opcional.
      }
    },
    size: () => map.size,
    clear() {
      map = new Map();
      try {
        localStorage.removeItem(key);
      } catch {}
    },
  };
}
