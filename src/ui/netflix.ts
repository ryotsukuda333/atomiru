// PCプレビュー専用：/netflix-ids.json（作品キー→NetflixタイトルIDの数字文字列。平坦なJSON）を起動時に1回だけ読む。
// 任意機能。404・通信失敗・時間切れ・不正形式はすべて「無し」として扱い、リンクは検索URLへ戻す。
// 任意のURLは受け付けない（IDは6〜9桁の数字文字列だけ。URLはこのモジュールで組み立てる）。
import { isMediaType, isWorkId } from '../domain/key';
import type { WorkKey } from '../domain/types';

export const NETFLIX_IDS_PATH = '/netflix-ids.json';
export const NETFLIX_IDS_TIMEOUT_MS = 2000;
export const MAX_NETFLIX_IDS = 2000;
export const MAX_NETFLIX_IDS_BYTES = 256 * 1024;

export type NetflixIds = ReadonlyMap<WorkKey, string>;
type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

const KEY_PATTERN = /^(movie|tv):([1-9][0-9]{0,15})$/;
const ID_PATTERN = /^[0-9]{6,9}$/;

export interface NetflixLink {
  readonly href: string;
  readonly label: string;
  readonly kind: 'title' | 'search';
}

/** 平坦なkey→数字文字列だけを受け付ける。不正な項目は個別に捨てる。 */
export function parseNetflixIds(input: unknown): NetflixIds {
  const out = new Map<WorkKey, string>();
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return out;
  if (Object.getPrototypeOf(input) !== Object.prototype) return out;
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (out.size >= MAX_NETFLIX_IDS) break;
    const m = KEY_PATTERN.exec(k);
    if (!m || !isMediaType(m[1]) || !isWorkId(Number(m[2]))) continue;
    if (typeof v !== 'string' || !ID_PATTERN.test(v)) continue;
    out.set(k as WorkKey, v);
  }
  return out;
}

/** 起動時に1回だけ呼ぶ。失敗しても例外を投げず空を返す。 */
export async function loadNetflixIds(fetchPort: FetchLike, timeoutMs = NETFLIX_IDS_TIMEOUT_MS): Promise<NetflixIds> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchPort(NETFLIX_IDS_PATH, {
      method: 'GET',
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: ctrl.signal,
    });
    if (!res.ok) return new Map();
    const type = res.headers.get('content-type') ?? '';
    if (!/^application\/json\b/i.test(type)) return new Map();
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_NETFLIX_IDS_BYTES) return new Map();
    const text = await res.text();
    if (text.length > MAX_NETFLIX_IDS_BYTES) return new Map();
    return parseNetflixIds(JSON.parse(text));
  } catch {
    return new Map();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 実作品だけのNetflixリンク。検証済みIDがあれば作品ページ、題名が分かれば検索、どちらも無ければnull。
 * 架空デモ（isDemo）では常にnull。
 */
export function netflixLink(key: WorkKey, title: string | null, ids: NetflixIds, isDemo: boolean): NetflixLink | null {
  if (isDemo) return null;
  const id = ids.get(key);
  if (id !== undefined && ID_PATTERN.test(id)) {
    return { href: `https://www.netflix.com/jp/title/${id}`, label: 'Netflixで開く ↗', kind: 'title' };
  }
  const q = (title ?? '').trim();
  if (!q) return null;
  return { href: `https://www.netflix.com/search?q=${encodeURIComponent(q)}`, label: 'Netflixで検索 ↗', kind: 'search' };
}

export type SearchServiceId = 'netflix' | 'prime' | 'unext' | 'hulu' | 'abema';

export interface SearchServiceLink {
  readonly id: SearchServiceId;
  readonly name: string;
  readonly href: string;
}

/** 作品名検索の外部先（固定。URLはこのモジュールで組み立て、題名はencodeURIComponentで末尾に付ける）。 */
const SEARCH_SERVICES: readonly { readonly id: SearchServiceId; readonly name: string; readonly base: string }[] = [
  { id: 'netflix', name: 'Netflix', base: 'https://www.netflix.com/search?q=' },
  { id: 'prime', name: 'Prime Video', base: 'https://www.amazon.co.jp/s?i=instant-video&k=' },
  { id: 'unext', name: 'U-NEXT', base: 'https://video.unext.jp/freeword?query=' },
  { id: 'hulu', name: 'Hulu', base: 'https://www.hulu.jp/search?q=' },
  { id: 'abema', name: 'ABEMA', base: 'https://abema.tv/search?q=' },
];

/** 実作品で題名が分かる時だけ5社の作品名検索リンク。架空デモ・題名不明は空配列。配信の保証ではない。 */
export function serviceSearchLinks(title: string | null, isDemo: boolean): SearchServiceLink[] {
  if (isDemo) return [];
  const q = (title ?? '').trim();
  if (!q) return [];
  const enc = encodeURIComponent(q);
  return SEARCH_SERVICES.map((s) => ({ id: s.id, name: s.name, href: `${s.base}${enc}` }));
}
