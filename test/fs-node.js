// Adaptador de carpeta para Node (mismo contrato que el del navegador).
import fs from 'node:fs';
import path from 'node:path';

export function nodeDir(p) {
  return {
    name: path.basename(p),
    async list() {
      return fs.readdirSync(p, { withFileTypes: true }).map((e) => ({ name: e.name, kind: e.isDirectory() ? 'directory' : 'file' }));
    },
    async dir(name) {
      const q = path.join(p, name);
      return fs.existsSync(q) && fs.statSync(q).isDirectory() ? nodeDir(q) : null;
    },
    async file(name) {
      const q = path.join(p, name);
      if (!fs.existsSync(q)) return null;
      const size = fs.statSync(q).size;
      return {
        name,
        size,
        async read(offset, length) {
          const fd = fs.openSync(q, 'r');
          try {
            const b = Buffer.alloc(length);
            const n = fs.readSync(fd, b, 0, length, offset);
            return new Uint8Array(b.buffer, b.byteOffset, n);
          } finally {
            fs.closeSync(fd);
          }
        },
      };
    },
  };
}
