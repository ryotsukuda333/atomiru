// 共通キャッシュの自動追加取得（POST /api/refill）。探す画面で残りが少ないときだけ、背景で1件ずつ。
// 同一オリジン固定URL・本文なし・redirect禁止・本文込みtimeout・展開後サイズ上限は/api/catalogと同じ。
// 同時1件、版×種類×ジャンルごとに1回、連鎖上限・クールダウン付き。429/401はこのページ表示中は以後送らない。
import {
  getFreshness,
  isCatalogRevisionOf,
  parseCatalogRevision,
  parseCatalogJson,
  FILTERS,
  type Catalog,
  type Filter,
} from '../domain/index';
import { isDemoWorkId } from '../demo/catalog';
import { isStorageError, type AdoptResult, type Snapshot } from '../storage/index';
import type { AdoptOptions } from '../storage/store';
import { Failure, FETCH_TIMEOUT_MS, MAX_BODY_BYTES, readLimited, type FetchFailure, type FetchPort } from './fetch';
import type { ExclusivePort } from './sync';

export const REFILL_URL = '/api/refill';
/** 選択中の種類の残りがこの件数以下（0を含む）になったら自動で追加を求める。 */
export const REFILL_THRESHOLD = 20;
/** 利用者の判断を挟まない自動追加の連続上限。 */
export const REFILL_MAX_CHAIN = 2;
/** 自動追加の最短間隔。 */
export const REFILL_COOLDOWN_MS = 3_000;
/** 通信中に条件が変わったときの再確認までの待ち。 */
export const REFILL_BUSY_RETRY_MS = 1_000;

/** X-Catalog-Genreに使えるID: 正の整数のTMDBジャンルID。アニメーション(16)と架空デモ用(900000000台)は不可。 */
export function isValidRefillGenreId(id: unknown): id is number {
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 && id < 900_000_000 && id !== 16;
}

export type RefillResponse =
  | { readonly kind: 'ok'; readonly catalog: Catalog }
  | { readonly kind: 'end' }
  | { readonly kind: 'unauthorized' }
  | { readonly kind: 'limit' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'error'; readonly reason: FetchFailure; readonly status?: number };

export interface PostRefillOptions {
  readonly fetch: FetchPort;
  readonly version: string;
  readonly filter: Filter;
  /** 有効なTMDBジャンルID 1個。指定時だけX-Catalog-Genreを付ける。 */
  readonly genreId?: number | null;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

async function runPost(opts: PostRefillOptions, signal: AbortSignal, maxBytes: number): Promise<RefillResponse> {
  let res: Response;
  try {
    res = await opts.fetch(REFILL_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'X-Catalog-Version': opts.version,
        'X-Catalog-Filter': opts.filter,
        ...(opts.genreId != null ? { 'X-Catalog-Genre': String(opts.genreId) } : {}),
      },
      redirect: 'error',
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
    });
  } catch {
    if (signal.aborted) throw new Failure('timeout');
    throw new Failure('network');
  }
  const drop = (): void => void res.body?.cancel().catch(() => {});
  if (res.redirected || res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
    drop();
    throw new Failure('redirect', res.status);
  }
  if (res.status === 204) return drop(), { kind: 'end' };
  if (res.status === 401) return drop(), { kind: 'unauthorized' };
  if (res.status === 429) return drop(), { kind: 'limit' };
  if (res.status === 503) return drop(), { kind: 'unavailable' };
  if (res.status !== 200) {
    drop();
    throw new Failure('http-status', res.status);
  }
  const bytes = await readLimited(res, maxBytes);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new Failure('encoding');
  }
  const v = parseCatalogJson(text);
  if (!v.ok) {
    let isJson = true;
    try {
      JSON.parse(text);
    } catch {
      isJson = false;
    }
    throw new Failure(isJson ? 'invalid-catalog' : 'invalid-json');
  }
  return { kind: 'ok', catalog: v.catalog };
}

/** 追加取得を1回だけ送る。版・種類が不正なら送らずerror。再試行はしない。 */
export async function postRefill(opts: PostRefillOptions): Promise<RefillResponse> {
  if (parseCatalogRevision(opts.version) === null) return { kind: 'error', reason: 'invalid-catalog' };
  if (!FILTERS.includes(opts.filter)) return { kind: 'error', reason: 'invalid-catalog' };
  if (opts.genreId != null && !isValidRefillGenreId(opts.genreId)) return { kind: 'error', reason: 'invalid-catalog' };
  const timeoutMs = opts.timeoutMs ?? FETCH_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? MAX_BODY_BYTES;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Failure('timeout'));
    }, timeoutMs);
  });
  try {
    return await Promise.race([runPost(opts, controller.signal, maxBytes), timeout]);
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

export interface RefillStoragePort {
  readSnapshot(): Promise<Pick<Snapshot, 'catalog' | 'freshness'>>;
  adoptCatalog(catalog: Catalog, options?: AdoptOptions): Promise<Pick<AdoptResult, 'outcome'>>;
}

/** 画面表示用の状態（通知欄とは別）。 */
export type RefillStatus =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'added'; readonly count: number }
  | { readonly kind: 'none' }
  | { readonly kind: 'end' }
  | { readonly kind: 'limit' }
  | { readonly kind: 'unauthorized' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'error' };

export interface RefillRequest {
  /** 表示中の有効カタログの版（採用済み・期限内のもの）。 */
  readonly version: string;
  readonly filter: Filter;
  /** 選択中の種類の未判断件数（表示中の1枚を含む）。 */
  readonly remaining: number;
  /** ジャンル指定時のTMDBジャンルID（remainingはジャンル適用後の件数）。未指定なら従来どおり種類だけ。 */
  readonly genreId?: number | null;
}

export interface CatalogRefillDeps {
  readonly storage: RefillStoragePort;
  readonly fetch: FetchPort;
  readonly now: () => number;
  readonly exclusive: ExclusivePort;
  readonly onStatus?: (status: RefillStatus) => void;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly threshold?: number;
  readonly maxChain?: number;
  readonly cooldownMs?: number;
}

export class CatalogRefill {
  private inflight: Promise<RefillStatus> | null = null;
  private readonly attempted = new Set<string>();
  /** 終了（204/追加なし）した基底版×種類。 */
  private readonly ended = new Set<string>();
  private chain = 0;
  private lastAttemptAt = Number.NEGATIVE_INFINITY;
  private stopped: 'limit' | 'unauthorized' | null = null;
  private requests = 0;
  private current: RefillStatus = { kind: 'idle' };

  constructor(private readonly deps: CatalogRefillDeps) {}

  get status(): RefillStatus {
    return this.current;
  }

  get isRunning(): boolean {
    return this.inflight !== null;
  }

  /** 送信したPOSTの回数。 */
  get requestCount(): number {
    return this.requests;
  }

  /** 利用者が判断した（自動連鎖の数え直し）。 */
  noteUserProgress(): void {
    this.chain = 0;
  }

  /**
   * 通信中・クールダウン中だけが理由で今は送れない場合の、再確認までの待ち時間（ms）。
   * それ以外（送れる/条件外/打ち切り）はnull。条件変更を失わないための再予約に使う。
   */
  deferMs(req: RefillRequest): number | null {
    const c = this.check(req);
    return typeof c === 'number' ? c : null;
  }

  /** 送れるなら鍵、通信中/クールダウンなら待ちms、それ以外はnull。 */
  private check(req: RefillRequest): { readonly key: string; readonly base: string } | number | null {
    if (this.stopped) return null;
    const threshold = this.deps.threshold ?? REFILL_THRESHOLD;
    if (!Number.isInteger(req.remaining) || req.remaining < 0 || req.remaining > threshold) return null;
    const rev = parseCatalogRevision(req.version);
    if (!rev || !FILTERS.includes(req.filter)) return null;
    if (req.genreId != null && !isValidRefillGenreId(req.genreId)) return null;
    const g = req.genreId ?? '';
    const key = `${req.version}\n${req.filter}\n${g}`;
    if (this.attempted.has(key) || this.ended.has(`${rev.base}\n${req.filter}\n${g}`)) return null;
    if (this.chain >= (this.deps.maxChain ?? REFILL_MAX_CHAIN)) return null;
    if (this.inflight) return REFILL_BUSY_RETRY_MS;
    const wait = this.lastAttemptAt + (this.deps.cooldownMs ?? REFILL_COOLDOWN_MS) - this.deps.now();
    if (wait > 0) return wait;
    return { key, base: rev.base };
  }

  /** 条件を満たすときだけ1件送る。送らない場合はnull。 */
  maybeRefill(req: RefillRequest): Promise<RefillStatus> | null {
    const c = this.check(req);
    if (c === null || typeof c === 'number') return null;
    const now = this.deps.now();
    this.attempted.add(c.key);
    this.chain++;
    this.lastAttemptAt = now;
    const p = this.run(req, c.base).then((s) => {
      this.setStatus(s);
      return s;
    }).finally(() => {
      if (this.inflight === p) this.inflight = null;
    });
    this.inflight = p;
    this.setStatus({ kind: 'loading' });
    return p;
  }

  private setStatus(s: RefillStatus): void {
    this.current = s;
    this.deps.onStatus?.(s);
  }

  private async run(req: RefillRequest, base: string): Promise<RefillStatus> {
    this.requests++;
    const res = await postRefill({
      fetch: this.deps.fetch,
      version: req.version,
      filter: req.filter,
      ...(req.genreId != null ? { genreId: req.genreId } : {}),
      ...(this.deps.timeoutMs !== undefined ? { timeoutMs: this.deps.timeoutMs } : {}),
      ...(this.deps.maxBytes !== undefined ? { maxBytes: this.deps.maxBytes } : {}),
    });
    const endKey = `${base}\n${req.filter}\n${req.genreId ?? ''}`;
    switch (res.kind) {
      case 'end':
        this.ended.add(endKey);
        return { kind: 'end' };
      case 'limit':
        this.stopped = 'limit';
        return { kind: 'limit' };
      case 'unauthorized':
        this.stopped = 'unauthorized';
        return { kind: 'unauthorized' };
      case 'unavailable':
        return { kind: 'unavailable' };
      case 'error':
        return { kind: 'error' };
      default:
        break;
    }
    const incoming = res.catalog;
    if (incoming.items.some((w) => isDemoWorkId(w.id))) return { kind: 'error' };
    if (!this.usable(incoming)) return { kind: 'error' };
    if (incoming.version === req.version) {
      this.ended.add(endKey);
      return { kind: 'none' };
    }
    try {
      return await this.deps.exclusive.run(async (): Promise<RefillStatus> => {
        if (!this.usable(incoming)) return { kind: 'error' };
        const cur = await this.deps.storage.readSnapshot();
        // 応答待ち中に保存版が変わった/消えた/期限切れになった場合は採用しない（遅延応答の破棄）。
        if (!cur.catalog || cur.catalog.version !== req.version) return { kind: 'idle' };
        const s = cur.freshness?.status;
        if (s !== 'fresh' && s !== 'waiting' && s !== 'stale') return { kind: 'idle' };
        // 古い応答（基底版や小さいrN）・別系統・同日別版は採用しない。
        if (!isCatalogRevisionOf(cur.catalog, incoming)) return { kind: 'error' };
        const before = new Set(cur.catalog.items.map((w) => w.key));
        const r = await this.deps.storage.adoptCatalog(incoming, { expectedCurrentVersion: req.version });
        if (r.outcome !== 'revised') return { kind: 'error' };
        const count = incoming.items.filter((w) => !before.has(w.key)).length;
        if (count === 0) this.ended.add(endKey);
        return count > 0 ? { kind: 'added', count } : { kind: 'none' };
      });
    } catch (e) {
      if (isStorageError(e, 'catalog-rejected')) return { kind: 'error' };
      return { kind: 'error' };
    }
  }

  private usable(c: Catalog): boolean {
    const s = getFreshness(c, this.deps.now()).status;
    return s === 'fresh' || s === 'waiting' || s === 'stale';
  }
}
