/**
 * 条目详情与编辑补丁的纯转换 / 校验（DEC-014）。
 * 不依赖适配器与浏览器 API；coercePatch 只接受契约字段，防止任意结构透传给适配器。
 */
import type {
  CredentialItem,
  CredentialPatch,
  CredentialUri,
  ItemDetail,
  UriMatchType,
} from './types.js';

const URI_MATCH_TYPES: readonly UriMatchType[] = [
  'domain',
  'host',
  'exact',
  'startsWith',
  'regex',
  'never',
];

/** 防御性上限：扩展消息来自扩展页，但仍不让异常大的 payload 进入适配器。 */
const MAX_FIELD_LENGTH = 20_000;
const MAX_LIST_ITEMS = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUriMatch(value: unknown): value is UriMatchType {
  return typeof value === 'string' && (URI_MATCH_TYPES as readonly string[]).includes(value);
}

function isValidString(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_FIELD_LENGTH;
}

function coerceUris(value: unknown): readonly CredentialUri[] | null {
  if (!Array.isArray(value) || value.length > MAX_LIST_ITEMS) return null;
  const out: CredentialUri[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    if (!isValidString(entry.uri)) return null;
    const rawMatch = entry.match;
    if (rawMatch === undefined || rawMatch === null) {
      out.push({ uri: entry.uri });
      continue;
    }
    if (!isUriMatch(rawMatch)) return null;
    out.push({ uri: entry.uri, match: rawMatch });
  }
  return out;
}

/** CredentialItem → 给 UI 的详情视图：去掉 meta，补齐空集合 */
export function toItemDetail(item: CredentialItem): ItemDetail {
  return {
    id: item.id,
    source: item.source,
    name: item.name,
    username: item.username,
    password: item.password,
    ...(item.totp !== undefined && item.totp.length > 0 ? { totp: item.totp } : {}),
    uris: item.uris ?? [],
    customFields: item.customFields ?? [],
    notes: item.notes ?? '',
  };
}

/**
 * 校验并收敛来自 UI 的编辑补丁：只保留契约字段；未知字段忽略；
 * 没有任何可识别字段或类型不符则返回 null（拒绝空补丁与畸形结构）。
 */
export function coercePatch(value: unknown): CredentialPatch | null {
  if (!isRecord(value)) return null;
  const out: { -readonly [K in keyof CredentialPatch]: CredentialPatch[K] } = {};
  let seen = false;

  if ('name' in value) {
    if (!isValidString(value.name)) return null;
    out.name = value.name;
    seen = true;
  }
  if ('username' in value) {
    if (!isValidString(value.username)) return null;
    out.username = value.username;
    seen = true;
  }
  if ('password' in value) {
    if (!isValidString(value.password)) return null;
    out.password = value.password;
    seen = true;
  }
  if ('totp' in value) {
    const raw = value.totp;
    if (raw !== null && !isValidString(raw)) return null;
    out.totp = raw;
    seen = true;
  }
  if ('notes' in value) {
    const raw = value.notes;
    if (raw !== null && !isValidString(raw)) return null;
    out.notes = raw;
    seen = true;
  }
  if ('uris' in value) {
    const uris = coerceUris(value.uris);
    if (uris === null) return null;
    out.uris = uris;
    seen = true;
  }
  // v1 只读展示 customFields（DEC-014）；未列入补丁字段，传入时忽略但不算有效补丁
  return seen ? out : null;
}
