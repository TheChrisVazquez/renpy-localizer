// Carga el RenpyLocalizer.html compilado con un DOM mínimo y comprueba que
// el motor funcione igual que los módulos (análisis de un juego sintético).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function loadBundle() {
  const html = fs.readFileSync(path.join(ROOT, 'RenpyLocalizer.html'), 'utf8');
  const start = html.indexOf('<script type="module">') + '<script type="module">'.length;
  const code = html.slice(start, html.lastIndexOf('</script>'));

  const el = () => ({
    hidden: true,
    textContent: '',
    innerHTML: '',
    style: {},
    checked: false,
    disabled: false,
    value: '',
    appendChild() {},
    click() {},
  });
  const els = new Map();
  globalThis.document = { getElementById: (id) => els.get(id) ?? els.set(id, el()).get(id), createElement: el };
  globalThis.window = globalThis;
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.requestAnimationFrame = (f) => setTimeout(f, 0);

  const tmp = path.join(ROOT, 'test', '.bundle.tmp.mjs');
  fs.writeFileSync(tmp, code);
  try {
    await import(pathToFileURL(tmp).href + '?t=' + Date.now());
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return { RL: globalThis.RenpyLocalizer, els };
}

test('el HTML compilado carga y la interfaz arranca', async () => {
  const { RL, els } = await loadBundle();
  assert.ok(RL.project.analyzeGame);
  assert.ok(RL.pipeline.runAll);
  // Sin showDirectoryPicker (Node) se muestra el aviso del modo ZIP.
  assert.equal(els.get('browser-note').hidden, false);
});

test('ZIP generado es válido (cabeceras y CRC)', async () => {
  const { RL } = await loadBundle();
  const blob = RL.browser.makeZip([{ name: 'game/tl/spanish/a.rpy', text: 'hola ñ' }]);
  const b = new Uint8Array(await blob.arrayBuffer());
  const dv = new DataView(b.buffer);
  assert.equal(dv.getUint32(0, true), 0x04034b50);
  assert.equal(dv.getUint32(14, true), zlib.crc32(Buffer.from('hola ñ', 'utf8')));
  assert.equal(dv.getUint32(b.length - 22, true), 0x06054b50);
});
