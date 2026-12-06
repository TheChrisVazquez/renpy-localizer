// Lector mínimo de pickle de Python (protocolos 0-5) suficiente para los
// índices .rpa y los .rpyc de Ren'Py. Las clases de Python se convierten en
// objetos JS: { __class__: 'renpy.ast.Say', ...atributos }.

const utf8 = new TextDecoder('utf-8');
const latin1 = new TextDecoder('latin1');

class PyObject {
  constructor(cls) {
    this.__class__ = cls;
  }
}

/** Marca de clase (lo que deja GLOBAL en la pila). */
class PyClass {
  constructor(module, name) {
    this.module = module;
    this.name = name;
    this.full = module + '.' + name;
  }
}

const MARK = Symbol('mark');

// Clases que se convierten en valores nativos.
function construct(cls, args) {
  const n = cls.name;
  const full = cls.full;

  if (n === 'set' || n === 'frozenset' || n === 'list' || n === 'tuple' || full.endsWith('RevertableList') || full.endsWith('RevertableSet')) {
    const a = args && args[0];
    if (Array.isArray(a)) return [...a];
    if (a instanceof Map) return [...a.keys()];
    return [];
  }
  if (n === 'dict' || n === 'OrderedDict' || n === 'defaultdict' || full.endsWith('RevertableDict')) {
    return new Map();
  }
  if (n === 'PyExpr' || n === 'str' || n === 'unicode') {
    // PyExpr es un str con metadatos: nos quedamos con el texto.
    return args && typeof args[0] === 'string' ? args[0] : '';
  }
  if (n === '_reconstructor' && args && args[0] instanceof PyClass) {
    return construct(args[0], []);
  }
  const o = new PyObject(full);
  if (args && args.length) o.__args__ = args;
  return o;
}

function setState(obj, state) {
  if (!(obj instanceof PyObject)) return;
  const apply = (d) => {
    if (d instanceof Map) {
      for (const [k, v] of d) obj[String(k)] = v;
    } else if (d && typeof d === 'object' && !Array.isArray(d)) {
      Object.assign(obj, d);
    }
  };
  const isDict = (d) => d === null || d instanceof Map || (d && typeof d === 'object' && !Array.isArray(d) && !(d instanceof Uint8Array));
  if (Array.isArray(state) && state.length === 2 && isDict(state[0]) && isDict(state[1])) {
    // (dict, slots)
    apply(state[0]);
    apply(state[1]);
  } else if (Array.isArray(state)) {
    // Estado propio (p. ej. PyCode: (versión, código, ubicación, modo, py)).
    obj.__state__ = state;
  } else {
    apply(state);
  }
}

/**
 * Deserializa `bytes` (Uint8Array). Los dict quedan como Map; tuplas y listas
 * como Array; bytes como Uint8Array.
 */
export function unpickle(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  const stack = [];
  const memo = new Map();

  const u8 = () => bytes[pos++];
  const u16 = () => {
    const v = dv.getUint16(pos, true);
    pos += 2;
    return v;
  };
  const u32 = () => {
    const v = dv.getUint32(pos, true);
    pos += 4;
    return v;
  };
  const i32 = () => {
    const v = dv.getInt32(pos, true);
    pos += 4;
    return v;
  };
  const u64 = () => {
    const lo = dv.getUint32(pos, true);
    const hi = dv.getUint32(pos + 4, true);
    pos += 8;
    return hi * 2 ** 32 + lo;
  };
  const take = (n) => {
    const b = bytes.subarray(pos, pos + n);
    pos += n;
    return b;
  };
  const line = () => {
    let e = pos;
    while (bytes[e] !== 0x0a) e++;
    const s = latin1.decode(bytes.subarray(pos, e));
    pos = e + 1;
    return s;
  };
  const popMark = () => {
    let i = stack.length - 1;
    while (i >= 0 && stack[i] !== MARK) i--;
    const items = stack.splice(i + 1);
    stack.pop(); // la marca
    return items;
  };
  const top = () => stack[stack.length - 1];
  const longFrom = (b) => {
    // entero little-endian con signo
    let v = 0n;
    for (let i = b.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[i]);
    if (b.length && b[b.length - 1] & 0x80) v -= 1n << BigInt(8 * b.length);
    const n = Number(v);
    return Number.isSafeInteger(n) ? n : v;
  };
  const setItem = (d, k, v) => {
    if (d instanceof Map) d.set(k, v);
    else if (d instanceof PyObject) d[String(k)] = v;
  };
  const pyStrEscape = (s) =>
    s.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g, (m, e) => {
      if (e[0] === 'x' || e[0] === 'u' || e[0] === 'U') return String.fromCodePoint(parseInt(e.slice(1), 16));
      return { n: '\n', r: '\r', t: '\t', '\\': '\\', "'": "'", '"': '"' }[e] ?? m;
    });

  for (;;) {
    const op = u8();
    switch (op) {
      case 0x80: // PROTO
        pos++;
        break;
      case 0x95: // FRAME
        pos += 8;
        break;
      case 0x2e: // STOP
        return stack.pop();
      case 0x28: // MARK
        stack.push(MARK);
        break;
      case 0x30: // POP
        stack.pop();
        break;
      case 0x31: // POP_MARK
        popMark();
        break;
      case 0x32: // DUP
        stack.push(top());
        break;
      case 0x4e: // NONE
        stack.push(null);
        break;
      case 0x88: // NEWTRUE
        stack.push(true);
        break;
      case 0x89: // NEWFALSE
        stack.push(false);
        break;
      case 0x49: {
        // INT
        const s = line();
        stack.push(s === '01' ? true : s === '00' ? false : parseInt(s, 10));
        break;
      }
      case 0x4a: // BININT
        stack.push(i32());
        break;
      case 0x4b: // BININT1
        stack.push(u8());
        break;
      case 0x4d: // BININT2
        stack.push(u16());
        break;
      case 0x4c: // LONG
        stack.push(parseInt(line(), 10));
        break;
      case 0x8a: // LONG1
        stack.push(longFrom(take(u8())));
        break;
      case 0x8b: // LONG4
        stack.push(longFrom(take(u32())));
        break;
      case 0x46: // FLOAT
        stack.push(parseFloat(line()));
        break;
      case 0x47: {
        // BINFLOAT (big endian)
        stack.push(dv.getFloat64(pos, false));
        pos += 8;
        break;
      }
      case 0x53: {
        // STRING
        const s = line().trim();
        stack.push(pyStrEscape(s.slice(1, -1)));
        break;
      }
      case 0x54: // BINSTRING (str de Python 2)
        stack.push(latin1.decode(take(i32())));
        break;
      case 0x55: // SHORT_BINSTRING
        stack.push(latin1.decode(take(u8())));
        break;
      case 0x42: // BINBYTES
        stack.push(take(u32()).slice());
        break;
      case 0x43: // SHORT_BINBYTES
        stack.push(take(u8()).slice());
        break;
      case 0x8e: // BINBYTES8
        stack.push(take(u64()).slice());
        break;
      case 0x96: // BYTEARRAY8
        stack.push(take(u64()).slice());
        break;
      case 0x56: // UNICODE
        stack.push(pyStrEscape(line()));
        break;
      case 0x58: // BINUNICODE
        stack.push(utf8.decode(take(u32())));
        break;
      case 0x8c: // SHORT_BINUNICODE
        stack.push(utf8.decode(take(u8())));
        break;
      case 0x8d: // BINUNICODE8
        stack.push(utf8.decode(take(u64())));
        break;
      case 0x5d: // EMPTY_LIST
        stack.push([]);
        break;
      case 0x61: {
        // APPEND
        const v = stack.pop();
        const l = top();
        if (Array.isArray(l)) l.push(v);
        break;
      }
      case 0x65: {
        // APPENDS
        const items = popMark();
        const l = top();
        if (Array.isArray(l)) l.push(...items);
        break;
      }
      case 0x6c: // LIST
        stack.push(popMark());
        break;
      case 0x29: // EMPTY_TUPLE
        stack.push([]);
        break;
      case 0x74: // TUPLE
        stack.push(popMark());
        break;
      case 0x85: // TUPLE1
        stack.push([stack.pop()]);
        break;
      case 0x86: {
        // TUPLE2
        const b = stack.pop();
        const a = stack.pop();
        stack.push([a, b]);
        break;
      }
      case 0x87: {
        // TUPLE3
        const c = stack.pop();
        const b = stack.pop();
        const a = stack.pop();
        stack.push([a, b, c]);
        break;
      }
      case 0x7d: // EMPTY_DICT
        stack.push(new Map());
        break;
      case 0x64: {
        // DICT
        const items = popMark();
        const d = new Map();
        for (let i = 0; i < items.length; i += 2) d.set(items[i], items[i + 1]);
        stack.push(d);
        break;
      }
      case 0x73: {
        // SETITEM
        const v = stack.pop();
        const k = stack.pop();
        setItem(top(), k, v);
        break;
      }
      case 0x75: {
        // SETITEMS
        const items = popMark();
        const d = top();
        for (let i = 0; i < items.length; i += 2) setItem(d, items[i], items[i + 1]);
        break;
      }
      case 0x8f: // EMPTY_SET
        stack.push([]);
        break;
      case 0x90: {
        // ADDITEMS
        const items = popMark();
        const s = top();
        if (Array.isArray(s)) s.push(...items);
        break;
      }
      case 0x91: // FROZENSET
        stack.push(popMark());
        break;
      case 0x67: // GET
        stack.push(memo.get(parseInt(line(), 10)));
        break;
      case 0x68: // BINGET
        stack.push(memo.get(u8()));
        break;
      case 0x6a: // LONG_BINGET
        stack.push(memo.get(u32()));
        break;
      case 0x70: // PUT
        memo.set(parseInt(line(), 10), top());
        break;
      case 0x71: // BINPUT
        memo.set(u8(), top());
        break;
      case 0x72: // LONG_BINPUT
        memo.set(u32(), top());
        break;
      case 0x94: // MEMOIZE
        memo.set(memo.size, top());
        break;
      case 0x63: {
        // GLOBAL
        const module = line();
        const name = line();
        stack.push(new PyClass(module, name));
        break;
      }
      case 0x93: {
        // STACK_GLOBAL
        const name = stack.pop();
        const module = stack.pop();
        stack.push(new PyClass(module, name));
        break;
      }
      case 0x52: {
        // REDUCE
        const args = stack.pop();
        const cls = stack.pop();
        stack.push(cls instanceof PyClass ? construct(cls, args) : null);
        break;
      }
      case 0x81: {
        // NEWOBJ
        const args = stack.pop();
        const cls = stack.pop();
        stack.push(cls instanceof PyClass ? construct(cls, args) : null);
        break;
      }
      case 0x92: {
        // NEWOBJ_EX
        stack.pop(); // kwargs
        const args = stack.pop();
        const cls = stack.pop();
        stack.push(cls instanceof PyClass ? construct(cls, args) : null);
        break;
      }
      case 0x6f: {
        // OBJ
        const items = popMark();
        const cls = items.shift();
        stack.push(cls instanceof PyClass ? construct(cls, items) : null);
        break;
      }
      case 0x69: {
        // INST
        const module = line();
        const name = line();
        const items = popMark();
        stack.push(construct(new PyClass(module, name), items));
        break;
      }
      case 0x62: {
        // BUILD
        const state = stack.pop();
        setState(top(), state);
        break;
      }
      case 0x50: // PERSID
        line();
        stack.push(null);
        break;
      case 0x51: // BINPERSID
        stack.pop();
        stack.push(null);
        break;
      default:
        throw new Error(`pickle: opcode no soportado 0x${op.toString(16)} en ${pos - 1}`);
    }
  }
}

export { PyObject };
