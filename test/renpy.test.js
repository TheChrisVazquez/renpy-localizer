import assert from 'node:assert/strict';
import test from 'node:test';
import { md5Hex } from '../src/md5.js';
import { encodeSayString, quoteUnicode, sayCode } from '../src/renpy.js';
import { evalStringGroup, logicalLines, scanStrings, underscoreP } from '../src/strings.js';

test('md5', () => {
  const enc = new TextEncoder();
  assert.equal(md5Hex(enc.encode('')), 'd41d8cd98f00b204e9800998ecf8427e');
  assert.equal(md5Hex(enc.encode('The quick brown fox jumps over the lazy dog')), '9e107d9d372bb6826bd81d3542a419d6');
  // Varios bloques de 64 bytes.
  assert.equal(md5Hex(enc.encode('a'.repeat(1000))), 'cabe45dcc9ae5b66ba86600cca6b8ba8');
});

test('encode_say_string y quote_unicode como Ren\'Py', () => {
  assert.equal(encodeSayString('a "b"\nc\\d  e   f'), '"a \\"b\\"\\nc\\\\d \\ e \\ \\ f"');
  assert.equal(quoteUnicode('tab\there\n"q"\\'), 'tab\\there\\n\\"q\\"\\\\');
});

test('código canónico de un diálogo', () => {
  const n = {
    who: 'e',
    attributes: ['happy'],
    temporary_attributes: ['sad'],
    what: 'Hi',
    interact: false,
    identifier: 'x1',
    explicit_identifier: true,
    arguments: { arguments: [['what_color', '"#fff"'], [null, 'a'], [null, 'b']], starred_indexes: [1], doublestarred_indexes: [2] },
    with_: 'dissolve',
  };
  assert.equal(sayCode(n), 'e happy @ sad "Hi" nointeract id x1 (what_color="#fff", *a, **b) with dissolve');
});

test('líneas lógicas: paréntesis, comentarios y cadenas multilínea', () => {
  const src = 'a = (1,\n  2) # c\nb = """x\n# no es comentario\n"""\n';
  const ll = logicalLines(src);
  assert.deepEqual(ll.map((l) => l.line), [1, 3]);
  assert.ok(ll[1].text.includes('# no es comentario'));
});

test('cadenas _() con literales de Python', () => {
  assert.equal(evalStringGroup(`("a" 'b' u"c")`), 'abc');
  assert.equal(evalStringGroup(`("tab\\there \\x41\\u00e9 \\\\ \\q")`), 'tab\there Aé \\ \\q');
  const got = scanStrings(
    [
      `define a = _("Uno")  # _("comentario")`,
      `$ b = __('Dos \\'x\\'')`,
      `$ c = _p("""`,
      `    Línea uno`,
      `    sigue.`,
      ``,
      `    Párrafo dos.`,
      `    """)`,
      `$ d = _("")`,
      `$ e = not_("x") + x_("y")`,
    ].join('\n'),
  );
  assert.deepEqual(got.map((s) => s.text), ['Uno', "Dos 'x'", 'Línea uno sigue.\n\nPárrafo dos.']);
});

test('_p', () => {
  assert.equal(underscoreP('\n  a\n  b{p}\n  c\n\n  d\n'), 'a b{p}c\n\nd');
});
