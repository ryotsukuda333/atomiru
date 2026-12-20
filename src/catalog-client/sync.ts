// 共通キャッシュの確認と採用。起動時1回と明示的な「もう一度確認」だけで呼ばれ、自動再試行・ループはしない。
// 同時要求は1つのin-flightへまとめる。障害・304では保存内容（sourceFetchedAt等）を一切書き換えない。
import { compareCatalogVersion, getFreshness, type Catalog } from '../domain/index';
import { isDemoWorkId } from '../demo/catalog';
import { isStorageError, type AdoptResult, type Snapshot } from '../storage/index';
import { fetchSharedCatalog, type FetchFailure, type FetchPort } from './fetch';

/** 必要な保存APIだけ（MiruStorageが満たす）。 */
export interface CatalogStoragePort {
  readSnapshot(): Promise<Pick<Snapshot, 'catalog' | 'freshness'>>;
  adoptCatalog(catalog: Catalog): Promise<Pick<AdoptResult, 'outcome'>>;
}

/** UI操作（保存中）と採用を直列化する。runは操作が終わるまで待ってから排他的に実行する。 */
export interface ExclusivePort {
  run<T>(fn: () => Promise<T>): Promise<T>;
}

export type SyncFailure =
  | FetchFailure
  | 'unexpected-304'
  | 'expired'
  | 'clock'
  | 'older'
  | 'conflict'
  /** 304待ち中に保存カタログが別版へ変わった/消えた。 */
  | 'changed'
  | 'demo-ids'
  | 'storage';

export type SyncOutcome =
  | { readonly kind: 'adopted'; readonly catalog: Catalog }
  | { readonly kind: 'revised'; readonly catalog: Catalog }
  | { readonly kind: 'same' }
  | { readonly kind: 'not-modified' }
  | { readonly kind: 'error'; readonly reason: SyncFailure; readonly status?: number };

export interface CatalogSyncDeps {
  readonly storage: CatalogStoragePort;
  readonly fetch: FetchPort;
  readonly now: () => number;
  readonly exclusive: ExclusivePort;
  /** 採用直後（排他中）に呼ばれる。UIはUndo解除・表示対象の更新に使う。 */
  readonly onAdopted?: (catalog: Catalog) => Promise<void> | void;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

/** read-catalog.tsのETag形式に合わせる。 */
export function etagForVersion(version: string): string {
  return `"${version}"`;
}

/** 有効（期限内・時計確認済み）な既存カタログがある場合だけETagを返す。 */
export function etagForSnapshot(snap: Pick<Snapshot, 'catalog' | 'freshness'> | null): string | null {
  const s = snap?.freshness?.status;
  if (!snap?.catalog || (s !== 'fresh' && s !== 'waiting' && s !== 'stale')) return null;
  return etagForVersion(snap.catalog.version);
}

export class CatalogSync {
  private inflight: Promise<SyncOutcome> | null = null;
  private fetchCount = 0;

  constructor(private readonly deps: CatalogSyncDeps) {}

  /** ブラウザーから共通キャッシュへのfetch回数（上流APIの回数ではない）。 */
  get fetches(): number {
    return this.fetchCount;
  }

  get isChecking(): boolean {
    return this.inflight !== null;
  }

  /** 共通キャッシュを1回確認する。実行中なら同じPromiseを返す。 */
  check(): Promise<SyncOutcome> {
    if (this.inflight) return this.inflight;
    const p = this.doCheck().finally(() => {
      if (this.inflight === p) this.inflight = null;
    });
    this.inflight = p;
    return p;
  }

  private async doCheck(): Promise<SyncOutcome> {
    const { storage } = this.deps;
    let snap: Pick<Snapshot, 'catalog' | 'freshness'> | null;
    try {
      snap = await storage.readSnapshot();
    } catch {
      snap = null;
    }
    const etag = etagForSnapshot(snap);
    this.fetchCount++;
    const res = await fetchSharedCatalog({
      fetch: this.deps.fetch,
      etag,
      ...(this.deps.timeoutMs !== undefined ? { timeoutMs: this.deps.timeoutMs } : {}),
      ...(this.deps.maxBytes !== undefined ? { maxBytes: this.deps.maxBytes } : {}),
    });
    if (res.kind === 'error') {
      return res.status === undefined ? { kind: 'error', reason: res.reason } : { kind: 'error', reason: res.reason, status: res.status };
    }
    if (res.kind === 'not-modified') {
      // ETagを送っていないのに304＝不整合。再fetchはしない。保存は変更しない（期限を延ばさない）。
      if (etag === null) return { kind: 'error', reason: 'unexpected-304' };
      return this.confirmNotModified(etag, snap?.catalog ?? null);
    }
    const incoming = res.catalog;
    if (incoming.items.some((w) => isDemoWorkId(w.id))) return { kind: 'error', reason: 'demo-ids' };
    const early = freshnessFailure(incoming, this.deps.now());
    if (early) return { kind: 'error', reason: early };
    // 版の比較は送信時のsnapshotでは行わない（応答待ち中に別タブで変わり得る）。
    // 保存中の判断があれば終わるまで待ち、排他中に最新の保存状態・現在時刻で判定して採用する。
    try {
      return await this.deps.exclusive.run(async (): Promise<SyncOutcome> => {
        const late = freshnessFailure(incoming, this.deps.now());
        if (late) return { kind: 'error', reason: late };
        const cur = await storage.readSnapshot();
        if (cur.catalog) {
          const cmp = compareCatalogVersion(cur.catalog, incoming);
          if (cmp === 'same') return { kind: 'same' };
          if (cmp === 'older') return { kind: 'error', reason: 'older' };
          if (cmp === 'conflict') return { kind: 'error', reason: 'conflict' };
        }
        const r = await storage.adoptCatalog(incoming);
        if (r.outcome === 'same') return { kind: 'same' } as const;
        // 同じ基底版の追加版は末尾追加だけ（Undo・表示中カードは保つ）。
        if (r.outcome === 'revised') return { kind: 'revised', catalog: incoming } as const;
        await this.deps.onAdopted?.(incoming);
        return { kind: 'adopted', catalog: incoming } as const;
      });
    } catch (e) {
      if (isStorageError(e, 'catalog-rejected')) {
        // 待機中に別タブ等で採用済み版が変わった場合を含む。時刻・版のどちらかで拒否。
        return { kind: 'error', reason: getFreshness(incoming, this.deps.now()).status === 'expired' ? 'expired' : 'conflict' };
      }
      return { kind: 'error', reason: 'storage' };
    }
  }

  /**
   * 304を成功にしてよいか、排他中に最新の保存状態と現在時刻で確認する。
   * 応答待ち中の期限越え・時計逆行・別タブでの変更/消失・読取り失敗はいずれも失敗。
   * 再fetch・期限延長・保存の書換えはしない。
   */
  private async confirmNotModified(sentEtag: string, sent: Catalog | null): Promise<SyncOutcome> {
    try {
      return await this.deps.exclusive.run(async (): Promise<SyncOutcome> => {
        const cur = await this.deps.storage.readSnapshot();
        const now = this.deps.now();
        if (!cur.catalog) {
          // 保存側は期限切れを返さない。送信時の版が今は期限切れならexpired、それ以外は消失。
          return { kind: 'error', reason: sent && freshnessFailure(sent, now) === 'expired' ? 'expired' : 'changed' };
        }
        const failure = freshnessFailure(cur.catalog, now);
        if (failure) return { kind: 'error', reason: failure };
        // 保存側の鮮度判定でも有効で、送信したETagと同じ版のときだけ未変更と確認できる。
        if (etagForSnapshot(cur) !== sentEtag) return { kind: 'error', reason: 'changed' };
        return { kind: 'not-modified' };
      });
    } catch {
      return { kind: 'error', reason: 'storage' };
    }
  }
}

/** 現在時刻で使えないカタログの理由（使えるならnull）。 */
function freshnessFailure(
  catalog: Pick<Catalog, 'sourceFetchedAt' | 'freshUntil' | 'expiresAt'>,
  nowMs: number,
): 'expired' | 'clock' | null {
  const status = getFreshness(catalog, nowMs).status;
  if (status === 'expired') return 'expired';
  if (status === 'unverified') return 'clock';
  return null;
}

/** UIのbusy状態と連動する排他ゲート。busy中のrunは解除まで待つ。 */
export class BusyGate implements ExclusivePort {
  private busy = false;
  private waiters: Array<() => void> = [];

  constructor(private readonly hooks: { onBusy?: (busy: boolean) => void } = {}) {}

  get isBusy(): boolean {
    return this.busy;
  }

  /** UI操作の開始。既にbusyならfalse（操作しない）。 */
  tryEnter(): boolean {
    if (this.busy) return false;
    this.busy = true;
    return true;
  }

  leave(): void {
    this.busy = false;
    const ws = this.waiters;
    this.waiters = [];
    for (const w of ws) w();
  }

  /** 外部のbusy表示と同期する（App.setBusyから呼ぶ）。 */
  set(busy: boolean): void {
    if (busy) this.busy = true;
    else this.leave();
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    while (this.busy) await new Promise<void>((r) => this.waiters.push(r));
    this.busy = true;
    this.hooks.onBusy?.(true);
    try {
      return await fn();
    } finally {
      this.hooks.onBusy?.(false);
      this.leave();
    }
  }
}
