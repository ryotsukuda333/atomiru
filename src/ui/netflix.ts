// PCプレビュー専用：/netflix-ids.json（作品キー→NetflixタイトルIDの数字文字列。平坦なJSON）を起動時に1回だけ読む。
// 任意機能。404・通信失敗・時間切れ・不正形式はすべて「無し」として扱い、リンクは検索URLへ戻す。
// 任意のURLは受け付けない（IDは6〜9桁の数字文字列だけ。URLはこのモジュールで組み立てる）。
import { isMediaType, isWorkId } from '../domain/key';
import type { SoleJpService, WorkKey } from '../domain/types';
import { isSoleJpService } from '../domain/validate';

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

/** 詳細の配信先情報をそのまま信じてよい最大経過時間（取得時刻から72時間）。 */
export const DETAIL_SERVICES_MAX_AGE_MS = 72 * 60 * 60 * 1000;

const SOLE_TO_SEARCH: Readonly<Record<SoleJpService, SearchServiceId>> = {
  netflix: 'netflix',
  primeVideo: 'prime',
  unext: 'unext',
  hulu: 'hulu',
  abema: 'abema',
};

export interface DetailServiceInput {
  /** 確認済みの見放題配信先（新形式）。無い時はsoleJpServiceへ戻る。 */
  readonly jpServices?: readonly SoleJpService[] | undefined;
  readonly soleJpService?: SoleJpService | undefined;
}

export interface DetailServiceContext {
  readonly isDemo: boolean;
  /** 配信先情報の取得時刻（ms）。不明ならnull。 */
  readonly fetchedAtMs: number | null;
  readonly nowMs: number;
}

/** 詳細で使える確認済み配信先（検索ID）。デモ・未確認・取得時刻不明・72時間超・未来時刻は空。重複は除く。 */
export function confirmedDetailServices(work: DetailServiceInput | null | undefined, ctx: DetailServiceContext): SearchServiceId[] {
  if (ctx.isDemo || !work) return [];
  const { fetchedAtMs, nowMs } = ctx;
  if (fetchedAtMs === null || !Number.isFinite(fetchedAtMs) || !Number.isFinite(nowMs)) return [];
  const age = nowMs - fetchedAtMs;
  // 取得から72時間ちょうど以降は隠す（境界を含む）。
  if (age < 0 || age >= DETAIL_SERVICES_MAX_AGE_MS) return [];
  const raw: readonly unknown[] = Array.isArray(work.jpServices)
    ? work.jpServices
    : work.soleJpService !== undefined
      ? [work.soleJpService]
      : [];
  const out = new Set<SearchServiceId>();
  for (const s of raw) {
    if (!isSoleJpService(s)) continue;
    out.add(SOLE_TO_SEARCH[s]);
  }
  return SEARCH_SERVICES.map((s) => s.id).filter((id) => out.has(id));
}

/**
 * 詳細の「作品名で検索」。確認済み配信先だけに絞る。Netflixの検証済み直リンクを別に出す時は
 * Netflix検索を重ねない（omitNetflix）。
 */
export function detailServiceSearchLinks(
  title: string | null,
  confirmed: readonly SearchServiceId[],
  opts: { readonly isDemo: boolean; readonly omitNetflix: boolean },
): SearchServiceLink[] {
  const allowed = new Set(confirmed);
  return serviceSearchLinks(title, opts.isDemo).filter((l) => allowed.has(l.id) && !(opts.omitNetflix && l.id === 'netflix'));
}
