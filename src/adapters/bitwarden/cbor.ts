/**
 * 最小 CBOR 编码器（RFC 8949），仅覆盖 WebAuthn attestationObject 所需的类型：
 * 无符号整数、负整数、字节串、文本串、数组、map、布尔/null。
 *
 * 用途：构造 `attestationObject = cbor({ fmt: "none", attStmt: {}, authData })`。
 * 不需要解码器——验签在服务端，本扩展只产出。确定性编码（map 按调用顺序），
 * 不实现 canonical ordering，因为 WebAuthn 不要求。
 *
 * 协议重实现，不复制第三方源码（L-3）。用 RFC 8949 附录 A 向量做单测。
 */

type CborValue =
  | number
  | string
  | boolean
  | null
  | Uint8Array
  | CborValue[]
  | { readonly [key: string]: CborValue }
  | Map<CborValue, CborValue>;

function encodeHead(major: number, value: number): Uint8Array {
  const base = major << 5;
  if (value < 24) return new Uint8Array([base | value]);
  if (value <= 0xff) return new Uint8Array([base | 24, value]);
  if (value <= 0xffff) return new Uint8Array([base | 25, (value >> 8) & 0xff, value & 0xff]);
  if (value <= 0xffffffff) {
    return new Uint8Array([
      base | 26,
      (value >>> 24) & 0xff,
      (value >>> 16) & 0xff,
      (value >>> 8) & 0xff,
      value & 0xff,
    ]);
  }
  // WebAuthn 的结构不会用到 64 位长度；明确拒绝而不是静默截断
  throw new Error('CBOR value too large');
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** 把 COSE map 的整数 key 也纳入（Map 支持 number key） */
export function encodeCbor(value: CborValue): Uint8Array {
  if (value === null) return new Uint8Array([0xf6]);
  if (value === false) return new Uint8Array([0xf4]);
  if (value === true) return new Uint8Array([0xf5]);
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) throw new Error('CBOR: only integers supported');
    return value >= 0 ? encodeHead(0, value) : encodeHead(1, -1 - value);
  }
  if (typeof value === 'string') {
    const bytes = new TextEncoder().encode(value);
    return concat([encodeHead(3, bytes.length), bytes]);
  }
  if (value instanceof Uint8Array) {
    return concat([encodeHead(2, value.length), value]);
  }
  if (Array.isArray(value)) {
    return concat([encodeHead(4, value.length), ...value.map((item) => encodeCbor(item))]);
  }
  if (value instanceof Map) {
    const entries: Uint8Array[] = [];
    for (const [key, item] of value) {
      entries.push(encodeCbor(key), encodeCbor(item));
    }
    return concat([encodeHead(5, value.size), ...entries]);
  }
  // 普通对象：只用自身键，按插入顺序编码
  const entries: Uint8Array[] = [];
  for (const [key, item] of Object.entries(value as Record<string, CborValue>)) {
    entries.push(encodeCbor(key), encodeCbor(item));
  }
  return concat([encodeHead(5, entries.length / 2), ...entries]);
}
