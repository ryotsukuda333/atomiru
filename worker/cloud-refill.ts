// Cloudflare版 POST /api/refill のDO内ロジック（純粋・注入式）。T16のPC版と同じ契約:
//   200=新しい累積版（またはbehind要求への最新版）、204=追加なし、409=version不一致、
//   429=日次上限/上流429（Retry-After）、503=準備中・無効・上流失敗。
// 予算は既存coordinatorの KEYS.day(今日JST).normal/total・KEYS.notBefore・KEYS.lastSendAt を共有し、
// 各Discoverの直前にtransactionで予約する（返却なし・自動再試行なし）。通常枠は全ユーザー共通で
// NORMAL_DAILY_LIMIT（600/JST日）。カタログの期限当日は初回ジョブ用に未使用NORMAL_JOB_LIMIT（18）だけ残す。
// 直列化・同一version要求の合流はこのクラスのインスタンス（=単一DO）内で行う。
// 5分ごとのCronはDiscover 1〜2回だけ（長期DBの未確認件数で自動配分: cronDiscoverPages）。旧Cronの新規先頭1作品の複合照会（単社+予告）は廃止し、
// 照会ロジック（createSoleLookup）は毎5分の予告付与（enrich、独立11520/JST日枠。旧DayRecord.soleも合算）で使う。
// 1枠の付与件数はDO SQLiteの書込行の実測予算（row-budget.ts）で0〜ENRICH_MAX_PER_RUN件。計測なしは既定のENRICH_PER_RUN件。
import { toJstDate } from '../src/domain/time';
import type { Catalog, Filter, Work } from '../src/domain/types';
import { MAX_CATALOG_BYTES, MAX_ITEMS, isSoleJpService, isYoutubeTrailerId, parseCatalogJson, utf8ByteLength } from '../src/domain/validate';
import {
  DAILY_LIMIT,
  KEYS,
  MAX_CURSOR_PAGE,
  MIN_KV_EXPIRATION_REMAINING_MS,
  MIN_SEND_INTERVAL_MS,
  NORMAL_DAILY_LIMIT,
  NORMAL_JOB_LIMIT,
  SLOT_ORDER,
  SOLE_LOOKUP_DAILY_LIMIT,
  type CoordinatorStore,
  type DayRecord,
  type JobRecord,
  type RefillSeed,
  type StoreTx,
  type UpstreamGate,
} from './coordinator';
import {
  compareRequestedVersion,
  initialGenreCursors,
  isRefillFilter,
  isRefillGenreFor,
  isValidCursors,
  nextRefillVersion,
  parseRefillVersion,
  refillCatalog,
  type RefillCursors,
  type RefillDiscoverOutcome,
  type SoleLookup,
} from './refill';
import { candidateKeys, checkKvMetadata } from './read-catalog';
import { normalizeRefreshedWork } from './catalog-builder';
import { jpServicesFromWatchProviders, soleJpServiceFromWatchProviders, type TmdbAdapter } from './tmdb-adapter';
import { catalogKvKey, type CatalogKvMetadata, type KvReadPort } from './types';
import type { LibraryEnrichTarget, LibraryPort } from './library';
import { B_MOVIE_MAX_PAGE, bMovieNextPage, beginBMovieUpgrade, isBMovieSlot, recordBMovies, stepBMovieUpgrade } from './b-movies';

export const REFILL_PATH = '/internal/refill';
/** Cron（scheduled）からDO binding経由でだけ呼ぶ内部ルート。公開ルートは無い。 */
export const CRON_REFILL_PATH = '/internal/cron-refill';
/** 日中（JST 22時より前）にCronが残しておく手動補充分の通常枠（=手動のJST日上限）。 */
export const MANUAL_RESERVE_NORMAL = 6;
/** 手動（オンデマンド）補充の全ユーザー合計Discover上限（JST日）。Cron分を食い尽くさない。 */
export const MANUAL_DAILY_LIMIT = MANUAL_RESERVE_NORMAL;
/** 手動補充の日次送信予約数（JST日ごと）。 */
export const MANUAL_DAY_PREFIX = 'refill:manual:';
export function manualDayKey(date: string): string {
  return `${MANUAL_DAY_PREFIX}${date}`;
}
/** Cron 1枠あたりの新規補充Discover上限（288枠×2=576/JST日）。 */
export const CRON_DISCOVER_PER_SLOT = 2;
/** 未確認がこの件数以下なら毎枠2ページ。 */
export const BACKLOG_LOW = 20;
/** 未確認がこの件数以下（BACKLOG_LOW超）なら1と2を交互。 */
export const BACKLOG_MID = 100;
/** 未確認がこの件数以下（BACKLOG_MID超）なら4枠に1回だけ2ページ。超えたら毎枠1ページ。 */
export const BACKLOG_HIGH = 500;
/** 未確認件数の数え上げ上限（これ以上は区別しない）。 */
export const BACKLOG_COUNT_CAP = BACKLOG_HIGH + 1;

/**
 * 詳細未確認の件数とCron 5分枠の番号から、この枠の新規Discoverページ数（1か2）を決める。
 * 減らした分の書込行は、row-budget.tsの実測予算を通じてそのまま詳細確認へ回る。件数不明・不正は1。
 */
export function cronDiscoverPages(pending: number | null, slot: number): 1 | 2 {
  if (pending === null || !Number.isSafeInteger(pending) || pending < 0 || !Number.isSafeInteger(slot) || slot < 0) return 1;
  if (pending <= BACKLOG_LOW) return 2;
  if (pending <= BACKLOG_MID) return slot % 2 === 0 ? 2 : 1;
  if (pending <= BACKLOG_HIGH) return slot % 4 === 0 ? 2 : 1;
  return 1;
}
/** 最後に新規補充を始めたCron 5分枠の番号（重複Cronの永続抑止）。 */
export const REFILL_LAST_SLOT_KEY = 'refill:lastSlot';
/** このJST時刻以降のCronは手動分の取り置きを解いて余りを使う（22時台・23時台）。 */
export const RESERVE_RELEASE_JST_HOUR = 22;
export const MAX_REFILL_VERSION_CHARS = 64;
/** 旧WorkerからDO binding経由でだけ呼ぶ予告/単社付与の内部ルート。公開ルートは無い。 */
export const CRON_ENRICH_PATH = '/internal/cron-enrich';
/** 予告付与ルートへ渡すcontroller.scheduledTime（ms）。 */
export const SCHEDULED_TIME_HEADER = 'X-Scheduled-Time';
/** 件数の指定が無い（書込行を計測できない注入・旧経路）ときの1回の照会数（保守的な既定）。 */
export const ENRICH_PER_RUN = 4;
/** 1回の予告付与Cronで照会する最大作品数（新規Discover2+40でFreeのsubrequest50未満）。 */
export const ENRICH_MAX_PER_RUN = 40;
/** 予告付与の全ユーザー合計の送信予約上限（JST日・失敗込み・旧day.soleを含む。288枠×40）。通常600・検証80とは独立。 */
export const ENRICH_DAILY_LIMIT = 288 * ENRICH_MAX_PER_RUN;
/** Cron開始からこの時間を超えたら残りの照会を中止する。 */
export const ENRICH_DEADLINE_MS = 240_000;
/** 短期版の未確認が多くても長期DBへ毎回回す最低枠（残り枠のこの割合、最低1件）。 */
export const ENRICH_LONG_SHARE_DIVISOR = 8;

export interface EnrichOptions {
  /** この枠の照会件数（0〜ENRICH_MAX_PER_RUN）。省略は既定ENRICH_PER_RUN。 */
  readonly limit?: number;
  /** Cronの開始時刻（ENRICH_DEADLINE_MSの起点。省略は付与の開始時刻）。 */
  readonly startedAtMs?: number;
}
/** 同じ作品の照会失敗（429以外）をこの回数まで数え、達したら確認済み扱いで後続へ進む。 */
export const ENRICH_MAX_FAILURES = 2;
/** Cron 5分枠の長さ。 */
export const CRON_SLOT_MS = 5 * 60 * 1000;
/** Cron補充の結果を公開KVへ反映するUTC分（他の枠は長期DBだけに保存し、KV書込みを毎時に抑える）。 */
export const HOURLY_REFILL_UTC_MINUTE = 35;
/** 予告付与の進捗（系列・確認済み作品key・失敗回数）。DO内部だけに置き、期限で消す。 */
export const ENRICH_PROGRESS_KEY = 'enrich:progress';
/** 予告付与の日次送信予約数（JST日ごと）。 */
export const ENRICH_DAY_PREFIX = 'enrich:day:';
/** 1回の付与Cronのうち長期DBの期限前更新（120日以上150日未満）に使う最大件数（1枠の照会件数の内数）。 */
export const REFRESH_PER_RUN = 2;
/** 期限前更新の送信予約上限（JST日・失敗込み。ENRICH_DAILY_LIMITの内数）。 */
export const REFRESH_DAILY_LIMIT = 500;
/** 期限前更新の日次送信予約数（JST日ごと）。 */
export const ENRICH_REFRESH_DAY_PREFIX = 'enrich:refresh:';
export function enrichRefreshDayKey(date: string): string {
  return `${ENRICH_REFRESH_DAY_PREFIX}${date}`;
}
/** 最後に処理を始めたCron 5分枠の番号（重複Cronの永続抑止）。 */
export const ENRICH_LAST_SLOT_KEY = 'enrich:lastSlot';

export interface EnrichProgress {
  base: string;
  expiresAtMs: number;
  /** 確認済み（付与・両方なし・失敗上限）の作品key。 */
  done: string[];
  /** 429以外の失敗回数（上限未満のもの）。 */
  failed: Record<string, number>;
  /** doneのうち失敗上限で打ち切った作品key（旧データには無い）。 */
  gaveUp?: string[];
}

export function enrichDayKey(date: string): string {
  return `${ENRICH_DAY_PREFIX}${date}`;
}

/** この枠のCron補充結果を公開KVへ反映するか（UTC分35だけ。他は長期DBだけ）。 */
export function isKvPublishSlot(scheduledTimeMs: number): boolean {
  return new Date(scheduledTimeMs).getUTCMinutes() === HOURLY_REFILL_UTC_MINUTE;
}

export type EnrichOutcome =
  | { readonly kind: 'skip'; readonly reason: string }
  | { readonly kind: 'enriched'; readonly checked: number; readonly changed: number; readonly stopped: string | null };
const DAY_MS = 24 * 60 * 60 * 1000;
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** JSTの時（0〜23）。 */
export function jstHour(nowMs: number): number {
  return new Date(nowMs + JST_OFFSET_MS).getUTCHours();
}

/** Cronが残す通常枠。日中は手動分6回を優先し、JST22/23時は0（余りを使い切る）。 */
export function scheduledReserve(nowMs: number): number {
  return jstHour(nowMs) >= RESERVE_RELEASE_JST_HOUR ? 0 : MANUAL_RESERVE_NORMAL;
}

/** KVの有効版の有無。読取り失敗があり有効版も見つからなければunknown（未作成と断定しない）。 */
export type KvProbe = 'valid' | 'missing' | 'unknown';

export async function probeCatalogKv(kv: KvReadPort, nowMs: number): Promise<KvProbe> {
  if (!Number.isFinite(nowMs)) return 'unknown';
  let failed = false;
  for (const key of candidateKeys(nowMs)) {
    let entry: { readonly value: ReadableStream<Uint8Array> | null; readonly metadata: unknown };
    try {
      entry = await kv.getWithMetadata(key, 'stream');
    } catch {
      failed = true;
      continue;
    }
    if (entry.value === null) continue;
    void entry.value.cancel().catch(() => {});
    if (checkKvMetadata(entry.metadata, key.slice('catalog:jp:'.length), nowMs) !== null) return 'valid';
  }
  return failed ? 'unknown' : 'missing';
}

/** Cron 1回の結果。registerはDO側でregister({allowVerify:false})を行う指示。 */
export type ScheduledOutcome =
  | { readonly kind: 'skip'; readonly reason: string }
  | { readonly kind: 'register' }
  | { readonly kind: 'refill'; readonly reply: RefillReply };

export interface RefillState {
  version: string;
  body: string;
  animationGenreId: number;
  expiresAtMs: number;
  cursors: RefillCursors;
}

/** ジャンル別カーソルのキー接頭辞（作品情報は持たない）。 */
export const GENRE_CURSOR_PREFIX = 'refill:genre:';

/** 版系列（初回版）+種類+ジャンルごとのカーソル。通常カーソルとは独立。期限はseedと同じ。 */
export interface GenreCursorRecord {
  base: string;
  filter: Filter;
  genreId: number;
  expiresAtMs: number;
  cursors: RefillCursors;
}

export function genreCursorKey(base: string, filter: Filter, genreId: number): string {
  return `${GENRE_CURSOR_PREFIX}${base}:${filter}:${genreId}`;
}

export interface CloudRefillDeps {
  readonly store: CoordinatorStore;
  readonly now: () => number;
  readonly gate: UpstreamGate;
  readonly createAdapter: () => TmdbAdapter;
  /** readCatalog経由で現在の有効KV本文（なければnull）。 */
  readonly readBase: () => Promise<string | null>;
  readonly kvGetMetadata: (key: string) => Promise<unknown>;
  readonly kvPut: (key: string, value: string, options: { expiration: number; metadata: CatalogKvMetadata }) => Promise<void>;
  readonly sleep: (ms: number) => Promise<void>;
  /** Cron用。KVの有効版の有無（未指定はunknown=登録しない）。 */
  readonly probeKv?: () => Promise<KvProbe>;
  /**
   * 任意。長期作品DB。毎5分の予告付与・新規補充で最新版を解決したときに差分取り込みする。
   * 追加した新作品だけを upsert で別途投入できる。障害は握りつぶす（現行サイトを維持）。
   */
  readonly library?: LibraryPort;
}

export interface RefillReply {
  readonly status: number;
  readonly body?: string;
  readonly error?: string;
  readonly retryAfterSec?: number;
}

/** 公開ルートで検証済みの値だけを受ける。 */
export function isValidRefillVersion(v: unknown): v is string {
  return typeof v === 'string' && v.length <= MAX_REFILL_VERSION_CHARS && parseRefillVersion(v) !== null;
}

function num(tx: StoreTx, key: string): number {
  const v = tx.get(key);
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function secs(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000));
}

function untilNextJstMidnight(now: number): number {
  return Date.parse(`${toJstDate(now)}T00:00:00+09:00`) + DAY_MS - now;
}

/** 版が今日（JST）中に期限切れになるか。そうなら次の初回取得（最大18回）の分を今日の枠に残す。 */
export function expiresBeforeNextJstMidnight(expiresAtMs: number, now: number): boolean {
  return expiresAtMs < now + untilNextJstMidnight(now);
}

/** 期限当日に初回ジョブ用として残す未使用の通常枠。 */
export const INITIAL_JOB_RESERVE_NORMAL = NORMAL_JOB_LIMIT;

/** 期限当日の取り置きで断る429。期限が来て新しい版が出るまで待たせる。 */
function expiringReply(expiresAtMs: number, now: number): RefillReply {
  return { status: 429, error: 'catalog_expiring', retryAfterSec: secs(expiresAtMs - now) };
}

/** 当日の振替消化数（旧記録・不正値は0）。次の別処理用に保持。 */
function soleUsed(day: DayRecord): number {
  const v = day.sole;
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0;
}

/** 予告付与のJST日の使用数（専用カウンター＋旧day.sole）。 */
function enrichUsed(tx: StoreTx, date: string): number {
  const day = tx.get(KEYS.day(date)) as DayRecord | undefined;
  return num(tx, enrichDayKey(date)) + (day === undefined ? 0 : soleUsed(day));
}

/** 補充が使える通常枠の上限（手動/Cronの取り置きを除く。期限当日は初回用18も除く）。 */
export function normalCap(reserve: number, expiringToday = false): number {
  return NORMAL_DAILY_LIMIT - reserve - (expiringToday ? INITIAL_JOB_RESERVE_NORMAL : 0);
}

/** カタログが件数上限に達していれば追加取得しない。 */
function catalogFull(body: string): boolean {
  const p = parseCatalogJson(body);
  return p.ok && p.catalog.items.length >= MAX_ITEMS;
}

type Resolved =
  | { readonly kind: 'error'; readonly reply: RefillReply }
  | { readonly kind: 'ok'; readonly kvBody: string; readonly kvVersion: string; readonly latest: RefillState | null };

/** 通常ジョブが進行中/公開中なら、cursor・予算の競合を避けてrefillしない。 */
function jobRunning(tx: StoreTx): boolean {
  return tx.keys('job:').some((k) => {
    const j = tx.get(k) as JobRecord | undefined;
    return j?.status === 'active' || j?.status === 'publishing';
  });
}

/** 期限を越えたrefill種・状態を消す（作品情報をexpiresAtより長く残さない）。 */
export function purgeExpiredRefill(tx: StoreTx, now: number): void {
  const seed = tx.get(KEYS.refillSeed) as RefillSeed | undefined;
  if (seed !== undefined && !(now < seed.expiresAtMs)) tx.delete(KEYS.refillSeed);
  const st = tx.get(KEYS.refillState) as RefillState | undefined;
  if (st !== undefined && !(now < st.expiresAtMs)) tx.delete(KEYS.refillState);
  // ジャンル別カーソル: 期限切れ・種なし・別系列（新しい初回版で置換済み）を消す。
  const seedNow = tx.get(KEYS.refillSeed) as RefillSeed | undefined;
  const seedBase = seedNow === undefined ? null : parseRefillVersion(seedNow.version)?.base ?? null;
  for (const k of tx.keys(GENRE_CURSOR_PREFIX)) {
    const g = tx.get(k) as Partial<GenreCursorRecord> | undefined;
    if (typeof g?.expiresAtMs !== 'number' || !(now < g.expiresAtMs) || seedBase === null || g.base !== seedBase) tx.delete(k);
  }
  // 予告付与の進捗: 期限切れ・種なし・別系列を消す（r番号の変化では消さない）。日次予約数は今日（JST）以外を消す。
  const ep = tx.get(ENRICH_PROGRESS_KEY) as Partial<EnrichProgress> | undefined;
  if (ep !== undefined && (typeof ep.expiresAtMs !== 'number' || !(now < ep.expiresAtMs) || seedBase === null || ep.base !== seedBase)) {
    tx.delete(ENRICH_PROGRESS_KEY);
  }
  const today = enrichDayKey(toJstDate(now));
  for (const k of tx.keys(ENRICH_DAY_PREFIX)) if (k !== today) tx.delete(k);
  const todayRefresh = enrichRefreshDayKey(toJstDate(now));
  for (const k of tx.keys(ENRICH_REFRESH_DAY_PREFIX)) if (k !== todayRefresh) tx.delete(k);
  const todayManual = manualDayKey(toJstDate(now));
  for (const k of tx.keys(MANUAL_DAY_PREFIX)) if (k !== todayManual) tx.delete(k);
}

/** 残っているrefill種・状態・ジャンル別カーソルの最も早い期限（alarm用）。 */
export function nextRefillExpiry(store: CoordinatorStore): number | null {
  return store.transaction((tx) => {
    const a = (tx.get(KEYS.refillSeed) as RefillSeed | undefined)?.expiresAtMs;
    const b = (tx.get(KEYS.refillState) as RefillState | undefined)?.expiresAtMs;
    const gs = tx.keys(GENRE_CURSOR_PREFIX).map((k) => (tx.get(k) as Partial<GenreCursorRecord> | undefined)?.expiresAtMs);
    const e = (tx.get(ENRICH_PROGRESS_KEY) as Partial<EnrichProgress> | undefined)?.expiresAtMs;
    const xs = [a, b, e, ...gs].filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
    return xs.length === 0 ? null : Math.min(...xs);
  });
}

/** B映画枠の正規化結果から映画だけ（空ならundefined）。 */
function bMovieWorks(works: readonly Work[] | undefined): Work[] | undefined {
  const movies = (works ?? []).filter((w) => w.mediaType === 'movie');
  return movies.length > 0 ? movies : undefined;
}

export class CloudRefill {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly inflight = new Map<string, Promise<RefillReply>>();

  constructor(private readonly deps: CloudRefillDeps) {}

  /**
   * 直列化し、同一versionの同時要求は1回の処理に合流させる（ジャンル有無を問わず共通の累積版に追記するため）。
   * genreIdは任意。指定時は種類に合う実IDだけ（それ以外は400）。
   */
  handle(
    version: string,
    filter: Filter,
    genreId?: number | null,
    opts: {
      readonly reserveNormal?: number;
      readonly cron?: boolean;
      readonly dbOnly?: boolean;
      readonly maxDiscover?: number;
      readonly cronSlot?: number;
      /** 実Cron（scheduled）のDB専用枠だけが立てる。B映画の移行パスに使ってよい枠。 */
      readonly bUpgrade?: boolean;
    } = {},
  ): Promise<RefillReply> {
    if (!isValidRefillVersion(version) || !isRefillFilter(filter)) return Promise.resolve({ status: 400, error: 'invalid_request' });
    if (genreId != null && !isRefillGenreFor(genreId, filter)) return Promise.resolve({ status: 400, error: 'invalid_genre' });
    const genre = genreId ?? undefined;
    const r = opts.reserveNormal;
    const reserve = typeof r === 'number' && Number.isSafeInteger(r) ? Math.min(Math.max(r, 0), NORMAL_DAILY_LIMIT) : 0;
    // Cron由来（22時以降の取り置き0も含む）か。合流の可否だけに使う（Cronも照会はしない）。
    const cron = opts.cron === true;
    const existing = cron ? undefined : this.inflight.get(version);
    if (existing !== undefined) return existing;
    const p = this.chain
      .then(() =>
        this.run(version, filter, genre, reserve, cron, opts.dbOnly === true && cron, opts.maxDiscover, opts.cronSlot, opts.bUpgrade === true && cron),
      )
      .catch((): RefillReply => ({ status: 503, error: 'refill_unavailable', retryAfterSec: 60 }));
    this.chain = p;
    // 取り置き付き（Cron）の処理には手動要求を合流させない（手動が取り置き分の429を受けないため）。
    // 後続の手動要求は直列化の後に最新版を受け取る（behind=上流なし）か、自分の枠で続ける。
    if (reserve > 0 || cron) return p;
    this.inflight.set(version, p);
    void p.finally(() => {
      if (this.inflight.get(version) === p) this.inflight.delete(version);
    });
    return p;
  }

  /** 長期DBへ差分取り込み（任意・失敗しても何もしない）。 */
  private syncLibrary(catalog: Catalog | string | null): void {
    const lib = this.deps.library;
    if (lib === undefined || catalog === null) return;
    try {
      let cat: Catalog;
      if (typeof catalog === 'string') {
        const p = parseCatalogJson(catalog);
        if (!p.ok) return;
        cat = p.catalog;
      } else cat = catalog;
      const now = this.deps.now();
      lib.syncCatalog(cat, now);
      lib.purge(now);
    } catch {
      // 長期DBの障害は現行の補充・付与に影響させない。
    }
  }

  /**
   * Discoverで実際に取得・正規化した作品を長期DBへ（任意・失敗しても何もしない）。
   * 時刻は成功した最も早い送信時刻。既存カタログ由来の予告IDは引き継ぐ（Discoverは予告を持たない）。
   */
  private saveDiscovered(works: readonly Work[] | undefined, fetchedAt: number | null, base: Catalog): void {
    const lib = this.deps.library;
    if (lib === undefined || works === undefined || works.length === 0 || fetchedAt === null) return;
    try {
      const at = new Date(fetchedAt).toISOString();
      const known = new Map(base.items.map((w) => [w.key, w] as const));
      const entries = works.map((w) => {
        const trailer = known.get(w.key)?.youtubeTrailerId;
        return { work: w.youtubeTrailerId === undefined && trailer !== undefined ? { ...w, youtubeTrailerId: trailer } : w, sourceFetchedAt: at };
      });
      lib.upsert(entries, this.deps.now());
    } catch {
      // 長期DBの障害は現行の補充に影響させない。
    }
  }

  /** 現在のKV有効版と、DO状態/seedから決まる最新の累積版（無ければnull）。 */
  private async resolveLatest(): Promise<Resolved> {
    const { store } = this.deps;
    const kvBody = await this.deps.readBase();
    const kvParsed = kvBody === null ? null : parseCatalogJson(kvBody);
    if (kvBody === null || kvParsed === null || !kvParsed.ok) {
      return { kind: 'error', reply: { status: 503, error: 'catalog_preparing', retryAfterSec: 60 } };
    }
    const kvCat = kvParsed.catalog;
    const kvVer = parseRefillVersion(kvCat.version);
    if (kvVer === null) return { kind: 'error', reply: { status: 503, error: 'refill_unavailable', retryAfterSec: 60 } };

    // 最新の累積版を決める（DO状態がKVより新しければDO状態）。
    const { seed, state } = store.transaction((tx) => ({
      seed: tx.get(KEYS.refillSeed) as RefillSeed | undefined,
      state: tx.get(KEYS.refillState) as RefillState | undefined,
    }));
    let latest: RefillState | null = null;
    const sv = state === undefined ? null : parseRefillVersion(state.version);
    if (state !== undefined && sv !== null && sv.base === kvVer.base && sv.revision >= kvVer.revision) {
      latest = state;
    } else if (seed !== undefined && seed.version === kvCat.version && isValidCursors(seed.cursors)) {
      latest = { version: kvCat.version, body: kvBody, animationGenreId: seed.animationGenreId, expiresAtMs: seed.expiresAtMs, cursors: seed.cursors };
    }
    return { kind: 'ok', kvBody, kvVersion: kvCat.version, latest };
  }

  /**
   * Cron 1回分。上流有効・有効版あり・通常ジョブ無し・notBefore外・通常枠に余り（日中は手動分6回を残す）のときだけ、
   * 最新版（DO状態かKV）に対して handle(latest, 'all') を1回実行する。KVの未作成/期限切れが確認でき、
   * 期限内のseedも無いときだけregister指示を返す（検証は作らない。DO側でallowVerify:false）。
   */
  async scheduled(scheduledTimeMs?: number, opts: { readonly allowDiscover?: boolean } = {}): Promise<ScheduledOutcome> {
    const { store } = this.deps;
    if (!this.deps.gate.enabled) return { kind: 'skip', reason: 'upstream_disabled' };
    const now = this.deps.now();
    if (!Number.isFinite(now)) return { kind: 'skip', reason: 'clock' };
    // 枠番号付き（毎5分Cron）は同じ5分枠（またはそれ以前）の重複を永続的に抑止し、UTC分35以外は長期DBだけに保存する。
    let dbOnly = false;
    let cronSlot: number | undefined;
    if (scheduledTimeMs !== undefined) {
      if (!Number.isSafeInteger(scheduledTimeMs) || Math.abs(now - scheduledTimeMs) > DAY_MS) return { kind: 'skip', reason: 'clock' };
      const slot = Math.floor(scheduledTimeMs / CRON_SLOT_MS);
      const dup = store.transaction((tx): boolean => {
        const last = tx.get(REFILL_LAST_SLOT_KEY);
        if (typeof last === 'number' && Number.isFinite(last) && slot <= last) return true;
        tx.put(REFILL_LAST_SLOT_KEY, slot);
        return false;
      });
      if (dup) return { kind: 'skip', reason: 'duplicate' };
      dbOnly = !isKvPublishSlot(scheduledTimeMs);
      cronSlot = slot;
    }
    // 書込行の大幅な赤字: この枠は新規補充もしない（上流0・DB書込みなし。枠番号だけ消費）。
    if (opts.allowDiscover === false) return { kind: 'skip', reason: 'row_budget' };
    store.transaction((tx) => purgeExpiredRefill(tx, now));
    const blocked = store.transaction((tx): string | null => {
      if (jobRunning(tx)) return 'busy';
      if (now < num(tx, KEYS.notBefore)) return 'rate_limited';
      return null;
    });
    if (blocked !== null) return { kind: 'skip', reason: blocked };

    let probe: KvProbe = 'unknown';
    try {
      if (this.deps.probeKv !== undefined) probe = await this.deps.probeKv();
    } catch {
      probe = 'unknown';
    }
    if (probe === 'unknown') return { kind: 'skip', reason: 'kv_unknown' };
    if (probe === 'missing') {
      // 正常版（期限内のseed）がある間は新規バッチでリセットしない。
      const seedLive = store.transaction((tx) => {
        const seed = tx.get(KEYS.refillSeed) as Partial<RefillSeed> | undefined;
        return typeof seed?.expiresAtMs === 'number' && now < seed.expiresAtMs;
      });
      return seedLive ? { kind: 'skip', reason: 'seed_live' } : { kind: 'register' };
    }

    const reserve = scheduledReserve(now);
    const usedNormal = store.transaction((tx): number | null => {
      const day = tx.get(KEYS.day(toJstDate(now))) as DayRecord | undefined;
      if (day === undefined) return 0;
      return day.normal < normalCap(reserve) && day.total < DAILY_LIMIT ? day.normal : null;
    });
    if (usedNormal === null) return { kind: 'skip', reason: 'budget' };

    const resolved = await this.resolveLatest();
    if (resolved.kind !== 'ok' || resolved.latest === null) return { kind: 'skip', reason: 'no_latest' };
    this.syncLibrary(resolved.latest.body);
    // 今日（JST）中に期限が来る版なら、次の初回バッチ用に未使用18回だけ残して続ける。
    if (expiresBeforeNextJstMidnight(resolved.latest.expiresAtMs, now) && usedNormal >= normalCap(reserve, true)) {
      return { kind: 'skip', reason: 'expiring_reserve' };
    }
    // カタログ満杯: 長期DBがあれば同じ予約経由でDiscover（最大2）を行いDBにだけ保存する（短期版は維持）。
    if (catalogFull(resolved.latest.body) && this.deps.library === undefined) return { kind: 'skip', reason: 'catalog_full' };
    if (dbOnly && this.deps.library === undefined) return { kind: 'skip', reason: 'kv_slot' };
    const reply = await this.handle(resolved.latest.version, 'all', null, {
      reserveNormal: reserve,
      cron: true,
      dbOnly,
      maxDiscover: this.discoverPages(cronSlot),
      ...(cronSlot !== undefined ? { cronSlot } : {}),
      // 枠時刻付きの実CronのDB専用枠だけ（KV公開枠・手動・枠時刻なしは不可）。
      ...(cronSlot !== undefined && dbOnly ? { bUpgrade: true } : {}),
    });
    if (reply.status === 200 && reply.body !== undefined) this.syncLibrary(reply.body);
    return { kind: 'refill', reply };
  }

  /** この枠のDiscover上限。枠時刻なし（旧Worker）・長期DBなしは従来の2、件数の取得失敗は1。 */
  private discoverPages(slot: number | undefined): number {
    const lib = this.deps.library;
    if (slot === undefined || lib === undefined) return CRON_DISCOVER_PER_SLOT;
    let pending: number | null = null;
    try {
      pending = lib.pendingCount?.(BACKLOG_COUNT_CAP) ?? null;
    } catch {
      pending = null;
    }
    return cronDiscoverPages(pending, slot);
  }

  private async run(
    version: string,
    filter: Filter,
    genre: number | undefined,
    reserve: number,
    cron: boolean,
    dbOnly = false,
    maxDiscover?: number,
    cronSlot?: number,
    bUpgradeSlot = false,
  ): Promise<RefillReply> {
    const { store } = this.deps;
    const start = this.deps.now();
    store.transaction((tx) => purgeExpiredRefill(tx, start));

    const resolved = await this.resolveLatest();
    if (resolved.kind === 'error') return resolved.reply;
    const { kvBody, latest } = resolved;
    if (latest === null) {
      // KVと一致しない旧版をrequestedに使わせない。
      const rel = compareRequestedVersion(version, resolved.kvVersion);
      if (rel === 'behind') return { status: 200, body: kvBody };
      if (rel === 'mismatch') return { status: 409, error: 'version_mismatch' };
      return { status: 503, error: 'refill_unavailable', retryAfterSec: 60 };
    }
    const rel = compareRequestedVersion(version, latest.version);
    if (rel === 'behind') return { status: 200, body: latest.body }; // 上流なし
    if (rel === 'mismatch') return { status: 409, error: 'version_mismatch' };

    const parsedLatest = parseCatalogJson(latest.body);
    if (!parsedLatest.ok) return { status: 503, error: 'refill_unavailable', retryAfterSec: 60 };
    const base: Catalog = parsedLatest.catalog;
    if (!this.deps.gate.enabled) return { status: 503, error: 'upstream_disabled' };
    // 満杯なら上流・予算を使わず追加なし。ただし長期DBがあるCron（全種類・ジャンルなし）だけは
    // 未取得ページの開拓を続け、結果をDBにだけ保存する（短期版・r番号は維持し、cursorだけ進める）。
    // UTC分35以外のCron枠（dbOnly）も同じくDB専用（公開KVへの書込みを毎時に抑える）。
    const libraryOnly =
      (base.items.length >= MAX_ITEMS || dbOnly) && cron && this.deps.library !== undefined && genre === undefined && filter === 'all';
    if (base.items.length >= MAX_ITEMS && !libraryOnly) return { status: 204 };
    // DB専用Cronのうち4時間ごとの連続2枠（cronSlot%48が46・47 = JST 0/4/8/12/16/20時の50分・55分、1日12枠）は
    // 通常補充の代わりに日本のB映画を1ページだけ取る。偶数枠ずつ置き換えるので通常の映画/TV交互は偏らない。
    // 通常カーソル・refill:state・cursor:*・KVは動かさず、独立記録（b-movies.ts）だけを進める。
    // 旧条件からの移行パス中は、実CronのDB専用枠ごとに（46・47以外も）B映画を1ページだけ取る（b-movies.ts）。
    const bUpgradeCandidate = bUpgradeSlot && libraryOnly && dbOnly && cronSlot !== undefined;

    const pre = store.transaction((tx): RefillReply | null => {
      const now = this.deps.now();
      if (jobRunning(tx)) return { status: 503, error: 'busy', retryAfterSec: 30 };
      const nb = num(tx, KEYS.notBefore);
      if (now < nb) return { status: 429, error: 'rate_limited', retryAfterSec: secs(nb - now) };
      const day = tx.get(KEYS.day(toJstDate(now))) as DayRecord | undefined;
      if (
        (day !== undefined && (day.normal >= normalCap(reserve) || day.total >= DAILY_LIMIT)) ||
        (!cron && num(tx, manualDayKey(toJstDate(now))) >= MANUAL_DAILY_LIMIT)
      ) {
        return { status: 429, error: 'daily_limit', retryAfterSec: secs(untilNextJstMidnight(now)) };
      }
      // 今日中に期限切れになる版は、期限後の初回取得用に未使用18回を残した範囲だけ使う（behind要求は上で最新を返済み）。
      if (expiresBeforeNextJstMidnight(latest.expiresAtMs, now) && (day?.normal ?? 0) >= normalCap(reserve, true)) {
        return expiringReply(latest.expiresAtMs, now);
      }
      return null;
    });
    if (pre !== null) return pre;
    // 開始（進捗キー作成）は送信できる見込みの枠でだけ行う。旧記録が無い・空なら何も書かない。
    const bUpgrading = bUpgradeCandidate && store.transaction((tx) => beginBMovieUpgrade(tx, this.deps.now()));
    const bMode = (libraryOnly && dbOnly && isBMovieSlot(cronSlot)) || bUpgrading;

    let adapter: TmdbAdapter | null = null;
    let expiringAt: number | null = null;
    /** 成功したDiscoverの最も早い送信時刻（長期DBの実取得時刻。推測で後ろへ延ばさない）。 */
    let fetchedAt: number | null = null;
    /** 最短送信間隔を守って待つ（直列化しているのでここで待ってよい）。 */
    const pace = async (): Promise<void> => {
      const wait = store.transaction((tx) => num(tx, KEYS.lastSendAt) + MIN_SEND_INTERVAL_MS - this.deps.now());
      if (wait > 0) await this.deps.sleep(Math.min(wait, MIN_SEND_INTERVAL_MS));
    };
    /** 送信前予約（Discover・単社照会で共用）。null=予約済み。sole=作品別watchProviders（振替枠も消費）。 */
    const reserveSend = (sole: boolean): RefillDiscoverOutcome | null =>
      store.transaction((tx): RefillDiscoverOutcome | null => {
        const now = this.deps.now();
        if (!this.deps.gate.enabled || jobRunning(tx)) return { ok: false, reason: 'budget' };
        const nb = num(tx, KEYS.notBefore);
        if (now < nb) return { ok: false, reason: 'rate_limited', retryAt: nb };
        if (now < num(tx, KEYS.lastSendAt) + MIN_SEND_INTERVAL_MS) return { ok: false, reason: 'budget' };
        const date = toJstDate(now);
        const day = (tx.get(KEYS.day(date)) as DayRecord | undefined) ?? { date, total: 0, normal: 0, verify: 0 };
        if (day.normal + 1 > normalCap(reserve) || day.total + 1 > DAILY_LIMIT) return { ok: false, reason: 'budget' };
        // 期限当日（処理中にJST日付を跨いだ場合も予約時点で判定）は初回用の未使用18回に手を付けない。
        if (expiresBeforeNextJstMidnight(latest.expiresAtMs, now) && day.normal + 1 > normalCap(reserve, true)) {
          expiringAt = now;
          return { ok: false, reason: 'budget' };
        }
        if (sole && soleUsed(day) + 1 > SOLE_LOOKUP_DAILY_LIMIT) return { ok: false, reason: 'budget' };
        // 手動（オンデマンド）は専用のJST日上限まで（Cron分を食い尽くさない）。
        if (!cron) {
          const mk = manualDayKey(date);
          if (num(tx, mk) + 1 > MANUAL_DAILY_LIMIT) return { ok: false, reason: 'budget' };
          tx.put(mk, num(tx, mk) + 1);
        }
        day.normal += 1;
        day.total += 1;
        if (sole) day.sole = soleUsed(day) + 1;
        tx.put(KEYS.day(date), day);
        tx.put(KEYS.lastSendAt, now);
        return null;
      });
    /** 上流429を共有notBeforeへ（全経路共通のバックオフ）。 */
    const backoff = (retryAt: number | undefined): number => {
      const at = typeof retryAt === 'number' && Number.isFinite(retryAt) ? retryAt : this.deps.now() + DAY_MS;
      store.transaction((tx) => tx.put(KEYS.notBefore, Math.max(num(tx, KEYS.notBefore), at)));
      return at;
    };
    const discover = async (r: Parameters<Parameters<typeof refillCatalog>[0]['discover']>[0]): Promise<RefillDiscoverOutcome> => {
      await pace();
      const reserved = reserveSend(false);
      if (reserved !== null) return reserved;
      const sentAt = this.deps.now();
      let out;
      try {
        adapter ??= this.deps.createAdapter();
        out = await adapter.execute({
          kind: 'discover',
          mediaType: r.mediaType,
          providerIds: r.providerIds,
          page: r.page,
          ...(r.japaneseAnime ? { japaneseAnime: r.japaneseAnime } : {}),
          ...(r.withGenres ? { withGenres: r.withGenres } : {}),
          ...(bMode && r.mediaType === 'movie' ? { bMovie: true } : {}),
        });
      } catch {
        return { ok: false, reason: 'upstream' };
      }
      if (out.ok) {
        fetchedAt = fetchedAt === null ? sentAt : Math.min(fetchedAt, sentAt);
        return { ok: true, page: out.value };
      }
      if (out.error.kind === 'rate_limited') return { ok: false, reason: 'rate_limited', retryAt: backoff(out.error.retryAt) };
      return { ok: false, reason: 'upstream' };
    };

    // 旧Cronの新規先頭1作品の複合照会は廃止（Discoverのみ、Cronは最大2回・手動は最大3回）。
    // 照会ロジックはcreateSoleLookupに保持（次の別処理用。ここでは渡さない）。

    if (bMode) {
      const page = store.transaction((tx) => bMovieNextPage(tx));
      const done = { nextPage: 1, done: true } as const;
      const bResult = await refillCatalog({
        base: { ...base, items: [] },
        filter: 'movie',
        cursors: { movie: { nextPage: page, done: false }, tv: done, animeMovie: done, animeTv: done },
        animationGenreId: latest.animationGenreId,
        now: this.deps.now(),
        discover,
        maxDiscover: 1,
      });
      const bWorks = bMovieWorks(bResult.normalized);
      this.saveDiscovered(bWorks, fetchedAt, base);
      if (bResult.calls > 0) {
        const keys = bWorks?.map((w) => w.key) ?? [];
        const c = bResult.cursors.movie;
        store.transaction((tx) => {
          recordBMovies(tx, this.deps.now(), keys, fetchedAt, c);
          // 移行パス: 成功1ページを消化（終端なら完了）。送信後の失敗は中止し、同じページを通常枠で取り直す。
          if (bUpgrading) {
            stepBMovieUpgrade(tx, bResult.kind === 'error' ? 'failed' : c.done || c.nextPage > B_MOVIE_MAX_PAGE ? 'terminal' : 'success');
          }
        });
      }
      if (bResult.kind !== 'error') return { status: 204 };
      switch (bResult.reason) {
        case 'budget':
          if (expiringAt !== null) return expiringReply(latest.expiresAtMs, expiringAt);
          return { status: 429, error: 'daily_limit', retryAfterSec: secs(untilNextJstMidnight(this.deps.now())) };
        case 'rate_limited':
          return { status: 429, error: 'rate_limited', retryAfterSec: secs((bResult.retryAt ?? this.deps.now() + 60_000) - this.deps.now()) };
        case 'upstream':
          return { status: 503, error: 'upstream_unavailable', retryAfterSec: 60 };
        default:
          return { status: 503, error: 'refill_unavailable', retryAfterSec: 60 };
      }
    }

    // ジャンル指定時は版系列+種類+genre別の永続カーソル（無ければ1ページ目から）。通常カーソルは使わない。
    const latestBase = parseRefillVersion(latest.version)?.base ?? '';
    const gKey = genre === undefined ? null : genreCursorKey(latestBase, filter, genre);
    let cursors = latest.cursors;
    if (genre !== undefined && gKey !== null) {
      const stored = store.transaction((tx) => tx.get(gKey) as GenreCursorRecord | undefined);
      cursors =
        stored !== undefined && stored.base === latestBase && stored.filter === filter && stored.genreId === genre && isValidCursors(stored.cursors)
          ? stored.cursors
          : initialGenreCursors(filter, genre);
    }

    const result = await refillCatalog({
      // DB専用: 既存作品を空にして件数上限で止めずにDiscoverする（出力カタログは使わない）。
      base: libraryOnly ? { ...base, items: [] } : base,
      filter,
      cursors,
      ...(genre !== undefined ? { genreId: genre } : {}),
      animationGenreId: latest.animationGenreId,
      now: this.deps.now(),
      discover,
      ...(maxDiscover !== undefined ? { maxDiscover } : {}),
      // Cronは重複の少ないmovie/tvを優先し、片方が終端なら残りとアニメへ進む。
      ...(cron ? { preferPrimary: true, ...(cronSlot !== undefined ? { cronSlot } : {}) } : {}),
    });

    // 正規化した全作品を1000件/1MiBの切捨て前に長期DBへ（実取得時刻。既存作品の再発見は時刻だけ進む）。
    this.saveDiscovered(result.normalized, fetchedAt, base);

    const cur = latest;
    const saved = store.transaction((tx): boolean => {
      const now = this.deps.now();
      if (!(now < cur.expiresAtMs)) return false;
      // 他の経路で系列が変わっていたら書かない（新しい初回版を古い累積で上書きしない）。
      const seedNow = tx.get(KEYS.refillSeed) as RefillSeed | undefined;
      if (seedNow === undefined || parseRefillVersion(seedNow.version)?.base !== parseRefillVersion(cur.version)?.base) return false;
      if (genre !== undefined && gKey !== null) {
        // 通常カーソル（refill:state.cursors・cursor:*）は動かさない。共通の累積版にだけ追記する。
        if (result.kind === 'catalog') tx.put(KEYS.refillState, { ...cur, version: result.catalog.version, body: result.body } satisfies RefillState);
        const rec: GenreCursorRecord = { base: latestBase, filter, genreId: genre, expiresAtMs: cur.expiresAtMs, cursors: result.cursors };
        tx.put(gKey, rec);
        return true;
      }
      const next: RefillState =
        result.kind === 'catalog' && !libraryOnly
          ? { ...cur, version: result.catalog.version, body: result.body, cursors: result.cursors }
          : { ...cur, cursors: result.cursors };
      tx.put(KEYS.refillState, next);
      // 翌日以降の初回バッチが同じページを繰り返さないようcursor:*を進める（実行中ジョブ無しを再確認）。
      if (!jobRunning(tx)) {
        for (const s of SLOT_ORDER) {
          const c = result.cursors[s];
          const nextPage = c.done || c.nextPage > MAX_CURSOR_PAGE ? 1 : c.nextPage;
          // 変化が無ければ書かない（毎5分のDO書込み行を抑える）。
          if ((tx.get(KEYS.cursor(s)) as { nextPage?: unknown } | undefined)?.nextPage !== nextPage) tx.put(KEYS.cursor(s), { nextPage });
        }
      }
      return true;
    });

    if (libraryOnly && result.kind !== 'error') return { status: 204 }; // 短期版は変えない
    if (result.kind === 'catalog') {
      if (saved) await this.publishKv(result.catalog, result.body, cur.expiresAtMs);
      return { status: 200, body: result.body };
    }
    if (result.kind === 'exhausted') return { status: 204 };
    switch (result.reason) {
      case 'budget':
        if (expiringAt !== null) return expiringReply(cur.expiresAtMs, expiringAt);
        return { status: 429, error: 'daily_limit', retryAfterSec: secs(untilNextJstMidnight(this.deps.now())) };
      case 'rate_limited':
        return { status: 429, error: 'rate_limited', retryAfterSec: secs((result.retryAt ?? this.deps.now() + 60_000) - this.deps.now()) };
      case 'upstream':
        return { status: 503, error: 'upstream_unavailable', retryAfterSec: 60 };
      case 'expired':
        return { status: 503, error: 'catalog_preparing', retryAfterSec: 60 };
      default:
        return { status: 503, error: 'refill_unavailable', retryAfterSec: 60 };
    }
  }

  /**
   * 毎5分Cron 1回分の予告/単社付与。補充（run）と同じ直列チェーンで実行し巻き戻しを防ぐ。
   * 1枠の件数はopts.limit（DOが書込行の実測予算から0〜ENRICH_MAX_PER_RUNで決める。省略はENRICH_PER_RUN）。
   * 期限前更新（最大REFRESH_PER_RUN）→短期版の未確認（先頭から）→長期DBの未確認（古い順の枠を毎回確保）の順。
   * 短期版の未確認が多くても長期DBへ毎回少しずつ回す。既存の複合照会（providersAndTrailer）1回ずつで
   * 公式予告と単社判定を独立に付与する。予約は enrich:day:{JST日}（旧day.soleも合算してENRICH_DAILY_LIMIT）と
   * 共有lastSendAt/notBeforeだけを使い、通常枠・検証枠は動かさない。Cron開始からENRICH_DEADLINE_MSを超えたら残りは中止。
   * 変更があれば最後に1回だけr番号を進めて保存し、KVへ反映（期限・時刻は維持）。
   */
  enrich(scheduledTimeMs: number, opts: EnrichOptions = {}): Promise<EnrichOutcome> {
    const p = this.chain
      .then(() => this.runEnrich(scheduledTimeMs, opts))
      .catch((): EnrichOutcome => ({ kind: 'skip', reason: 'error' }))
      .then((out) => {
        // Cron後に長期DBを集計（初回すぐ・以後は最短1時間ごと。外部GETでは集計しない）。
        if (out.kind !== 'skip' || (out.reason !== 'upstream_disabled' && out.reason !== 'clock' && out.reason !== 'row_budget')) {
          try {
            this.deps.library?.refreshStats?.(this.deps.now());
          } catch {
            // 長期DBの障害は付与処理に影響させない。
          }
        }
        return out;
      });
    this.chain = p;
    return p;
  }

  private async runEnrich(scheduledTimeMs: number, opts: EnrichOptions): Promise<EnrichOutcome> {
    const { store } = this.deps;
    const skip = (reason: string): EnrichOutcome => ({ kind: 'skip', reason });
    if (!this.deps.gate.enabled) return skip('upstream_disabled');
    const now = this.deps.now();
    if (!Number.isFinite(now) || !Number.isSafeInteger(scheduledTimeMs) || Math.abs(now - scheduledTimeMs) > DAY_MS) return skip('clock');
    const lim = opts.limit;
    const perRun =
      lim === undefined ? ENRICH_PER_RUN : Number.isFinite(lim) ? Math.min(ENRICH_MAX_PER_RUN, Math.max(0, Math.floor(lim))) : 0;
    const startedAt = typeof opts.startedAtMs === 'number' && Number.isFinite(opts.startedAtMs) ? Math.min(opts.startedAtMs, now) : now;
    const slot = Math.floor(scheduledTimeMs / CRON_SLOT_MS);
    // 同じ5分枠（またはそれ以前）の重複Cronは永続的に抑止する。枠番号は処理前に確定する。
    const dup = store.transaction((tx): boolean => {
      purgeExpiredRefill(tx, now);
      const last = tx.get(ENRICH_LAST_SLOT_KEY);
      if (typeof last === 'number' && Number.isFinite(last) && slot <= last) return true;
      tx.put(ENRICH_LAST_SLOT_KEY, slot);
      return false;
    });
    if (dup) return skip('duplicate');
    // 書込行の予算が無い枠: 上流0・長期DBへの書込みなし（未確認のキュー・進捗はそのまま次枠へ）。
    if (perRun === 0) return skip('row_budget');
    const blocked = store.transaction((tx): string | null => {
      if (jobRunning(tx)) return 'busy';
      if (now < num(tx, KEYS.notBefore)) return 'rate_limited';
      if (enrichUsed(tx, toJstDate(now)) >= ENRICH_DAILY_LIMIT) return 'budget';
      return null;
    });
    if (blocked !== null) {
      // 上流を使えない枠でも、長期DBへの取り込み（KV読取りのみ）は進める。
      if (this.deps.library !== undefined) {
        const r = await this.resolveLatest().catch(() => null);
        if (r?.kind === 'ok' && r.latest !== null) this.syncLibrary(r.latest.body);
      }
      return skip(blocked);
    }

    const resolved = await this.resolveLatest();
    if (resolved.kind !== 'ok' || resolved.latest === null) return skip('no_latest');
    const latest = resolved.latest;
    if (!(this.deps.now() < latest.expiresAtMs)) return skip('expired');
    const parsed = parseCatalogJson(latest.body);
    const series = parseRefillVersion(latest.version)?.base ?? null;
    const next = nextRefillVersion(latest.version);
    if (!parsed.ok || series === null || next === null) return skip('invalid_base');
    const base = parsed.catalog;
    this.syncLibrary(base);

    const stored = store.transaction((tx) => tx.get(ENRICH_PROGRESS_KEY) as EnrichProgress | undefined);
    const progress: EnrichProgress =
      stored !== undefined && stored.base === series && Array.isArray(stored.done) && stored.failed !== null && typeof stored.failed === 'object'
        ? {
            base: series,
            expiresAtMs: latest.expiresAtMs,
            done: [...stored.done],
            failed: { ...stored.failed },
            gaveUp: Array.isArray(stored.gaveUp) ? [...stored.gaveUp] : [],
          }
        : { base: series, expiresAtMs: latest.expiresAtMs, done: [], failed: {}, gaveUp: [] };
    const doneSet = new Set(progress.done);
    const gaveUpSet = new Set(progress.gaveUp);
    const lib = this.deps.library;
    const shortKeys = new Set(base.items.map((w) => w.key));
    // 長期DBの期限前更新（120日以上150日未満・古い順）を1回最大REFRESH_PER_RUN件・日REFRESH_DAILY_LIMIT回まで先に。
    let refreshTargets: LibraryEnrichTarget[] = [];
    if (lib?.nextRefresh !== undefined) {
      const room = store.transaction((tx) => {
        const date = toJstDate(now);
        return Math.min(
          REFRESH_PER_RUN,
          perRun,
          REFRESH_DAILY_LIMIT - num(tx, enrichRefreshDayKey(date)),
          ENRICH_DAILY_LIMIT - enrichUsed(tx, date),
        );
      });
      if (room > 0) {
        try {
          refreshTargets = lib.nextRefresh(room, now).filter((t) => !shortKeys.has(t.work.key)).slice(0, room);
        } catch {
          refreshTargets = [];
        }
      }
    }
    // 残りは短期分を優先しつつ、長期DBの未確認キュー（短期版にある作品は除外）にも毎回最低枠を回す。
    // 長期側は古い順の枠を毎回確保し（旧未確認を後回しにしない）、残りを新しい順に。長期側が足りなければ短期へ戻す。
    const rest = perRun - refreshTargets.length;
    const shortPending = base.items.filter((w) => !doneSet.has(w.key));
    const longMin = lib !== undefined && rest > 0 ? Math.max(1, Math.floor(rest / ENRICH_LONG_SHARE_DIVISOR)) : 0;
    let targets = shortPending.slice(0, Math.max(0, rest - longMin));
    let dbTargets: LibraryEnrichTarget[] = [];
    const dbLimit = rest - targets.length;
    if (lib !== undefined && dbLimit > 0) {
      const refreshSeqs = new Set(refreshTargets.map((t) => t.seq));
      try {
        dbTargets = lib
          // 期限前更新と重なる分（古い作品）は除くので、その件数だけ多めに読む（古い順の枠も同様）。
          .nextEnrich(dbLimit + refreshSeqs.size, now, shortKeys, doneSet, gaveUpSet, Math.ceil(dbLimit / 2) + refreshSeqs.size)
          .filter((t) => !refreshSeqs.has(t.seq))
          .slice(0, dbLimit);
      } catch {
        dbTargets = [];
      }
    }
    if (targets.length + dbTargets.length < rest) targets = shortPending.slice(0, Math.max(0, rest - dbTargets.length));
    if (refreshTargets.length === 0 && targets.length === 0 && dbTargets.length === 0) return skip('all_checked'); // 全件確認済み: 上流0

    let adapter: TmdbAdapter | null = null;
    // クロージャ内で更新するためholderに置く（undefined=未予約）。
    const io: { reserveOut: RefillDiscoverOutcome | null | undefined; refreshSeq: number | null; sentAt: number } = {
      reserveOut: undefined,
      refreshSeq: null,
      sentAt: 0,
    };
    let limited = false;
    const lookup = this.createSoleLookup({
      pace: async () => {
        const wait = store.transaction((tx) => num(tx, KEYS.lastSendAt) + MIN_SEND_INTERVAL_MS - this.deps.now());
        if (wait > 0) await this.deps.sleep(Math.min(wait, MIN_SEND_INTERVAL_MS));
      },
      reserve: () => {
        io.reserveOut = this.reserveEnrich(series, latest.expiresAtMs, io.refreshSeq !== null);
        if (io.reserveOut === null) {
          io.sentAt = this.deps.now();
          // 期限前更新は予約した時点で試行1回（中断・失敗も含め有限回で後続へ進む）。
          if (io.refreshSeq !== null) {
            try {
              lib?.beginRefresh?.(io.refreshSeq);
            } catch {
              // 長期DBの障害は付与処理に影響させない。
            }
          }
        }
        return io.reserveOut;
      },
      adapter: () => (adapter ??= this.deps.createAdapter()),
      backoff: (retryAt) => {
        limited = true;
        const at = typeof retryAt === 'number' && Number.isFinite(retryAt) ? retryAt : this.deps.now() + DAY_MS;
        store.transaction((tx) => tx.put(KEYS.notBefore, Math.max(num(tx, KEYS.notBefore), at)));
        return at;
      },
    });

    const found = new Map<string, SoleLookup>();
    const newlyDone: string[] = [];
    let checked = 0;
    let stopped: string | null = null;
    const runTargets: { work: Work; seq: number | null; refresh: boolean }[] = [
      ...refreshTargets.map((t) => ({ work: t.work, seq: t.seq, refresh: true })),
      ...targets.map((w) => ({ work: w, seq: null, refresh: false })),
      ...dbTargets.map((t) => ({ work: t.work, seq: t.seq, refresh: false })),
    ];
    for (const { work: w, seq, refresh } of runTargets) {
      // 待機・応答が長引いたら残りは中止（未確認のまま次枠へ。予約前なので日次にも数えない）。
      if (this.deps.now() - startedAt > ENRICH_DEADLINE_MS) {
        stopped = 'deadline';
        break;
      }
      io.reserveOut = undefined;
      io.refreshSeq = refresh ? seq : null;
      let r: SoleLookup | null;
      try {
        r = await lookup(w, base.providerIds[w.mediaType]);
      } catch {
        r = null;
      }
      const ro = io.reserveOut as RefillDiscoverOutcome | null | undefined;
      if (ro !== null) {
        // 予約できなかった（予算・429待機・jobRunning・系列変化）。何も数えず止める。
        stopped = ro !== undefined && !ro.ok && ro.reason === 'rate_limited' ? 'rate_limited' : 'budget';
        break;
      }
      checked++;
      if (limited) {
        stopped = 'rate_limited'; // 429: 共有notBeforeへ反映済み。この作品は未確認のまま即停止。
        if (refresh && seq !== null) {
          try {
            lib?.cancelRefresh?.(seq); // 作品の失敗には数えない（予約は日次に数えたまま）
          } catch {
            // 長期DBの障害は付与処理に影響させない。
          }
        }
        break;
      }
      if (refresh && seq !== null) {
        // 期限前更新: 同じ応答の詳細を既存規則で正規化できたときだけ置換し元取得時刻を進める。
        // 失敗・不正は何もしない（試行は予約時に数え済み・期限は延びない）。配信終了（単社なし）でも保持。
        try {
          const d = r?.details ?? null;
          const fresh = r !== null && d !== null ? normalizeRefreshedWork(d, w, latest.animationGenreId) : null;
          if (r !== null && fresh !== null) {
            lib?.applyRefresh?.(
              seq,
              fresh,
              {
                youtubeTrailerId: isYoutubeTrailerId(r.youtubeTrailerId) ? r.youtubeTrailerId : null,
                soleJpService: isSoleJpService(r.soleJpService) ? r.soleJpService : null,
                jpServices: r.jpServices ?? null,
                trailerChecked: r.trailerChecked !== false,
                movieInfo: r.movieInfo ?? null,
              },
              io.sentAt,
              this.deps.now(),
            );
          }
        } catch {
          // 長期DBの障害は付与処理に影響させない。
        }
        continue;
      }
      if (seq !== null) {
        // 長期DBだけの作品: 予告/単社の列へ即反映（失敗は2回で確認済み）。短期版・進捗は変えない。
        try {
          lib?.applyEnrich(seq, r, this.deps.now());
        } catch {
          // 長期DBの障害は付与処理に影響させない。
        }
        continue;
      }
      if (r !== null) {
        // 短期カタログの作品: 公開カタログの形は変えず、長期DBの同じ作品行（あれば）のsole列にだけ確認結果を残す。
        try {
          lib?.applyServicesByKey?.(w.key, r, this.deps.now());
        } catch {
          // 長期DBの障害は付与処理に影響させない。
        }
      }
      if (r === null || r.trailerChecked === false) {
        // 失敗（429以外・videos部の欠落/不正）。上限回数で打ち切り、後続が永久に止まらないようにする。
        // videos部だけ不正なら単社は使う（予告は未確認のまま）。
        if (r !== null) found.set(w.key, r);
        const n = (progress.failed[w.key] ?? 0) + 1;
        if (n >= ENRICH_MAX_FAILURES) {
          delete progress.failed[w.key];
          progress.done.push(w.key);
          progress.gaveUp!.push(w.key);
          gaveUpSet.add(w.key);
          newlyDone.push(w.key);
        } else progress.failed[w.key] = n;
        continue;
      }
      found.set(w.key, r);
      delete progress.failed[w.key];
      progress.done.push(w.key);
      newlyDone.push(w.key);
    }

    // 付与（既存の有効値は照会で得られなければ維持）。1MiBを越える付与は捨てる。
    let changed = 0;
    let bytes = utf8ByteLength(JSON.stringify({ ...base, version: next }));
    const items: Work[] = base.items.map((w) => {
      const r = found.get(w.key);
      if (r === undefined) return w;
      const sole = isSoleJpService(r.soleJpService) && r.soleJpService !== w.soleJpService ? r.soleJpService : null;
      const trailer = isYoutubeTrailerId(r.youtubeTrailerId) && r.youtubeTrailerId !== w.youtubeTrailerId ? r.youtubeTrailerId : null;
      if (sole === null && trailer === null) return w;
      const tagged: Work = { ...w, ...(sole !== null ? { soleJpService: sole } : {}), ...(trailer !== null ? { youtubeTrailerId: trailer } : {}) };
      const delta = utf8ByteLength(JSON.stringify(tagged)) - utf8ByteLength(JSON.stringify(w));
      if (bytes + delta > MAX_CATALOG_BYTES) return w;
      bytes += delta;
      changed++;
      return tagged;
    });
    let out: { catalog: Catalog; body: string } | null = null;
    if (changed > 0) {
      const body = JSON.stringify({ ...base, version: next, items } satisfies Catalog);
      const check = parseCatalogJson(body);
      if (check.ok && utf8ByteLength(body) <= MAX_CATALOG_BYTES) out = { catalog: check.catalog, body };
      else changed = 0;
    }

    const saved = store.transaction((tx): boolean => {
      const t = this.deps.now();
      if (!(t < latest.expiresAtMs)) return false;
      const seedNow = tx.get(KEYS.refillSeed) as RefillSeed | undefined;
      if (seedNow === undefined || parseRefillVersion(seedNow.version)?.base !== series) return false;
      // 処理中に他経路で版が進んでいたら書かない（巻き戻し防止）。進捗も保存せず次回再確認する。
      const st = tx.get(KEYS.refillState) as RefillState | undefined;
      const current = st !== undefined && parseRefillVersion(st.version)?.base === series ? st.version : seedNow.version;
      if (out !== null && current !== latest.version) return false;
      if (out !== null) tx.put(KEYS.refillState, { ...latest, version: out.catalog.version, body: out.body } satisfies RefillState);
      tx.put(ENRICH_PROGRESS_KEY, progress);
      return true;
    });
    if (saved && out !== null) {
      await this.publishKv(out.catalog, out.body, latest.expiresAtMs);
      this.syncLibrary(out.catalog);
    }
    // 短期側で確認した作品は長期DBの未確認キューから外す（同じ取得で二重に照会しない）。
    if (saved && lib !== undefined && newlyDone.length > 0) {
      try {
        lib.markChecked(newlyDone, this.deps.now(), gaveUpSet);
      } catch {
        // 長期DBの障害は付与処理に影響させない。
      }
    }
    return { kind: 'enriched', checked, changed: saved ? changed : 0, stopped };
  }

  /** 予告付与の送信前予約。null=予約済み。通常枠・検証枠・day.soleは動かさない。 */
  private reserveEnrich(series: string, expiresAtMs: number, refresh = false): RefillDiscoverOutcome | null {
    return this.deps.store.transaction((tx): RefillDiscoverOutcome | null => {
      const now = this.deps.now();
      if (!this.deps.gate.enabled || jobRunning(tx)) return { ok: false, reason: 'budget' };
      const nb = num(tx, KEYS.notBefore);
      if (now < nb) return { ok: false, reason: 'rate_limited', retryAt: nb };
      if (now < num(tx, KEYS.lastSendAt) + MIN_SEND_INTERVAL_MS) return { ok: false, reason: 'budget' };
      if (!(now < expiresAtMs)) return { ok: false, reason: 'budget' };
      const seed = tx.get(KEYS.refillSeed) as RefillSeed | undefined;
      if (seed === undefined || parseRefillVersion(seed.version)?.base !== series) return { ok: false, reason: 'budget' };
      // 日跨ぎは予約時点のJST日で数える。
      const date = toJstDate(now);
      if (enrichUsed(tx, date) + 1 > ENRICH_DAILY_LIMIT) return { ok: false, reason: 'budget' };
      // 期限前更新は全体ENRICH_DAILY_LIMITの内数として、さらに専用500/JST日の範囲だけ。
      if (refresh) {
        const rk = enrichRefreshDayKey(date);
        if (num(tx, rk) + 1 > REFRESH_DAILY_LIMIT) return { ok: false, reason: 'budget' };
        tx.put(rk, num(tx, rk) + 1);
      }
      tx.put(enrichDayKey(date), num(tx, enrichDayKey(date)) + 1);
      tx.put(KEYS.lastSendAt, now);
      return null;
    });
  }

  /**
   * 作品別の複合照会（詳細+watch/providers+videos）1回で単社判定と公式予告を独立に得る関数を作る。
   * 予約はDayRecord.sole（日次SOLE_LOOKUP_DAILY_LIMIT）と通常枠を同時に消費する。
   * 毎5分の予告付与（enrich）が専用予約（reserveEnrich）を渡して使う。補充経路からは呼ばない。
   */
  createSoleLookup(io: {
    readonly pace: () => Promise<void>;
    /** null=予約済み。 */
    readonly reserve: () => RefillDiscoverOutcome | null;
    readonly adapter: () => TmdbAdapter;
    readonly backoff: (retryAt: number | undefined) => number;
  }): (w: Pick<Work, 'mediaType' | 'id'>, providerIds: readonly number[]) => Promise<SoleLookup | null> {
    return async (w, providerIds) => {
      await io.pace();
      if (io.reserve() !== null) return null;
      let out;
      try {
        out = await io.adapter().execute({ kind: 'providersAndTrailer', mediaType: w.mediaType, id: w.id });
      } catch {
        return null;
      }
      if (out.ok) {
        const v = out.value;
        if (v.id !== w.id || v.mediaType !== w.mediaType) return null;
        const wp = v.watchProviders;
        const match = wp !== null && wp.id === w.id && wp.mediaType === w.mediaType;
        const sole = match ? soleJpServiceFromWatchProviders(wp, providerIds) : null;
        // 同じ応答から各提供元を個別検証（追加通信なし）。不明項目があっても単社判定はnullのまま。
        const jpServices = match ? jpServicesFromWatchProviders(wp, providerIds) : null;
        // 映画の上映時間・監督も同じ応答から（TVは付けない）。
        const movieInfo = w.mediaType === 'movie' ? (v.movieInfo ?? null) : null;
        return {
          soleJpService: sole,
          jpServices,
          youtubeTrailerId: v.youtubeTrailerId,
          trailerChecked: v.trailerChecked !== false,
          details: v.details ?? null,
          ...(movieInfo !== null ? { movieInfo } : {}),
        };
      }
      if (out.error.kind === 'rate_limited') io.backoff(out.error.retryAt);
      return null;
    };
  }

  /** 累積版をKVにも反映（同じ系列でKVの方が古いときだけ。期限・metadataの時刻は変えない）。失敗は無視。 */
  private async publishKv(catalog: Catalog, body: string, expiresAtMs: number): Promise<void> {
    try {
      const now = this.deps.now();
      if (expiresAtMs - now < MIN_KV_EXPIRATION_REMAINING_MS) return;
      const bytes = utf8ByteLength(body);
      if (bytes > MAX_CATALOG_BYTES) return;
      const key = catalogKvKey(catalog.jobDateJst);
      const meta = (await this.deps.kvGetMetadata(key)) as Partial<CatalogKvMetadata> | null;
      if (meta === null || typeof meta !== 'object' || typeof meta.version !== 'string') return;
      const cur = parseRefillVersion(meta.version);
      const nv = parseRefillVersion(catalog.version);
      if (cur === null || nv === null || cur.base !== nv.base || cur.revision >= nv.revision) return;
      if (meta.expiresAt !== catalog.expiresAt || Date.parse(catalog.expiresAt) !== expiresAtMs) return;
      const metadata = { ...(meta as CatalogKvMetadata), version: catalog.version, byteLength: bytes };
      await this.deps.kvPut(key, body, { expiration: Math.floor(expiresAtMs / 1000), metadata });
    } catch {
      // KV反映は任意。DO状態が正本。
    }
  }
}
