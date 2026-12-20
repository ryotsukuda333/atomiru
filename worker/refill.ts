// 追加読込み（refill）の共通ロジック。通信は注入コールバック経由のみ（予算予約は呼出し側）。
// 既存カタログの項目・順序・時刻（sourceFetchedAt/jobDateJst/freshUntil/expiresAt）は一切変えず、
// 新しい一意の作品を末尾に足した累積カタログを作る。TTLは延ばさない。
import { buildCatalog, SLOT_MEDIA_TYPE, type SlotName } from './catalog-builder';
import type { Catalog, Filter, Work, WorkKey } from '../src/domain/types';
import { FILTERS } from '../src/domain/types';
import { MAX_CATALOG_BYTES, MAX_ITEMS, parseCatalogJson, utf8ByteLength } from '../src/domain/validate';
import type { DiscoverPage } from './types';
import type { MediaType } from '../src/domain/types';

/** 1回のrefillで呼ぶDiscoverの上限。 */
export const MAX_DISCOVER_PER_REFILL = 3;
/** 1枠で辿るページの上限（TMDBの上限500より十分小さく、無限要求を防ぐ）。 */
export const MAX_SLOT_PAGE = 100;

export const SLOT_ORDER: readonly SlotName[] = ['movie', 'tv', 'animeMovie', 'animeTv'];

/** 枠ごとの次ページ。done=最終ページ到達（以降呼ばない）。 */
export interface SlotCursor {
  readonly nextPage: number;
  readonly done: boolean;
}
export type RefillCursors = Readonly<Record<SlotName, SlotCursor>>;

/** 初回PCバッチ（3/3/2/2ページ）の直後。 */
export const INITIAL_REFILL_CURSORS: RefillCursors = {
  movie: { nextPage: 4, done: false },
  tv: { nextPage: 4, done: false },
  animeMovie: { nextPage: 3, done: false },
  animeTv: { nextPage: 3, done: false },
};

/** フィルターごとに使う枠。animeは日本アニメ枠だけ。 */
export const FILTER_SLOTS: Readonly<Record<Filter, readonly SlotName[]>> = {
  all: SLOT_ORDER,
  movie: ['movie', 'animeMovie'],
  tv: ['tv', 'animeTv'],
  anime: ['animeMovie', 'animeTv'],
};

// ---- version ----

const BASE_VERSION = /^jp-\d{4}-\d{2}-\d{2}-[0-9a-f]{32}$/;
const VERSION = /^(jp-\d{4}-\d{2}-\d{2}-[0-9a-f]{32})(?:\.r([1-9]\d{0,5}))?$/;

export interface ParsedVersion {
  readonly base: string;
  /** 0=初回版、1以上=refill回数。 */
  readonly revision: number;
}

export function parseRefillVersion(v: string): ParsedVersion | null {
  const m = VERSION.exec(v);
  if (!m) return null;
  return { base: m[1] as string, revision: m[2] === undefined ? 0 : Number(m[2]) };
}

export function nextRefillVersion(v: string): string | null {
  const p = parseRefillVersion(v);
  if (p === null || !BASE_VERSION.test(p.base)) return null;
  return `${p.base}.r${p.revision + 1}`;
}

export function isRefillFilter(v: unknown): v is Filter {
  return typeof v === 'string' && (FILTERS as readonly string[]).includes(v);
}

/** 要求versionと最新versionの関係。behind=同系列の古い版（APIを呼ばず最新を返す）。 */
export function compareRequestedVersion(requested: string, latest: string): 'current' | 'behind' | 'mismatch' {
  const r = parseRefillVersion(requested);
  const l = parseRefillVersion(latest);
  if (r === null || l === null || r.base !== l.base || r.revision > l.revision) return 'mismatch';
  return r.revision === l.revision ? 'current' : 'behind';
}

export function isValidCursors(v: unknown): v is RefillCursors {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  if (Object.keys(o).length !== SLOT_ORDER.length) return false;
  return SLOT_ORDER.every((s) => {
    const c = o[s] as Partial<SlotCursor> | undefined;
    return (
      typeof c === 'object' && c !== null && typeof c.done === 'boolean' &&
      Number.isSafeInteger(c.nextPage) && (c.nextPage as number) >= 1 && (c.nextPage as number) <= MAX_SLOT_PAGE + 1
    );
  });
}

// ---- 本体 ----

export interface RefillDiscoverRequest {
  readonly slot: SlotName;
  readonly mediaType: MediaType;
  readonly providerId: number;
  readonly page: number;
  readonly japaneseAnime?: { readonly animationGenreId: number };
}

/** コールバックの結果。budget=予約できなかった（呼んでいない）。 */
export type RefillDiscoverOutcome =
  | { readonly ok: true; readonly page: DiscoverPage }
  | { readonly ok: false; readonly reason: 'budget' | 'rate_limited' | 'upstream'; readonly retryAt?: number };

export interface RefillInput {
  /** 検証済みの現行カタログ（初回版または.rN）。 */
  readonly base: Catalog;
  readonly filter: Filter;
  readonly cursors: RefillCursors;
  /** 初回バッチでgenre一覧と照合済みのAnimation ID。 */
  readonly animationGenreId: number;
  readonly now: number;
  /** 各Discoverの直前に呼ばれる。呼出し側が予算を予約してから上流を呼ぶ。 */
  readonly discover: (req: RefillDiscoverRequest) => Promise<RefillDiscoverOutcome>;
}

export type RefillResult =
  | {
      readonly kind: 'catalog';
      readonly catalog: Catalog;
      readonly body: string;
      readonly cursors: RefillCursors;
      readonly added: number;
      readonly calls: number;
    }
  /** 追加できる作品が無い（終端・上限・新規0件）。 */
  | { readonly kind: 'exhausted'; readonly cursors: RefillCursors; readonly calls: number }
  | {
      readonly kind: 'error';
      readonly reason: 'invalid_base' | 'expired' | 'budget' | 'rate_limited' | 'upstream' | 'invalid_output';
      readonly cursors: RefillCursors;
      readonly calls: number;
      readonly retryAt?: number;
    };

function pickSlot(cursors: Record<SlotName, SlotCursor>, filter: Filter, used: ReadonlyMap<SlotName, number>): SlotName | null {
  let best: SlotName | null = null;
  for (const s of FILTER_SLOTS[filter]) {
    const c = cursors[s];
    if (c.done || c.nextPage > MAX_SLOT_PAGE) continue;
    if (best === null || (used.get(s) ?? 0) < (used.get(best) ?? 0)) best = s;
  }
  return best;
}

export async function refillCatalog(input: RefillInput): Promise<RefillResult> {
  const { base, filter } = input;
  const cursors: Record<SlotName, SlotCursor> = { ...input.cursors };
  const snapshot = (): RefillCursors => ({ ...cursors });
  let calls = 0;
  const err = (reason: Extract<RefillResult, { kind: 'error' }>['reason'], retryAt?: number): RefillResult => ({
    kind: 'error', reason, cursors: snapshot(), calls, ...(retryAt !== undefined ? { retryAt } : {}),
  });

  const next = nextRefillVersion(base.version);
  if (next === null || !isRefillFilter(filter) || !isValidCursors(input.cursors) || !Number.isSafeInteger(input.animationGenreId)) {
    return err('invalid_base');
  }
  const expiresAt = Date.parse(base.expiresAt);
  if (!(input.now < expiresAt)) return err('expired');
  if (base.items.length >= MAX_ITEMS) return { kind: 'exhausted', cursors: snapshot(), calls };
  const movieProvider = base.providerIds.movie[0];
  const tvProvider = base.providerIds.tv[0];
  if (movieProvider === undefined || tvProvider === undefined) return err('invalid_base');

  // 1) Discover（最大3回、各回の前にコールバックが予算を予約）。失敗したら以降は呼ばない（自動再試行なし）。
  const pages = new Map<SlotName, DiscoverPage[]>();
  const used = new Map<SlotName, number>();
  let failure: Extract<RefillResult, { kind: 'error' }> | null = null;
  while (calls < MAX_DISCOVER_PER_REFILL) {
    const slot = pickSlot(cursors, filter, used);
    if (slot === null) break;
    const cur = cursors[slot];
    const mediaType = SLOT_MEDIA_TYPE[slot];
    const anime = slot === 'animeMovie' || slot === 'animeTv';
    const out = await input.discover({
      slot,
      mediaType,
      providerId: mediaType === 'movie' ? movieProvider : tvProvider,
      page: cur.nextPage,
      ...(anime ? { japaneseAnime: { animationGenreId: input.animationGenreId } } : {}),
    });
    if (!out.ok) {
      if (out.reason !== 'budget') calls++;
      failure = err(out.reason, out.retryAt) as Extract<RefillResult, { kind: 'error' }>;
      break;
    }
    calls++;
    used.set(slot, (used.get(slot) ?? 0) + 1);
    const p = out.page;
    const end = p.beyondLastPage || p.results.length === 0 || cur.nextPage >= p.totalPages || cur.nextPage >= MAX_SLOT_PAGE;
    cursors[slot] = { nextPage: cur.nextPage + 1, done: end };
    if (!p.beyondLastPage && p.mediaType === mediaType) {
      const list = pages.get(slot) ?? [];
      list.push(p);
      pages.set(slot, list);
    }
  }

  // 2) 新ページだけを既存のbuilderで正規化（分類・除外・評価の扱いは初回と同じ）。
  const existing = new Set<WorkKey>(base.items.map((w) => w.key));
  let fresh: Work[] = [];
  if (pages.size > 0) {
    const fetched = Date.parse(base.sourceFetchedAt);
    const built = await buildCatalog({
      sourceFetchedAt: fetched,
      publishPreparedAt: Math.min(Math.max(Date.parse(base.publishPreparedAt), fetched), expiresAt),
      jobDateJst: base.jobDateJst,
      providerIds: base.providerIds,
      animationGenreId: input.animationGenreId,
      imageConfig: base.imageConfig,
      slots: SLOT_ORDER.filter((s) => pages.has(s)).map((s) => ({ slot: s, pages: pages.get(s) ?? [] })),
      maxItems: MAX_ITEMS,
    });
    if (built.ok) fresh = built.catalog.items.filter((w) => !existing.has(w.key));
    else if (built.reason !== 'empty') return err('invalid_output');
  }

  // 3) 既存の後ろに追加（1000件・1MiB上限。越える作品は丸ごと落とす）。
  const envelope: Catalog = { ...base, version: next, items: base.items };
  let bytes = utf8ByteLength(JSON.stringify(envelope));
  const items: Work[] = [...base.items];
  for (const w of fresh) {
    if (items.length >= MAX_ITEMS) break;
    const add = utf8ByteLength(JSON.stringify(w)) + (items.length > 0 ? 1 : 0);
    if (bytes + add > MAX_CATALOG_BYTES) continue;
    bytes += add;
    items.push(w);
  }
  const added = items.length - base.items.length;
  if (added === 0) {
    if (failure !== null) return { ...failure, cursors: snapshot(), calls };
    return { kind: 'exhausted', cursors: snapshot(), calls };
  }

  const catalog: Catalog = { ...base, version: next, items };
  const body = JSON.stringify(catalog);
  const check = parseCatalogJson(body);
  if (!check.ok || utf8ByteLength(body) > MAX_CATALOG_BYTES) return err('invalid_output');
  return { kind: 'catalog', catalog: check.catalog, body, cursors: snapshot(), added, calls };
}
