import assert from 'node:assert/strict';
import test from 'node:test';
import { finish, finishSegments, latamFix, prepare, segmentsOf, tokenize } from '../src/textproc.js';

const O = '⟦';
const C = '⟧';
const tok = (n) => O + n + C;

test('tokenize separa etiquetas, variables, escapes y formatos', () => {
  const p = tokenize('Hi {b}[name]{/b} {{x}} [[y] %s %(n)d 50% {}');
  assert.deepEqual(
    p.filter((x) => x.t !== 'text').map((x) => x.v),
    ['{b}', '[name]', '{/b}', '{{', '[[', '%s', '%(n)d', '{}'],
  );
});

test('tokenize rechaza llaves sin cerrar', () => {
  assert.equal(tokenize('Hola {b mundo'), null);
  assert.equal(tokenize('Hola [nombre'), null);
});

test('prefijo y sufijo de etiquetas no se mandan al traductor', () => {
  const p = prepare('{size=40}A few quick instructions:{w}');
  assert.equal(p.prefix, '{size=40}');
  assert.equal(p.suffix, '{w}');
  assert.equal(p.protectedText, 'A few quick instructions:');
  const r = finish(p, 'Unas instrucciones rápidas:');
  assert.deepEqual(r, { ok: true, text: '{size=40}Unas instrucciones rápidas:{w}' });
});

test('variables y etiquetas internas se protegen y restauran', () => {
  const src = 'I almost... almost lost you [titulo_pierrot]. It feels {b}good{/b}.';
  const p = prepare(src);
  assert.equal(p.protectedText, `I almost... almost lost you ${tok(0)}. It feels ${tok(1)}good${tok(2)}.`);
  const r = finish(p, `Casi... casi te pierdo ${tok(0)}. Se siente ${tok(1)} bien ${tok(2)}.`);
  assert.equal(r.ok, true);
  assert.equal(r.text, 'Casi... casi te pierdo [titulo_pierrot]. Se siente {b}bien{/b}.');
});

test('marcadores con espacios internos se normalizan', () => {
  const p = prepare('Hello [mc], how are you?');
  const r = finish(p, `Hola ${O} 0 ${C}, ¿cómo estás?`);
  assert.equal(r.text, 'Hola [mc], ¿cómo estás?');
});

test('se rechaza si se pierde o duplica un marcador', () => {
  const p = prepare('Hello [mc], how are {b}you{/b}?');
  assert.equal(finish(p, `Hola, ¿cómo estás?`).ok, false);
  assert.equal(finish(p, `Hola ${tok(0)} ${tok(0)} ${tok(1)}tú${tok(2)}`).ok, false);
});

test('se rechaza si se invierten etiquetas de apertura/cierre', () => {
  const p = prepare('The {b}red{/b} clown');
  assert.equal(finish(p, `El payaso ${tok(1)}rojo${tok(0)}`).ok, false);
  assert.equal(finish(p, `El payaso ${tok(0)}rojo${tok(1)}`).ok, true);
});

test('las variables pueden cambiar de orden', () => {
  const p = prepare('[a] gave [b] a gift.');
  const r = finish(p, `${tok(1)} recibió un regalo de ${tok(0)}.`);
  assert.equal(r.text, '[b] recibió un regalo de [a].');
});

test('se exigen los mismos saltos de línea', () => {
  const p = prepare('Remember the volume.\nEnjoy the game!');
  assert.equal(finish(p, 'Recuerda el volumen. ¡Disfruta el juego!').ok, false);
  assert.equal(finish(p, 'Recuerda el volumen.\n¡Disfruta el juego!').ok, true);
});

test('llaves o corchetes inventados por el traductor se escapan', () => {
  const p = prepare('Choose one');
  assert.equal(finish(p, 'Elige [uno] {x}').text, 'Elige [[uno] {{x}');
});

test('% nuevo se escapa solo si el texto usa formato %', () => {
  assert.equal(finish(prepare('Saved %s files'), `Guardados ${tok(0)} archivos al 100%`).text, 'Guardados %s archivos al 100%%');
  assert.equal(finish(prepare('Fully loaded'), 'Cargado al 100%').text, 'Cargado al 100%');
});

test('textos sin letras o mal formados no se traducen', () => {
  for (const s of ['...', '[mc_nome]...', '{#file_time}%A, %B %d %Y, %H:%M', '%b %d, %H:%M', '<', '简体中文', '{w}', 'Hola {b']) {
    const p = prepare(s);
    assert.equal(p.skip, true, s);
    assert.equal(p.text, s);
  }
});

test('nombre de idioma de Ren\'Py', () => {
  assert.equal(prepare('{#language name and font}').text, 'Español');
});

test('comentarios {#...} se conservan', () => {
  const p = prepare('{#weekday}Monday');
  assert.equal(p.protectedText, 'Monday');
  assert.equal(finish(p, 'Lunes').text, '{#weekday}Lunes');
});

test('plan B por tramos conserva la estructura exacta', () => {
  const src = '{cps=20}The others… {w=0.2}{/cps}they’re nearby.\nJust listen.';
  const p = prepare(src);
  const segs = segmentsOf(p);
  assert.deepEqual(segs, ['The others…', 'they’re nearby.', 'Just listen.']);
  const map = new Map([
    ['The others…', 'Los otros…'],
    ['they’re nearby.', 'están cerca.'],
    ['Just listen.', 'Solo escucha.'],
  ]);
  assert.equal(finishSegments(p, map), '{cps=20}Los otros… {w=0.2}{/cps}están cerca.\nSolo escucha.');
});

test('espacios al inicio/fin se conservan', () => {
  const p = prepare('Scary ');
  assert.equal(finish(p, 'Aterrador').text, 'Aterrador ');
});

test('ajustes latinoamericanos', () => {
  assert.equal(latamFix('Coge tu chaqueta y cógelo.'), 'Toma tu chaqueta y tómalo.');
  assert.equal(latamFix('Un zumo, por favor. ESCOGER'), 'Un jugo, por favor. ESCOGER');
  assert.equal(latamFix('recoger y acoger'), 'recoger y acoger');
});

test('se quitan espacios que Google agrega junto a etiquetas pegadas', () => {
  const p = prepare("It's like [x] saw the part {b}we don’t show.");
  const r = finish(p, `Es como si ${tok(0)} viera la parte ${tok(1)} que no mostramos.`);
  assert.equal(r.text, 'Es como si [x] viera la parte {b}que no mostramos.');
});
