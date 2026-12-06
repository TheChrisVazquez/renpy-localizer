// Caché de traducciones (texto original -> traducción validada).
// Permite reanudar si Google corta a mitad de camino, y reutilizar
// traducciones entre versiones del mismo juego.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(HERE, '..', 'data');

export class TranslationCache {
  constructor(name = 'cache-en-es.json') {
    this.file = path.join(DATA_DIR, name);
    this.map = new Map();
    this.dirty = false;
    this.saving = Promise.resolve();
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const [k, v] of Object.entries(data.entries ?? {})) {
        if (typeof v === 'string') this.map.set(k, v);
      }
    } catch {}
  }

  get(k) {
    return this.map.get(k);
  }

  has(k) {
    return this.map.has(k);
  }

  set(k, v) {
    this.map.set(k, v);
    this.dirty = true;
  }

  save() {
    if (!this.dirty) return this.saving;
    this.dirty = false;
    const body = JSON.stringify({ version: 1, entries: Object.fromEntries(this.map) });
    this.saving = this.saving.then(async () => {
      await fsp.mkdir(DATA_DIR, { recursive: true });
      const tmp = this.file + '.tmp';
      await fsp.writeFile(tmp, body, 'utf8');
      await fsp.rename(tmp, this.file);
    });
    return this.saving;
  }
}
