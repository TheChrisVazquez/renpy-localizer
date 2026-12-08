import assert from 'node:assert/strict';
import test from 'node:test';
import { rewriteOutput, sameStructure, writeOutput } from '../src/pipeline.js';

// Proyecto mínimo: solo cadenas (old/new) en dos archivos.
const project = {
  dialogue: [],
  strings: [
    { text: 'Start', tlFile: 'common.rpy', line: 1 },
    { text: 'Hello {b}[name]{/b}', tlFile: 'script.rpy', line: 2 },
  ],
};

function memWriter(initial = {}) {
  const files = new Map(Object.entries(initial));
  const writes = [];
  return {
    files,
    writes,
    canRead: true,
    readText: async (rel) => files.get(rel) ?? null,
    writeText: async (rel, text) => (files.set(rel, text), writes.push(rel)),
    remove: async (rel) => files.delete(rel),
  };
}

test('corregir una traducción reescribe solo su archivo y respeta lo previo', async () => {
  const w = memWriter({ 'tl/spanish/script.rpy': 'translate spanish strings:\n    # antiguo\n' });
  const final = new Map([
    ['Start', 'Comenzar'],
    ['Hello {b}[name]{/b}', 'Hola {b}[name]{/b}'],
  ]);
  const { prefixes } = await writeOutput(project, final, w, { forceSpanish: false });

  final.set('Hello {b}[name]{/b}', 'Buenas, "{b}[name]{/b}"');
  w.writes.length = 0;
  const changed = await rewriteOutput(project, final, w, prefixes);
  assert.deepEqual(changed, ['tl/spanish/script.rpy']);
  const body = w.files.get('tl/spanish/script.rpy');
  assert.ok(body.startsWith('translate spanish strings:\n    # antiguo\n\n'));
  assert.ok(body.includes('new "Buenas, \\"{b}[name]{/b}\\""'));
  assert.ok(!body.includes('Hola'));
  assert.ok(w.files.get('tl/spanish/common.rpy').startsWith('\ufeff\n'));

  // Sin cambios no se escribe nada.
  assert.deepEqual(await rewriteOutput(project, final, w, prefixes), []);
});

test('sameStructure exige las mismas etiquetas y variables', () => {
  assert.ok(sameStructure('Hi {b}[n]{/b}', 'Hola {b}[n]{/b}'));
  assert.ok(!sameStructure('Hi {b}[n]{/b}', 'Hola [n]'));
  assert.ok(!sameStructure('Hi [n]', 'Hola [nombre]'));
});
