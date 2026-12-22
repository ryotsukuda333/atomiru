// 追加読込み（refill）の共通ロジック。通信は注入コールバック経由のみ（予算予約は呼出し側）。
// 既存カタログの項目・順序・時刻（sourceFetchedAt/jobDateJst/freshUntil/expiresAt）は一切変えず、
// 新しい一意の作品を末尾に足した累積カタログを作る。TTLは延ばさない。
import { buildCatalog, SLOT_MEDIA_TYPE, type SlotName } from './catalog-builder';
import type { Catalog, Filter, MovieInfo, SoleJpService, Work, WorkKey } from '../src/domain/types';
import { FILTERS } from '../src/domain/types';
import { MAX_CATALOG_BYTES, MAX_ITEMS, isSoleJpService, isYoutubeTrailerId, parseCatalogJson, utf8ByteLength } from '../src/domain/validate';
import type { DiscoverItem, DiscoverPage } from './types';
import type { MediaType } from '../src/domain/types';

/** 1回のrefillで呼ぶDiscoverの上限。 */
export const MAX_DISCOVER_PER_REFILL = 3;
/**
 * 1枠で辿るページの上限（TMDB Discoverの上限500）。実際はmin(500, totalPages)まで系列を通して進み、
 * 末尾に達した枠はその系列では呼ばず（done）、次の系列（翌日の初回版）でpage1から循環する。
 */
export const MAX_SLOT_PAGE = 500;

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

// ---- genre（X-Catalog-Genre） ----

/** TMDBのドラマ/アニメーションのジャンルID（src/domain/filter.tsと同値）。 */
export const REFILL_DRAMA_GENRE_ID = 18;
export const REFILL_ANIMATION_GENRE_ID = 16;
/** 映画で使える実TMDBジャンルID（src/ui/genres.tsと一致。16・架空デモIDは含めない）。 */
export const REFILL_MOVIE_GENRE_IDS: ReadonlySet<number> = new Set([
  28, 12, 35, 80, 99, 18, 10751, 14, 36, 27, 10402, 9648, 10749, 878, 10770, 53, 10752, 37,
]);
/** TVで使える実TMDBジャンルID（同上）。 */
export const REFILL_TV_GENRE_IDS: ReadonlySet<number> = new Set([
  10759, 35, 80, 99, 18, 10751, 10762, 9648, 10763, 10764, 10765, 10766, 10767, 10768, 37,
]);

/** 正の整数1個だけ（先頭0・符号・空白・カンマ等は不可）。 */
const GENRE_HEADER = /^[1-9]\d{0,5}$/;

/** ヘッダー値を検証してIDにする。種類に合わない・未知のIDはnull。 */
export function parseRefillGenre(v: unknown, filter: Filter): number | null {
  if (typeof v !== 'string' || !GENRE_HEADER.test(v)) return null;
  const id = Number(v);
  return isRefillGenreFor(id, filter) ? id : null;
}

/** 種類に合う実TMDBジャンルIDか（16・架空・映画にTV専用等は不可）。 */
export function isRefillGenreFor(id: unknown, filter: Filter): id is number {
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id === REFILL_ANIMATION_GENRE_ID) return false;
  const m = REFILL_MOVIE_GENRE_IDS.has(id);
  const t = REFILL_TV_GENRE_IDS.has(id);
  if (filter === 'movie') return m;
  if (filter === 'tv') return t;
  return m || t;
}

/**
 * ジャンル指定時に使う枠とwith_genres（AND）。映画=movie、ドラマ=tv+18、アニメ=JPアニメ枠(+16はjapaneseAnime側)、
 * all=対象媒体のmovie/tv（TV専用IDはtvだけ）。
 */
export function genreSlots(filter: Filter, genreId: number): { readonly slot: SlotName; readonly withGenres: readonly number[] }[] {
  if (!isRefillGenreFor(genreId, filter)) return [];
  const m = REFILL_MOVIE_GENRE_IDS.has(genreId);
  const t = REFILL_TV_GENRE_IDS.has(genreId);
  switch (filter) {
    case 'movie':
      return [{ slot: 'movie', withGenres: [genreId] }];
    case 'tv':
      return [{ slot: 'tv', withGenres: genreId === REFILL_DRAMA_GENRE_ID ? [genreId] : [REFILL_DRAMA_GENRE_ID, genreId] }];
    case 'anime':
      return [
        ...(m ? [{ slot: 'animeMovie' as const, withGenres: [genreId] }] : []),
        ...(t ? [{ slot: 'animeTv' as const, withGenres: [genreId] }] : []),
      ];
    case 'all':
      return [
        ...(m ? [{ slot: 'movie' as const, withGenres: [genreId] }] : []),
        ...(t ? [{ slot: 'tv' as const, withGenres: [genreId] }] : []),
      ];
  }
}

/** ジャンル別カーソルの初期値（対象枠は1ページ目から、対象外の枠はdone）。 */
export function initialGenreCursors(filter: Filter, genreId: number): RefillCursors {
  const used = new Set<SlotName>(genreSlots(filter, genreId).map((g) => g.slot));
  return Object.fromEntries(SLOT_ORDER.map((s) => [s, { nextPage: 1, done: !used.has(s) }])) as unknown as RefillCursors;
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
  /** カタログに格納済みの有効なprovider ID全て（OR）。旧カタログは単一ID。 */
  readonly providerIds: readonly number[];
  readonly page: number;
  readonly japaneseAnime?: { readonly animationGenreId: number };
  /** ジャンル指定時のwith_genres（AND）。 */
  readonly withGenres?: readonly number[];
}

/** コールバックの結果。budget=予約できなかった（呼んでいない）。 */
export type RefillDiscoverOutcome =
  | { readonly ok: true; readonly page: DiscoverPage }
  | { readonly ok: false; readonly reason: 'budget' | 'rate_limited' | 'upstream'; readonly retryAt?: number };

export interface RefillInput {
  /** 検証済みの現行カタログ（初回版または.rN）。 */
  readonly base: Catalog;
  readonly filter: Filter;
  /** ジャンル指定時はジャンル別カーソル、それ以外は通常カーソル。 */
  readonly cursors: RefillCursors;
  /** 検証済みのTMDBジャンルID（任意）。指定時はgenreSlotsの枠・条件だけを使う。 */
  readonly genreId?: number;
  /** 初回バッチでgenre一覧と照合済みのAnimation ID。 */
  readonly animationGenreId: number;
  readonly now: number;
  /** 各Discoverの直前に呼ばれる。呼出し側が予算を予約してから上流を呼ぶ。 */
  readonly discover: (req: RefillDiscoverRequest) => Promise<RefillDiscoverOutcome>;
  /** Discoverの上限（任意。1〜MAX_DISCOVER_PER_REFILLに丸める。既定3）。 */
  readonly maxDiscover?: number;
  /**
   * 任意（Cron用・全種類・ジャンルなし）。movie/tvが両方未終端ならその2枠だけ、片方が終端なら残りの枠とアニメ枠、
   * 全枠終端なら呼ばない。
   */
  readonly preferPrimary?: boolean;
  /**
   * 任意（preferPrimary時だけ）。Cron 5分枠の番号。1枠1ページでも偏らないように使う:
   * - movie/tvのページが同点なら先に取る方を1時間（12枠）ごとに入れ替える（毎時の公開枠が片方に固定されない）。
   * - 片方が終端で1ページだけの枠は、残りの一般枠とアニメ枠の優先を4枠ごとに入れ替える。
   */
  readonly cronSlot?: number;
  /**
   * 任意。Discoverが全て成功し新規追加があったとき、新規の先頭1作品だけに1回呼ぶ（予約は呼出し側）。
   * 単社ならそのキー、それ以外（省略・失敗・予約不可）はnull。例外もnull扱い。既存作品には呼ばない。
   * 複合照会では単社判定と公式予告を独立に返せる（片方null・不正でも他方は付与）。
   */
  readonly lookupSole?: (work: Work, providerIds: readonly number[]) => Promise<SoleJpService | SoleLookup | null>;
}

/** 複合照会の結果（各欄は独立。null/省略=付けない）。 */
export interface SoleLookup {
  readonly soleJpService?: SoleJpService | null;
  /** 同じ応答で個別に確認できた対象サービス（空配列=対象なし確認済み、null/省略=未確認）。 */
  readonly jpServices?: readonly SoleJpService[] | null;
  readonly youtubeTrailerId?: string | null;
  /** videos部が有効だったか（false=予告の有無は未確認。単社は使える）。省略はtrue扱い。 */
  readonly trailerChecked?: boolean;
  /** 同じ複合応答の作品詳細（長期DBの期限前更新だけが使う）。 */
  readonly details?: DiscoverItem | null;
  /** 映画のみ。同じ複合応答の上映時間・監督（null/省略=付けない）。長期DBだけに保存する。 */
  readonly movieInfo?: MovieInfo | null;
}

/**
 * normalized: 今回取得したページを正規化した全作品（既存カタログとの重複除外・1000件/1MiBの切捨て前）。
 * 長期DBへの保存用（取りこぼし防止）。上流を呼ばなかった・正規化できなかった場合は省略。
 */
export type RefillResult =
  | {
      readonly kind: 'catalog';
      readonly catalog: Catalog;
      readonly body: string;
      readonly cursors: RefillCursors;
      readonly added: number;
      readonly calls: number;
      readonly normalized?: readonly Work[];
    }
  /** 追加できる作品が無い（終端・上限・新規0件）。 */
  | { readonly kind: 'exhausted'; readonly cursors: RefillCursors; readonly calls: number; readonly normalized?: readonly Work[] }
  | {
      readonly kind: 'error';
      readonly reason: 'invalid_base' | 'expired' | 'budget' | 'rate_limited' | 'upstream' | 'invalid_output';
      readonly cursors: RefillCursors;
      readonly calls: number;
      readonly retryAt?: number;
      readonly normalized?: readonly Work[];
    };

/** 1〜10個・正の安全整数・重複なしのときだけ配列を返す。 */
function validProviderIds(v: unknown): readonly number[] | null {
  if (!Array.isArray(v) || v.length < 1 || v.length > 10) return null;
  const seen = new Set<number>();
  for (const id of v as unknown[]) {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 || seen.has(id)) return null;
    seen.add(id);
  }
  return [...seen];
}

function pickSlot(cursors: Record<SlotName, SlotCursor>, slots: readonly SlotName[], used: ReadonlyMap<SlotName, number>): SlotName | null {
  let best: SlotName | null = null;
  for (const s of slots) {
    const c = cursors[s];
    if (c.done || c.nextPage > MAX_SLOT_PAGE) continue;
    if (best === null || (used.get(s) ?? 0) < (used.get(best) ?? 0)) best = s;
  }
  return best;
}

/** Cron用: この回で使用の少ない枠→groupsの前の組→次ページが小さい枠→並び順、の順に選ぶ。 */
function pickBalanced(
  cursors: Record<SlotName, SlotCursor>,
  groups: readonly (readonly SlotName[])[],
  used: ReadonlyMap<SlotName, number>,
): SlotName | null {
  const uses = (s: SlotName): number => used.get(s) ?? 0;
  const live = groups.flatMap((slots, group) =>
    slots.filter((s) => !cursors[s].done && cursors[s].nextPage <= MAX_SLOT_PAGE).map((slot) => ({ slot, group })),
  );
  live.sort((a, b) => uses(a.slot) - uses(b.slot) || a.group - b.group || cursors[a.slot].nextPage - cursors[b.slot].nextPage);
  return live[0]?.slot ?? null;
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
  const genre = input.genreId;
  if (genre !== undefined && !isRefillGenreFor(genre, filter)) return err('invalid_base');
  const withGenres = new Map<SlotName, readonly number[]>(
    genre === undefined ? [] : genreSlots(filter, genre).map((g) => [g.slot, g.withGenres] as const),
  );
  const slots: readonly SlotName[] = genre === undefined ? FILTER_SLOTS[filter] : [...withGenres.keys()];
  const expiresAt = Date.parse(base.expiresAt);
  if (!(input.now < expiresAt)) return err('expired');
  if (base.items.length >= MAX_ITEMS) return { kind: 'exhausted', cursors: snapshot(), calls };
  const movieProviders = validProviderIds(base.providerIds.movie);
  const tvProviders = validProviderIds(base.providerIds.tv);
  if (movieProviders === null || tvProviders === null) return err('invalid_base');

  // 1) Discover（最大3回、各回の前にコールバックが予算を予約）。失敗したら以降は呼ばない（自動再試行なし）。
  const pages = new Map<SlotName, DiscoverPage[]>();
  const used = new Map<SlotName, number>();
  let failure: Extract<RefillResult, { kind: 'error' }> | null = null;
  const md = input.maxDiscover;
  const maxDiscover = typeof md === 'number' && Number.isSafeInteger(md) ? Math.min(Math.max(md, 1), MAX_DISCOVER_PER_REFILL) : MAX_DISCOVER_PER_REFILL;
  const live = (s: SlotName): boolean => !cursors[s].done && cursors[s].nextPage <= MAX_SLOT_PAGE;
  const balanced = input.preferPrimary === true && genre === undefined && filter === 'all';
  const cs = input.cronSlot;
  const cronSlot = typeof cs === 'number' && Number.isSafeInteger(cs) && cs >= 0 ? cs : 0;
  const general: readonly SlotName[] = Math.floor(cronSlot / 12) % 2 === 1 ? ['tv', 'movie'] : ['movie', 'tv'];
  const animes: readonly SlotName[] = ['animeMovie', 'animeTv'];
  // 1ページだけの枠で一般枠が常に先だとアニメが進まないため、4枠ごとに優先を替える（1/2ページの周期と重ならない）。
  const animeFirst = maxDiscover === 1 && Math.floor(cronSlot / 4) % 2 === 1;
  while (calls < maxDiscover) {
    const primaryOnly = balanced && live('movie') && live('tv');
    const slot = balanced
      ? pickBalanced(cursors, primaryOnly ? [general] : animeFirst ? [animes, general] : [general, animes], used)
      : pickSlot(cursors, slots, used);
    if (slot === null) break;
    const cur = cursors[slot];
    const mediaType = SLOT_MEDIA_TYPE[slot];
    const anime = slot === 'animeMovie' || slot === 'animeTv';
    const out = await input.discover({
      slot,
      mediaType,
      providerIds: mediaType === 'movie' ? movieProviders : tvProviders,
      page: cur.nextPage,
      ...(anime ? { japaneseAnime: { animationGenreId: input.animationGenreId } } : {}),
      ...(withGenres.has(slot) ? { withGenres: withGenres.get(slot) as readonly number[] } : {}),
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
  let normalized: Work[] = [];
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
    if (built.ok) {
      normalized = [...built.catalog.items];
      fresh = normalized.filter((w) => !existing.has(w.key));
    }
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
  const norm = normalized.length > 0 ? { normalized } : {};
  if (added === 0) {
    if (failure !== null) return { ...failure, cursors: snapshot(), calls, ...norm };
    return { kind: 'exhausted', cursors: snapshot(), calls, ...norm };
  }

  const catalog: Catalog = { ...base, version: next, items };
  const body = JSON.stringify(catalog);
  const check = parseCatalogJson(body);
  if (!check.ok || utf8ByteLength(body) > MAX_CATALOG_BYTES) return { ...err('invalid_output'), ...norm } as RefillResult;
  const plain: RefillResult = { kind: 'catalog', catalog: check.catalog, body, cursors: snapshot(), added, calls, ...norm };

  // 4) 任意: 新規の先頭1作品だけ単社判定（失敗・省略でも通常補充はそのまま返す）。
  if (input.lookupSole === undefined || failure !== null) return plain;
  const first = items[base.items.length] as Work;
  let found: unknown = null;
  try {
    found = await input.lookupSole(first, first.mediaType === 'movie' ? movieProviders : tvProviders);
  } catch {
    found = null;
  }
  const extras: { soleJpService?: SoleJpService; youtubeTrailerId?: string } = {};
  if (typeof found === 'string') {
    if (isSoleJpService(found)) extras.soleJpService = found;
  } else if (found !== null && typeof found === 'object') {
    const f = found as Record<string, unknown>;
    if (isSoleJpService(f['soleJpService'])) extras.soleJpService = f['soleJpService'];
    if (isYoutubeTrailerId(f['youtubeTrailerId'])) extras.youtubeTrailerId = f['youtubeTrailerId'];
  }
  if (extras.soleJpService === undefined && extras.youtubeTrailerId === undefined) return plain;
  const tagged: Work[] = [...items];
  tagged[base.items.length] = { ...first, ...extras };
  const body2 = JSON.stringify({ ...catalog, items: tagged } satisfies Catalog);
  const check2 = parseCatalogJson(body2);
  if (!check2.ok || utf8ByteLength(body2) > MAX_CATALOG_BYTES) return plain;
  return { kind: 'catalog', catalog: check2.catalog, body: body2, cursors: snapshot(), added, calls, ...norm };
}
