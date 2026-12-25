// 長期作品DB（GET /api/library?start=開始点[&before=数字]）を初回100件・続きは最大500件ずつ読む。全件一括では読まない。
// 起動ごとにブラウザーで32種類の開始点から1つを選び、DB全体をその位置から1周する（新着順の先頭100件に偏らない）。
// 送るのは開始点と続き位置だけ（利用者識別・判断キーは送らない。判断済みの除外はローカル）。
// 同一オリジン固定URL・redirect禁止・本文込みtimeout・1MiB上限。各作品はカタログ検証器で検査する。
// 初回ページのcontext（短期版のitems:[]）が無い/不正/期限切れ、または初回が空なら呼出側は従来の/api/catalogへ戻る。
import {
  getFreshness,
  parseIsoDateTime,
  shuffleKeys,
  utf8ByteLength,
  validateCatalog,
  type Catalog,
  type CatalogOrder,
  type RandomSource,
  type Work,
  type WorkKey,
} from '../domain/index';
import { Failure, FETCH_TIMEOUT_MS, readLimited, type FetchFailure, type FetchPort } from './fetch';
import { isSoleJpService } from '../domain/validate';
import { normalizeMovieInfo, type SoleJpService } from '../domain/types';

/** 項目と兄弟のjpServices（重複なし・既知キーのみの配列）を検証する。不正はnull。 */
export function parseJpServices(v: unknown): readonly SoleJpService[] | null {
  if (!Array.isArray(v) || v.length > 16) return null;
  if (!v.every(isSoleJpService) || new Set(v).size !== v.length) return null;
  return [...(v as SoleJpService[])];
}

/** 端末専用のB級映画の仮想ジャンルID（TMDBの実ジャンルと衝突しない。サーバーへは送らない）。 */
export const B_MOVIE_GENRE_ID = 9011034;
/** 初回ページ（beforeなし）で受け取るB映画の別枠の最大件数。 */
export const B_MOVIE_PAGE_MAX = 8;
/** 続きページ（before指定）で受け取るB映画の別枠の最大件数（サーバーと同じ）。 */
export const B_MOVIE_CONT_PAGE_MAX = 64;

export const LIBRARY_URL = '/api/library';
export const LIBRARY_PAGE_LIMIT = 100;
export const LIBRARY_MAX_BYTES = 1024 * 1024;
/** 元取得からの保持期間（サーバーと同じ150日）。超えた作品は受け取らない。 */
export const LIBRARY_RETENTION_MS = 150 * 24 * 60 * 60 * 1000;
/** 単社タグは元取得72時間以内の作品だけ表示する（古い作品の単社表示は落とす）。 */
export const LIBRARY_SOLE_TTL_MS = 72 * 60 * 60 * 1000;
/** 絞り込み後の未判断がこの件数以下で次ページを自動で読む。 */
export const LIBRARY_LOAD_THRESHOLD = 20;
/** 利用者の判断を挟まない自動ページ読込の連続上限（薄いジャンルでの読み続けを防ぐ）。 */
export const LIBRARY_MAX_AUTO_PAGES = 5;
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
const MAX_CURSOR = Number.MAX_SAFE_INTEGER;
/** サーバーのrkey値域 [1, 2^52)。巡回の開始点はこの範囲の乱数（利用者識別・判断は含まない）。 */
export const LIBRARY_RKEY_SPAN = 2 ** 52;

/** ランダム巡回の続き（2ページ目以降）の1回の上限（サーバーと同じ）。初回は100件のまま。 */
export const LIBRARY_CONT_PAGE_LIMIT = 500;
/** 開始点は32種類（1 + k*2^47）。同じページをWorkerの短時間キャッシュで共有し、端末側でページ内をシャッフルする。 */
export const LIBRARY_START_BUCKETS = 32;
const START_STEP = LIBRARY_RKEY_SPAN / LIBRARY_START_BUCKETS;

/** 巡回の開始点（ブラウザー生成の乱数で32種類から1つ。起動ごとに変わる）。 */
export function randomLibraryStart(): number {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return 1 + (a[0]! % LIBRARY_START_BUCKETS) * START_STEP;
}

function isStart(v: unknown): v is number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) return false;
  const k = (v - 1) / START_STEP;
  return Number.isInteger(k) && k < LIBRARY_START_BUCKETS;
}

/** /api/libraryのURL（startありはランダム巡回、無しは連番順の試験・検証用）。 */
export function libraryUrl(start: number | null, before: number | null): string {
  if (start === null) return before === null ? LIBRARY_URL : `${LIBRARY_URL}?before=${before}`;
  return before === null ? `${LIBRARY_URL}?start=${start}` : `${LIBRARY_URL}?start=${start}&before=${before}`;
}

export interface LibraryEntry {
  readonly work: Work;
  readonly sourceFetchedAt: string;
}

export interface LibraryPage {
  /** 初回だけ意味を持つ。null=無し/不正。 */
  readonly context: Catalog | null;
  readonly total: number;
  readonly items: readonly LibraryEntry[];
  readonly nextBefore: number | null;
}

export type LibraryFetchResult =
  | { readonly kind: 'ok'; readonly page: LibraryPage }
  | { readonly kind: 'error'; readonly reason: FetchFailure; readonly status?: number };

const DUMMY_TIME = '2000-01-01T00:00:00Z';
/** 単一作品をカタログ検証器で検査する（許可フィールドだけの新オブジェクト）。 */
export function validateLibraryWork(w: unknown): Work | null {
  const r = validateCatalog({
    schemaVersion: 1,
    version: 'library',
    jobDateJst: '2000-01-01',
    region: 'JP',
    language: 'ja-JP',
    providerIds: { movie: [1], tv: [1] },
    sourceFetchedAt: DUMMY_TIME,
    publishPreparedAt: DUMMY_TIME,
    freshUntil: DUMMY_TIME,
    expiresAt: DUMMY_TIME,
    imageConfig: null,
    items: [w],
  });
  return r.ok && r.catalog.items.length === 1 ? r.catalog.items[0]! : null;
}

function isCursor(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= MAX_CURSOR;
}

/**
 * 応答本文を検証する。全体の形が不正ならnull。個々の不正作品・期限外・重複は落とす。
 * nextBeforeは要求したbeforeより小さい（降順）こと。
 */
export function parseLibraryPage(raw: unknown, before: number | null, nowMs: number, start: number | null = null): LibraryPage | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const total = o['total'];
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) return null;
  const items = o['items'];
  const limit = start !== null && before !== null ? LIBRARY_CONT_PAGE_LIMIT : LIBRARY_PAGE_LIMIT;
  if (!Array.isArray(items) || items.length > limit) return null;
  const nb = o['nextBefore'];
  if (nb !== null && !isCursor(nb)) return null;
  if (nb !== null && before !== null && !(nb < before)) return null;
  // ランダム巡回の論理座標は SPAN+start 未満。
  if (nb !== null && start !== null && !(nb < LIBRARY_RKEY_SPAN + start)) return null;
  let context: Catalog | null = null;
  if (before === null && o['context'] !== undefined && o['context'] !== null) {
    const r = validateCatalog(o['context']);
    if (r.ok && r.catalog.items.length === 0) context = r.catalog;
  }
  const seen = new Set<WorkKey>();
  const out: LibraryEntry[] = [];
  const bRaw = o['bMovieItems'];
  // 別枠のB映画は初回最大8件・続き最大64件まで（多すぎ・配列以外は無視。通常ページは使う）。
  const bMax = before === null ? B_MOVIE_PAGE_MAX : B_MOVIE_CONT_PAGE_MAX;
  const bList = Array.isArray(bRaw) ? bRaw.slice(0, bMax) : [];
  for (const e of [...items, ...bList]) {
    if (typeof e !== 'object' || e === null) continue;
    const at = (e as Record<string, unknown>)['sourceFetchedAt'];
    const t = parseIsoDateTime(at);
    if (typeof at !== 'string' || t === null) continue;
    if (t > nowMs + MAX_FUTURE_SKEW_MS || !(nowMs - t < LIBRARY_RETENTION_MS)) continue;
    let work = validateLibraryWork((e as Record<string, unknown>)['work']);
    if (work === null || seen.has(work.key)) continue;
    if (work.soleJpService !== undefined && !(nowMs - t < LIBRARY_SOLE_TTL_MS)) {
      const { soleJpService: _drop, ...rest } = work;
      work = rest;
    }
    const js = parseJpServices((e as Record<string, unknown>)['jpServices']);
    if (js !== null && nowMs - t < LIBRARY_SOLE_TTL_MS) work = { ...work, jpServices: js };
    // 映画の上映時間・監督（兄弟。期限は作品と同じ。不正・映画以外は無視）。
    if (work.mediaType === 'movie') {
      const mi = normalizeMovieInfo((e as Record<string, unknown>)['movieInfo']);
      if (mi !== null) work = { ...work, movieInfo: mi };
      // B映画（兄弟がtrueの映画だけ）。検証後に端末専用の仮想ジャンルIDを足す（サーバーへは送らない）。
      if ((e as Record<string, unknown>)['bMovie'] === true) {
        const g = work.genreIds ?? [];
        if (!g.includes(B_MOVIE_GENRE_ID)) work = { ...work, genreIds: [...g, B_MOVIE_GENRE_ID] };
      }
    }
    seen.add(work.key);
    out.push({ work, sourceFetchedAt: at });
  }
  return { context, total, items: out, nextBefore: nb };
}

async function runGet(
  fetch: FetchPort,
  start: number | null,
  before: number | null,
  signal: AbortSignal,
  maxBytes: number,
  nowMs: number,
): Promise<LibraryFetchResult> {
  const url = libraryUrl(start, before);
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'error',
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
    });
  } catch {
    if (signal.aborted) throw new Failure('timeout');
    throw new Failure('network');
  }
  if (res.redirected || res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
    void res.body?.cancel().catch(() => {});
    throw new Failure('redirect', res.status);
  }
  if (res.status !== 200) {
    void res.body?.cancel().catch(() => {});
    throw new Failure('http-status', res.status);
  }
  const bytes = await readLimited(res, maxBytes);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new Failure('encoding');
  }
  if (utf8ByteLength(text) > maxBytes) throw new Failure('too-large');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Failure('invalid-json');
  }
  const page = parseLibraryPage(parsed, before, nowMs, start);
  if (page === null) throw new Failure('invalid-catalog');
  return { kind: 'ok', page };
}

export interface FetchLibraryOptions {
  readonly fetch: FetchPort;
  readonly before: number | null;
  /** ランダム巡回の開始点（省略/nullは連番順）。 */
  readonly start?: number | null;
  readonly now: number;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

/** 1ページ読む。失敗は例外にせずerrorで返す。再試行はしない。 */
export async function fetchLibraryPage(opts: FetchLibraryOptions): Promise<LibraryFetchResult> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Failure('timeout'));
    }, opts.timeoutMs ?? FETCH_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      runGet(opts.fetch, opts.start ?? null, opts.before, controller.signal, Math.min(opts.maxBytes ?? LIBRARY_MAX_BYTES, LIBRARY_MAX_BYTES), opts.now),
      timeout,
    ]);
  } catch (e) {
    if (e instanceof Failure) {
      return e.status === undefined ? { kind: 'error', reason: e.reason } : { kind: 'error', reason: e.reason, status: e.status };
    }
    return { kind: 'error', reason: controller.signal.aborted ? 'timeout' : 'network' };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export interface LibraryFeedDeps {
  readonly fetch: FetchPort;
  readonly now: () => number;
  readonly random?: RandomSource;
  /** 巡回の開始点を作る（既定は暗号乱数。試験用に差し替え可）。 */
  readonly startKey?: () => number;
  readonly timeoutMs?: number;
}

export type LibraryStartResult =
  | { readonly kind: 'ok'; readonly feed: LibraryFeed }
  | { readonly kind: 'fallback'; readonly reason: 'fetch' | 'no-context' | 'expired' | 'empty' };

export type LibraryLoadStatus = 'added' | 'none' | 'end' | 'busy' | 'error';

/**
 * 読み込んだページの作品をメモリー内に保持する。各ページは独立にシャッフルし、未判断の作品だけ末尾に足す。
 * 同じカーソルは二度要求しない（ループ防止）。同時要求は1つ。
 */
export class LibraryFeed {
  readonly context: Catalog;
  total: number;
  nextBefore: number | null;
  private readonly entries = new Map<WorkKey, LibraryEntry>();
  private readonly orderKeys: WorkKey[] = [];
  private readonly requested = new Set<number>();
  private inflight: Promise<LibraryLoadStatus> | null = null;
  /** 判断を挟まない連続自動読込の回数。 */
  autoPages = 0;
  failed = false;
  private readonly createdAt: string;
  /**
   * この端末でページの読込に最後に成功した時刻（端末時計のISO）。案内の「この端末で候補を読み込んだ日時」に使う。
   * 各作品の配信情報の取得日時（作品ごとに異なる）や短期版contextの日時ではない。失敗では更新しない。
   */
  private loadedAtValue: string;

  private constructor(
    private readonly deps: LibraryFeedDeps,
    /** この起動での巡回開始点（全ページで同じ値。DB全体を1周したら終わり）。 */
    readonly start: number,
    first: LibraryPage & { readonly context: Catalog },
    decided: ReadonlySet<WorkKey>,
  ) {
    this.context = first.context;
    this.total = first.total;
    this.nextBefore = first.nextBefore;
    this.createdAt = new Date(deps.now()).toISOString();
    this.loadedAtValue = this.createdAt;
    this.add(first.items, decided);
  }

  /** 最後にページの読込に成功した端末時刻（初回ページ成功時から始まる）。 */
  get loadedAt(): string {
    return this.loadedAtValue;
  }

  /** 初回ページをランダムな開始点から読む。contextが無い/不正/期限切れ・作品0件ならfallback。 */
  static async start(deps: LibraryFeedDeps, decided: ReadonlySet<WorkKey>): Promise<LibraryStartResult> {
    const nowMs = deps.now();
    let start = (deps.startKey ?? randomLibraryStart)();
    if (!isStart(start)) start = randomLibraryStart();
    const r = await fetchLibraryPage({ fetch: deps.fetch, start, before: null, now: nowMs, ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}) });
    if (r.kind !== 'ok') return { kind: 'fallback', reason: 'fetch' };
    const ctx = r.page.context;
    if (ctx === null) return { kind: 'fallback', reason: 'no-context' };
    const st = getFreshness(ctx, nowMs).status;
    if (st !== 'fresh' && st !== 'waiting' && st !== 'stale') return { kind: 'fallback', reason: 'expired' };
    if (r.page.items.length === 0) return { kind: 'fallback', reason: 'empty' };
    return { kind: 'ok', feed: new LibraryFeed(deps, start, { ...r.page, context: ctx }, decided) };
  }

  get loading(): boolean {
    return this.inflight !== null;
  }

  get hasMore(): boolean {
    return this.nextBefore !== null && !this.requested.has(this.nextBefore);
  }

  get works(): readonly Work[] {
    return [...this.entries.values()].map((e) => e.work);
  }

  get keys(): readonly WorkKey[] {
    return this.orderKeys;
  }

  entry(key: WorkKey): LibraryEntry | undefined {
    return this.entries.get(key);
  }

  /** contextに今読んだ作品を入れたカタログ（版・日時・画像設定は短期版のまま）。 */
  catalog(extra: readonly Work[] = []): Catalog {
    const items = [...this.entries.values()].map((e) => e.work);
    for (const w of extra) if (!this.entries.has(w.key)) items.push(w);
    return { ...this.context, items };
  }

  order(extraKeys: readonly WorkKey[] = []): CatalogOrder {
    const keys = [...this.orderKeys];
    for (const k of extraKeys) if (!this.entries.has(k)) keys.push(k);
    return { catalogVersion: this.context.version, keys, createdAt: this.createdAt };
  }

  /** 利用者の判断で連続自動読込の回数を数え直す。 */
  noteUserProgress(): void {
    this.autoPages = 0;
  }

  /** 自動で次を読んでよいか（残りが閾値以下・続きあり・連続上限内・失敗していない）。 */
  shouldAutoLoad(remaining: number): boolean {
    return remaining <= LIBRARY_LOAD_THRESHOLD && this.hasMore && !this.loading && !this.failed && this.autoPages < LIBRARY_MAX_AUTO_PAGES;
  }

  /** 連続上限または失敗で止まっていて、手動で続きを読める状態か。 */
  needsManualContinue(remaining: number): boolean {
    return remaining <= LIBRARY_LOAD_THRESHOLD && this.hasMore && !this.loading && (this.failed || this.autoPages >= LIBRARY_MAX_AUTO_PAGES);
  }

  /** 次ページを1回読む。manual=trueは連続上限・失敗状態を解除して読む。 */
  loadMore(decided: ReadonlySet<WorkKey>, manual = false): Promise<LibraryLoadStatus> {
    if (this.inflight) return Promise.resolve('busy');
    const before = this.nextBefore;
    if (before === null || this.requested.has(before)) return Promise.resolve('end');
    if (manual) {
      this.autoPages = 0;
      this.failed = false;
    }
    const p = (async (): Promise<LibraryLoadStatus> => {
      const r = await fetchLibraryPage({
        fetch: this.deps.fetch,
        start: this.start,
        before,
        now: this.deps.now(),
        ...(this.deps.timeoutMs !== undefined ? { timeoutMs: this.deps.timeoutMs } : {}),
      });
      if (r.kind !== 'ok') {
        this.failed = true;
        return 'error';
      }
      this.requested.add(before);
      this.loadedAtValue = new Date(this.deps.now()).toISOString();
      this.autoPages++;
      this.total = r.page.total;
      this.nextBefore = r.page.nextBefore;
      const n = this.add(r.page.items, decided);
      return n > 0 ? 'added' : this.nextBefore === null ? 'end' : 'none';
    })().finally(() => {
      this.inflight = null;
    });
    this.inflight = p;
    return p;
  }

  private add(items: readonly LibraryEntry[], decided: ReadonlySet<WorkKey>): number {
    const fresh: WorkKey[] = [];
    for (const e of items) {
      if (this.entries.has(e.work.key) || decided.has(e.work.key)) continue;
      this.entries.set(e.work.key, e);
      fresh.push(e.work.key);
    }
    this.orderKeys.push(...shuffleKeys(fresh, this.deps.random));
    return fresh.length;
  }
}
