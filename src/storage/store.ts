// 端末内保存（IndexedDB）。判断・カタログ1版・保存棚メタデータ・設定を最小限で保持する。
// 判断を変える操作はdecisions/savedMetadata/settingsを同じreadwrite transactionで更新し、
// 読込時のmutationTokenと一致したときだけ適用して新しいUUIDのtokenを保存する。
import {
  CLOCK_SKEW_TOLERANCE_MS,
  compareCatalogVersion,
  createCatalogOrder,
  getFreshness,
  isCatalogRevisionOf,
  isOrderForCatalog,
  shuffleKeys,
  isWorkKey,
  parseIsoDateTime,
  validateCatalog,
  type Catalog,
  type CatalogOrder,
  type Decision,
  type DecisionStatus,
  type Filter,
  type Freshness,
  type ImageConfig,
  type RandomSource,
  type SavedMetadata,
  type Work,
  type WorkKey,
  FILTERS,
  normalizeMovieInfo,
} from '../domain/index';
import { StorageError } from './errors';
import {
  CATALOG_KEY,
  openDatabase,
  req,
  runTx,
  SETTINGS_KEY,
  STATUS_INDEX,
  STORE_CATALOG,
  STORE_DECISIONS,
  STORE_METADATA,
  STORE_SETTINGS,
  type TxHooks,
} from './idb';

export const DEFAULT_DB_NAME = 'miru-swipe';
/** 保存とスキップの合計上限。 */
export const MAX_DECISIONS = 20_000;
/** 棚メタデータの保持期間（元データのsourceFetchedAtから）。許諾確認が前提の改訂案。 */
export const METADATA_TTL_MS = 150 * 24 * 60 * 60 * 1000;
export const SETTINGS_SCHEMA_VERSION = 1 as const;

export interface StoredSettings {
  readonly schemaVersion: typeof SETTINGS_SCHEMA_VERSION;
  readonly filter: Filter;
  /** 端末内の変更検知用。個人IDではない。バックアップに含めない。 */
  readonly mutationToken: string;
  /** 棚用の確認済み画像設定1組（期限付き）。 */
  readonly imageConfig: ImageConfig | null;
}

interface CatalogRecord {
  readonly catalog: Catalog;
  readonly order: CatalogOrder;
}

export interface Snapshot {
  readonly mutationToken: string;
  readonly filter: Filter;
  /** 全判断（movie:1とtv:1は別レコード）。 */
  readonly decisions: readonly Decision[];
  /** 有効期限内・savedで、自身のsourceFetchedAtが端末時刻+5分以内のものだけ。 */
  readonly savedMetadata: ReadonlyMap<WorkKey, SavedMetadata>;
  /** 期限切れなら null。 */
  readonly catalog: Catalog | null;
  readonly order: CatalogOrder | null;
  readonly freshness: Freshness | null;
  readonly imageConfig: ImageConfig | null;
  readonly counts: { readonly saved: number; readonly skipped: number; readonly total: number };
}

/** 直前1操作のUndo記録。呼出側がメモリーにだけ保持する。 */
export interface UndoRecord {
  readonly kind: 'decide' | 'remove';
  readonly key: WorkKey;
  /** 操作前の判断（未判断ならnull）。 */
  readonly beforeDecision: Decision | null;
  /** 操作前の有効metadata（元の期限のまま）。 */
  readonly beforeMetadata: SavedMetadata | null;
  /** この操作で保存したtoken。現在値と違えばUndoは拒否。 */
  readonly afterToken: string;
}

export interface MutationResult {
  readonly mutationToken: string;
}
export interface DecisionMutationResult extends MutationResult {
  readonly undo: UndoRecord;
}

/** adopted: 新しい版へ置換（token更新）/ same: 同じ版 / revised: 同じ基底版の追加版を末尾追加（token維持）。 */
export type AdoptOutcome = 'adopted' | 'same' | 'revised';

export interface AdoptOptions {
  /** 指定時、採用直前の保存版がこれと一致しなければcatalog-rejected（追加取得の競合防止）。 */
  readonly expectedCurrentVersion?: string;
}

/** 値の正規化JSON（キー順に依存しない）。 */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
    .join(',')}}`;
}

/** 追加版で既存作品に対し変更（追加・更新・削除）を許す検証済みフィールド。 */
function revisableWorkPart(work: Work): string {
  const { youtubeTrailerId: _t, soleJpService: _s, ...rest } = work;
  return canonical(rest);
}

/**
 * 追加版として採用してよいか: version/items以外（取得日時・期限・画像設定等）が完全に同じで、
 * 旧itemsが新itemsの先頭に同順・同key・同内容で並び（youtubeTrailerId/soleJpServiceの変化のみ許容）、
 * 新規分に旧keyの重複が無い。
 */
export function isRevisionCompatible(current: Catalog, incoming: Catalog): boolean {
  const { version: _a, items: oldItems, ...oldMeta } = current;
  const { version: _b, items: newItems, ...newMeta } = incoming;
  if (canonical(oldMeta) !== canonical(newMeta)) return false;
  if (newItems.length < oldItems.length) return false;
  for (let i = 0; i < oldItems.length; i++) {
    const o = oldItems[i] as Work;
    const n = newItems[i] as Work;
    if (o.key !== n.key || revisableWorkPart(o) !== revisableWorkPart(n)) return false;
  }
  const oldKeys = new Set(oldItems.map((w) => w.key));
  for (let i = oldItems.length; i < newItems.length; i++) {
    if (oldKeys.has((newItems[i] as Work).key)) return false;
  }
  return true;
}
export interface AdoptResult {
  readonly outcome: AdoptOutcome;
  readonly catalog: Catalog;
  readonly order: CatalogOrder;
  readonly mutationToken: string;
}

export interface CleanupResult {
  readonly removedMetadata: number;
  readonly removedCatalog: boolean;
  readonly removedImageConfig: boolean;
}

export type ImportMode = 'merge' | 'replace';
export interface ImportResult extends MutationResult {
  readonly added: number;
  readonly total: number;
}

export interface StorageOptions {
  readonly dbName?: string;
  readonly indexedDB?: IDBFactory;
  /** 時計（エポックms）。 */
  readonly now?: () => number;
  readonly randomUUID?: () => string;
  /** 固定順列のシャッフル用。 */
  readonly random?: RandomSource;
  readonly metadataTtlMs?: number;
  /** 別タブのバージョン更新で接続を閉じたとき。 */
  readonly onClosed?: () => void;
  /** 試験用フック。 */
  readonly hooks?: TxHooks;
}

const ALL_STORES = [STORE_DECISIONS, STORE_CATALOG, STORE_METADATA, STORE_SETTINGS] as const;
const MUTATION_STORES = [STORE_DECISIONS, STORE_METADATA, STORE_SETTINGS, STORE_CATALOG] as const;

function isUsableCatalog(catalog: Catalog, nowMs: number): boolean {
  const s = getFreshness(catalog, nowMs).status;
  return s !== 'expired' && s !== 'unverified';
}

/** metadataTtlMsは有限・正・設計上限（150日）以内。無期限/Infinity/NaN/0以下は拒否。 */
export function assertValidMetadataTtl(ttlMs: unknown): asserts ttlMs is number {
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > METADATA_TTL_MS) {
    throw new StorageError('invalid', `metadataTtlMs must be a finite number in (0, ${METADATA_TTL_MS}]`);
  }
}

/** 取得時刻が端末時刻より許容幅（5分）を越えて未来＝時計逆行の疑い。解釈できない値も疑わしい扱い。 */
function isFromFuture(fetchedAt: string, nowMs: number): boolean {
  const t = parseIsoDateTime(fetchedAt);
  return t === null || t - nowMs > CLOCK_SKEW_TOLERANCE_MS;
}

/** 期限内か（清掃判定用）。時計逆行の疑いだけでは消さない。 */
function isMetadataLive(m: SavedMetadata, nowMs: number): boolean {
  const exp = parseIsoDateTime(m.expiresAt);
  return exp !== null && exp > nowMs;
}

/** 読取/Undo/表示に使ってよいか: 期限内かつ自身のsourceFetchedAtが未来でない（catalog不在でも判定できる）。 */
function isMetadataUsable(m: SavedMetadata, nowMs: number): boolean {
  return isMetadataLive(m, nowMs) && !isFromFuture(m.sourceFetchedAt, nowMs);
}

/** 期限内か（清掃判定用）。 */
function isImageConfigLive(c: ImageConfig | null, nowMs: number): c is ImageConfig {
  if (c === null) return false;
  const exp = parseIsoDateTime(c.expiresAt);
  return exp !== null && exp > nowMs;
}

/** 表示に使ってよいか: 期限内かつ自身のfetchedAtが未来でない。 */
function isImageConfigUsable(c: ImageConfig | null, nowMs: number): c is ImageConfig {
  return isImageConfigLive(c, nowMs) && !isFromFuture(c.fetchedAt, nowMs);
}

/** カタログの作品から棚用metadataを作る。期限は元のsourceFetchedAt＋TTLで、既に過ぎていればnull。 */
export function metadataFromWork(
  work: Work,
  catalog: Pick<Catalog, 'sourceFetchedAt'>,
  nowMs: number,
  ttlMs: number = METADATA_TTL_MS,
): SavedMetadata | null {
  const src = parseIsoDateTime(catalog.sourceFetchedAt);
  if (src === null) return null;
  const exp = src + ttlMs;
  if (exp <= nowMs) return null;
  const services = Array.isArray(work.jpServices)
    ? [...work.jpServices]
    : work.soleJpService !== undefined
      ? [work.soleJpService]
      : undefined;
  // 映画の上映時間・監督（保存棚表示用。バックアップには含めない）。
  const movieInfo = work.mediaType === 'movie' ? normalizeMovieInfo(work.movieInfo) : null;
  return {
    ...(services !== undefined ? { jpServices: services } : {}),
    ...(movieInfo !== null ? { movieInfo } : {}),
    key: work.key,
    title: work.title,
    mediaType: work.mediaType,
    isJapaneseAnime: work.isJapaneseAnime,
    posterPath: work.posterPath,
    sourceFetchedAt: catalog.sourceFetchedAt,
    expiresAt: new Date(exp).toISOString(),
  };
}

function countStatuses(decisions: readonly Decision[]): Snapshot['counts'] {
  let saved = 0;
  for (const d of decisions) if (d.status === 'saved') saved++;
  return { saved, skipped: decisions.length - saved, total: decisions.length };
}

export class MiruStorage {
  private db: IDBDatabase | null;
  private readonly clock: () => number;
  private readonly uuid: () => string;
  private readonly random: RandomSource | undefined;
  private readonly ttlMs: number;
  private readonly hooks: TxHooks | undefined;

  /** openMiruStorageを使う。 */
  constructor(db: IDBDatabase, options: StorageOptions, uuid: () => string, clock: () => number) {
    this.db = db;
    this.clock = clock;
    this.uuid = uuid;
    this.random = options.random;
    const ttl = options.metadataTtlMs ?? METADATA_TTL_MS;
    assertValidMetadataTtl(ttl);
    this.ttlMs = ttl;
    this.hooks = options.hooks;
    db.onversionchange = () => {
      this.close();
      options.onClosed?.();
    };
  }

  get isClosed(): boolean {
    return this.db === null;
  }

  close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  private requireDb(): IDBDatabase {
    if (!this.db) throw new StorageError('closed', 'storage is closed');
    return this.db;
  }

  private nowMs(): number {
    const n = this.clock();
    if (!Number.isFinite(n)) throw new StorageError('invalid', 'clock returned an invalid time');
    return n;
  }

  private newToken(previous: string): string {
    const t = this.uuid();
    if (typeof t !== 'string' || t === '' || t === previous) {
      throw new StorageError('unavailable', 'failed to generate a new mutation token');
    }
    return t;
  }

  private async readSettings(tx: IDBTransaction): Promise<StoredSettings> {
    const s = (await req(tx.objectStore(STORE_SETTINGS).get(SETTINGS_KEY))) as StoredSettings | undefined;
    if (!s || typeof s.mutationToken !== 'string') {
      throw new StorageError('unavailable', 'settings record is missing');
    }
    return s;
  }

  /** token確認→新token保存。判断を変える全操作の共通部分。 */
  private async checkAndRotate(
    tx: IDBTransaction,
    expectedToken: string,
  ): Promise<{ settings: StoredSettings; token: string }> {
    const settings = await this.readSettings(tx);
    if (settings.mutationToken !== expectedToken) {
      throw new StorageError('conflict', 'records were changed elsewhere; reload before retrying');
    }
    const token = this.newToken(settings.mutationToken);
    tx.objectStore(STORE_SETTINGS).put({ ...settings, mutationToken: token }, SETTINGS_KEY);
    return { settings, token };
  }

  private async liveCatalog(tx: IDBTransaction, nowMs: number): Promise<Catalog | null> {
    const rec = (await req(tx.objectStore(STORE_CATALOG).get(CATALOG_KEY))) as CatalogRecord | undefined;
    if (!rec || !isUsableCatalog(rec.catalog, nowMs)) return null;
    return rec.catalog;
  }

  /** 一つのreadonly transactionで整合した状態を読む。期限切れのmetadata/catalog/画像設定は返さない。 */
  async readSnapshot(): Promise<Snapshot> {
    const nowMs = this.nowMs();
    return runTx(this.requireDb(), ALL_STORES, 'readonly', async (tx) => {
      const settings = await this.readSettings(tx);
      const decisions = (await req(tx.objectStore(STORE_DECISIONS).getAll())) as Decision[];
      const metas = (await req(tx.objectStore(STORE_METADATA).getAll())) as SavedMetadata[];
      const rec = (await req(tx.objectStore(STORE_CATALOG).get(CATALOG_KEY))) as CatalogRecord | undefined;
      const savedKeys = new Set(decisions.filter((d) => d.status === 'saved').map((d) => d.key));
      const savedMetadata = new Map<WorkKey, SavedMetadata>();
      for (const m of metas) {
        if (savedKeys.has(m.key) && isMetadataUsable(m, nowMs)) savedMetadata.set(m.key, m);
      }
      const freshness = rec ? getFreshness(rec.catalog, nowMs) : null;
      const keepCatalog = rec !== undefined && freshness !== null && freshness.status !== 'expired';
      return {
        mutationToken: settings.mutationToken,
        filter: settings.filter,
        decisions,
        savedMetadata,
        catalog: keepCatalog ? rec.catalog : null,
        order: keepCatalog ? rec.order : null,
        freshness: keepCatalog ? freshness : null,
        imageConfig: isImageConfigUsable(settings.imageConfig, nowMs) ? settings.imageConfig : null,
        counts: countStatuses(decisions),
      };
    });
  }

  /** 書き出し用: 一つのreadonly transactionで判断一覧とtokenを読む。 */
  async readDecisions(): Promise<{ mutationToken: string; decisions: Decision[] }> {
    return runTx(this.requireDb(), [STORE_DECISIONS, STORE_SETTINGS], 'readonly', async (tx) => {
      const settings = await this.readSettings(tx);
      const decisions = (await req(tx.objectStore(STORE_DECISIONS).getAll())) as Decision[];
      return { mutationToken: settings.mutationToken, decisions };
    });
  }

  /**
   * 検証済みで有効なカタログを採用する。採用済み版より新しい版だけ置換し、固定順列を保存する。
   * 同じ版なら保存済み順列を返し作り直さない。古い版・同日別版・期限切れは拒否。
   * 保存済み作品のmetadataを新しい取得日時で更新する（後退させない）。
   */
  async adoptCatalog(input: Catalog, options: AdoptOptions = {}): Promise<AdoptResult> {
    const nowMs = this.nowMs();
    const v = validateCatalog(input);
    if (!v.ok) throw new StorageError('invalid', `invalid catalog: ${v.errors.join('; ')}`);
    const catalog = v.catalog;
    if (!isUsableCatalog(catalog, nowMs)) {
      throw new StorageError('catalog-rejected', 'catalog is expired or the clock is unverified');
    }
    // transactionの外で順列を作る（純関数）。
    const freshOrder = createCatalogOrder(
      catalog,
      this.random ? { random: this.random, now: nowMs } : { now: nowMs },
    );
    return runTx(
      this.requireDb(),
      MUTATION_STORES,
      'readwrite',
      async (tx) => {
        const current = (await req(tx.objectStore(STORE_CATALOG).get(CATALOG_KEY))) as
          | CatalogRecord
          | undefined;
        const settings = await this.readSettings(tx);
        if (options.expectedCurrentVersion !== undefined && current?.catalog.version !== options.expectedCurrentVersion) {
          throw new StorageError('catalog-rejected', 'stored catalog changed while waiting');
        }
        if (current && isCatalogRevisionOf(current.catalog, catalog)) {
          // 同じ基底版の追加版: 元の内容・期限が同一で旧作品列が先頭に完全一致するときだけ、
          // 新しいkeyを順列の末尾に足す。tokenとmetadataは変えない（Undo・表示位置を保つ）。
          if (!isRevisionCompatible(current.catalog, catalog) || !isOrderForCatalog(current.order, current.catalog)) {
            throw new StorageError('catalog-rejected', 'incoming revision is not an append-only extension');
          }
          const known = new Set(current.order.keys);
          const added = shuffleKeys(
            [...new Set(catalog.items.map((w) => w.key))].filter((k) => !known.has(k)),
            this.random,
          );
          const order: CatalogOrder = {
            catalogVersion: catalog.version,
            keys: [...current.order.keys, ...added],
            createdAt: current.order.createdAt,
          };
          tx.objectStore(STORE_CATALOG).put({ catalog, order } satisfies CatalogRecord, CATALOG_KEY);
          return { outcome: 'revised' as const, catalog, order, mutationToken: settings.mutationToken };
        }
        if (current) {
          const cmp = compareCatalogVersion(current.catalog, catalog);
          if (cmp === 'same' && isOrderForCatalog(current.order, current.catalog)) {
            return {
              outcome: 'same' as const,
              catalog: current.catalog,
              order: current.order,
              mutationToken: settings.mutationToken,
            };
          }
          if (cmp !== 'newer' && cmp !== 'same') {
            throw new StorageError('catalog-rejected', `incoming catalog is ${cmp}`);
          }
        }
        tx.objectStore(STORE_CATALOG).put({ catalog, order: freshOrder } satisfies CatalogRecord, CATALOG_KEY);
        const decisions = tx.objectStore(STORE_DECISIONS);
        const metaStore = tx.objectStore(STORE_METADATA);
        const newSrc = parseIsoDateTime(catalog.sourceFetchedAt) ?? 0;
        for (const work of catalog.items) {
          const d = (await req(decisions.get(work.key))) as Decision | undefined;
          if (d?.status !== 'saved') continue;
          const existing = (await req(metaStore.get(work.key))) as SavedMetadata | undefined;
          const existingSrc = existing ? parseIsoDateTime(existing.sourceFetchedAt) : null;
          // 新しい取得日時を後退させない。ただし未来日時（時計逆行の疑い）の記録は正当な版で置き換える。
          if (existing && existingSrc !== null && existingSrc > newSrc && isMetadataUsable(existing, nowMs)) {
            continue;
          }
          const meta = metadataFromWork(work, catalog, nowMs, this.ttlMs);
          // 短期カタログには上映時間・監督が無いので、保存済みの値は持ち越す。
          const keepInfo = meta && meta.movieInfo === undefined && existing?.mediaType === 'movie' ? normalizeMovieInfo(existing.movieInfo) : null;
          if (meta) metaStore.put(keepInfo !== null ? { ...meta, movieInfo: keepInfo } : meta);
        }
        // カタログ切替でUndoを失効させる（metadataも変わり得るため）。
        const token = this.newToken(settings.mutationToken);
        const imageConfig = isImageConfigUsable(catalog.imageConfig, nowMs)
          ? catalog.imageConfig
          : settings.imageConfig;
        tx.objectStore(STORE_SETTINGS).put(
          { ...settings, mutationToken: token, imageConfig } satisfies StoredSettings,
          SETTINGS_KEY,
        );
        return { outcome: 'adopted' as const, catalog, order: freshOrder, mutationToken: token };
      },
      this.hooks,
    );
  }

  /** 保存/スキップ。未判断から新規なら上限を検査する。savedなら有効catalogからmetadataを作る。 */
  async decide(
    key: WorkKey,
    status: DecisionStatus,
    expectedToken: string,
    /** 端末catalogに無い作品（長期DBの過去候補）を保存するとき、その作品と元の実取得時刻。期限は元取得から数える。 */
    source?: { readonly work: Work; readonly sourceFetchedAt: string },
  ): Promise<DecisionMutationResult> {
    if (!isWorkKey(key)) throw new StorageError('invalid', `invalid key: ${String(key)}`);
    if (status !== 'saved' && status !== 'skipped') throw new StorageError('invalid', 'invalid status');
    const nowMs = this.nowMs();
    const updatedAt = new Date(nowMs).toISOString();
    return runTx(
      this.requireDb(),
      MUTATION_STORES,
      'readwrite',
      async (tx) => {
        const { token } = await this.checkAndRotate(tx, expectedToken);
        const decisions = tx.objectStore(STORE_DECISIONS);
        const metaStore = tx.objectStore(STORE_METADATA);
        const before = ((await req(decisions.get(key))) as Decision | undefined) ?? null;
        const beforeMetaRaw = ((await req(metaStore.get(key))) as SavedMetadata | undefined) ?? null;
        const beforeMetadata =
          before?.status === 'saved' && beforeMetaRaw && isMetadataUsable(beforeMetaRaw, nowMs)
            ? beforeMetaRaw
            : null;
        if (before === null) {
          const count = await req(decisions.count());
          if (count + 1 > MAX_DECISIONS) {
            throw new StorageError('limit', `decision limit ${MAX_DECISIONS} reached`);
          }
        }
        decisions.put({ key, status, updatedAt } satisfies Decision);
        if (status === 'saved') {
          const catalog = await this.liveCatalog(tx, nowMs);
          const work = catalog?.items.find((w) => w.key === key);
          let fresh = work && catalog ? metadataFromWork(work, catalog, nowMs, this.ttlMs) : null;
          if (
            fresh === null &&
            source !== undefined &&
            source.work.key === key &&
            !isFromFuture(source.sourceFetchedAt, nowMs)
          ) {
            fresh = metadataFromWork(source.work, { sourceFetchedAt: source.sourceFetchedAt }, nowMs, this.ttlMs);
          }
          const keepExisting =
            before?.status === 'saved' && beforeMetaRaw !== null && isMetadataLive(beforeMetaRaw, nowMs);
          if (fresh) metaStore.put(fresh);
          // 既存の期限内metadataは触らず残す（疑わしいだけでは消さない。表示可否は読取時に判定）。
          else if (!keepExisting) metaStore.delete(key);
        } else {
          metaStore.delete(key);
        }
        return {
          mutationToken: token,
          undo: { kind: 'decide' as const, key, beforeDecision: before, beforeMetadata, afterToken: token },
        };
      },
      this.hooks,
    );
  }

  /**
   * 棚から外す。同じkeyのsavedをskipped（日時は操作時刻）へ同じtransactionで置き換え、metadataも消す。
   * 未判断へ戻さないので探すには再表示しない（「スキップを見直す」では他のスキップと同様に戻る）。
   * 置換なので件数は増えず上限検査は不要。Undoは元のsaved判断とmetadataを復元する。
   */
  async removeSaved(key: WorkKey, expectedToken: string): Promise<DecisionMutationResult> {
    if (!isWorkKey(key)) throw new StorageError('invalid', `invalid key: ${String(key)}`);
    const nowMs = this.nowMs();
    const updatedAt = new Date(nowMs).toISOString();
    return runTx(
      this.requireDb(),
      MUTATION_STORES,
      'readwrite',
      async (tx) => {
        const { token } = await this.checkAndRotate(tx, expectedToken);
        const decisions = tx.objectStore(STORE_DECISIONS);
        const metaStore = tx.objectStore(STORE_METADATA);
        const before = ((await req(decisions.get(key))) as Decision | undefined) ?? null;
        if (before?.status !== 'saved') throw new StorageError('not-found', `${key} is not saved`);
        const metaRaw = ((await req(metaStore.get(key))) as SavedMetadata | undefined) ?? null;
        const beforeMetadata = metaRaw && isMetadataUsable(metaRaw, nowMs) ? metaRaw : null;
        decisions.put({ key, status: 'skipped', updatedAt } satisfies Decision);
        metaStore.delete(key);
        return {
          mutationToken: token,
          undo: { kind: 'remove' as const, key, beforeDecision: before, beforeMetadata, afterToken: token },
        };
      },
      this.hooks,
    );
  }

  /**
   * 直前1操作を取り消す。現在tokenがundo.afterTokenと一致しなければconflict。
   * 判断を元へ戻し、有効なmetadataだけ元の期限のまま復元する（期限を延ばさない）。新tokenを発行。
   */
  async undo(record: UndoRecord): Promise<MutationResult> {
    if (!isWorkKey(record.key)) throw new StorageError('invalid', 'invalid undo record');
    const nowMs = this.nowMs();
    return runTx(
      this.requireDb(),
      MUTATION_STORES,
      'readwrite',
      async (tx) => {
        const { token } = await this.checkAndRotate(tx, record.afterToken);
        const decisions = tx.objectStore(STORE_DECISIONS);
        const metaStore = tx.objectStore(STORE_METADATA);
        const before = record.beforeDecision;
        if (before === null) decisions.delete(record.key);
        else decisions.put({ key: before.key, status: before.status, updatedAt: before.updatedAt });
        const m = record.beforeMetadata;
        if (before?.status === 'saved' && m && m.key === record.key && isMetadataUsable(m, nowMs)) {
          metaStore.put(m);
        } else if (before?.status !== 'saved') {
          metaStore.delete(record.key);
        }
        // savedへ戻すがmetadataを使えない場合は現在の記録に触れない（期限切れは清掃で、疑わしいものは読取で除外）。
        return { mutationToken: token };
      },
      this.hooks,
    );
  }

  /** スキップ記録だけを解除する。 */
  async resetSkipped(expectedToken: string): Promise<MutationResult & { removed: number }> {
    return runTx(
      this.requireDb(),
      MUTATION_STORES,
      'readwrite',
      async (tx) => {
        const { token } = await this.checkAndRotate(tx, expectedToken);
        const decisions = tx.objectStore(STORE_DECISIONS);
        const keys = await req(decisions.index(STATUS_INDEX).getAllKeys('skipped'));
        const metaStore = tx.objectStore(STORE_METADATA);
        for (const k of keys) {
          decisions.delete(k);
          metaStore.delete(k);
        }
        return { mutationToken: token, removed: keys.length };
      },
      this.hooks,
    );
  }

  /** 判断と棚metadataを全消去する。 */
  async clearDecisions(expectedToken: string): Promise<MutationResult> {
    return runTx(
      this.requireDb(),
      MUTATION_STORES,
      'readwrite',
      async (tx) => {
        const { token } = await this.checkAndRotate(tx, expectedToken);
        tx.objectStore(STORE_DECISIONS).clear();
        tx.objectStore(STORE_METADATA).clear();
        return { mutationToken: token };
      },
      this.hooks,
    );
  }

  /** 絞り込みの保存（判断ではないのでtokenは変えない）。 */
  async setFilter(filter: Filter): Promise<void> {
    if (!FILTERS.includes(filter)) throw new StorageError('invalid', 'invalid filter');
    await runTx(
      this.requireDb(),
      [STORE_SETTINGS],
      'readwrite',
      async (tx) => {
        const settings = await this.readSettings(tx);
        tx.objectStore(STORE_SETTINGS).put({ ...settings, filter } satisfies StoredSettings, SETTINGS_KEY);
      },
      this.hooks,
    );
  }

  /**
   * 期限切れの掃除: metadata（期限切れ・saved以外への孤立）、期限切れcatalog、期限切れ画像設定。
   * 判断は消さない。tokenは変えない（Undo側でも期限を検査するため）。
   */
  async cleanupExpired(): Promise<CleanupResult> {
    const nowMs = this.nowMs();
    return runTx(
      this.requireDb(),
      MUTATION_STORES,
      'readwrite',
      async (tx) => {
        const metaStore = tx.objectStore(STORE_METADATA);
        const decisions = tx.objectStore(STORE_DECISIONS);
        const metas = (await req(metaStore.getAll())) as SavedMetadata[];
        const savedKeys = new Set(
          (await req(decisions.index(STATUS_INDEX).getAllKeys('saved'))) as WorkKey[],
        );
        let removedMetadata = 0;
        for (const m of metas) {
          if (!isMetadataLive(m, nowMs) || !savedKeys.has(m.key)) {
            metaStore.delete(m.key);
            removedMetadata++;
          }
        }
        const rec = (await req(tx.objectStore(STORE_CATALOG).get(CATALOG_KEY))) as CatalogRecord | undefined;
        let removedCatalog = false;
        if (rec && getFreshness(rec.catalog, nowMs).status === 'expired') {
          tx.objectStore(STORE_CATALOG).delete(CATALOG_KEY);
          removedCatalog = true;
        }
        const settings = await this.readSettings(tx);
        let removedImageConfig = false;
        if (settings.imageConfig !== null && !isImageConfigLive(settings.imageConfig, nowMs)) {
          tx.objectStore(STORE_SETTINGS).put({ ...settings, imageConfig: null } satisfies StoredSettings, SETTINGS_KEY);
          removedImageConfig = true;
        }
        return { removedMetadata, removedCatalog, removedImageConfig };
      },
      this.hooks,
    );
  }

  /**
   * バックアップの適用（検証済み・正規化済みの判断だけを渡す）。1 transactionで、tokenが変わっていれば拒否。
   * merge: 同一keyは端末側優先。和集合が上限を越えれば拒否。
   * replace: 旧判断・旧metadataを消し、入力で置き換える。
   * どちらも有効な端末内catalogにあるsavedだけmetadataを補完する（通信しない）。
   */
  async importDecisions(input: {
    readonly expectedToken: string;
    readonly mode: ImportMode;
    readonly decisions: readonly Decision[];
  }): Promise<ImportResult> {
    if (input.mode !== 'merge' && input.mode !== 'replace') throw new StorageError('invalid', 'invalid mode');
    if (input.decisions.length > MAX_DECISIONS) {
      throw new StorageError('limit', `backup has more than ${MAX_DECISIONS} decisions`);
    }
    const seen = new Set<string>();
    for (const d of input.decisions) {
      if (!isWorkKey(d.key) || (d.status !== 'saved' && d.status !== 'skipped') || seen.has(d.key)) {
        throw new StorageError('invalid', 'invalid decision in import');
      }
      if (parseIsoDateTime(d.updatedAt) === null) throw new StorageError('invalid', 'invalid updatedAt');
      seen.add(d.key);
    }
    const nowMs = this.nowMs();
    return runTx(
      this.requireDb(),
      MUTATION_STORES,
      'readwrite',
      async (tx) => {
        const { token } = await this.checkAndRotate(tx, input.expectedToken);
        const decisions = tx.objectStore(STORE_DECISIONS);
        const metaStore = tx.objectStore(STORE_METADATA);
        let toWrite: readonly Decision[];
        let total: number;
        if (input.mode === 'replace') {
          decisions.clear();
          metaStore.clear();
          toWrite = input.decisions;
          total = input.decisions.length;
        } else {
          const existing = new Set((await req(decisions.getAllKeys())) as string[]);
          toWrite = input.decisions.filter((d) => !existing.has(d.key));
          total = existing.size + toWrite.length;
          if (total > MAX_DECISIONS) {
            throw new StorageError('limit', `merged decisions would be ${total} (max ${MAX_DECISIONS})`);
          }
        }
        const catalog = await this.liveCatalog(tx, nowMs);
        const works = new Map(catalog?.items.map((w) => [w.key, w]) ?? []);
        for (const d of toWrite) {
          decisions.put({ key: d.key, status: d.status, updatedAt: d.updatedAt } satisfies Decision);
          if (d.status !== 'saved' || !catalog) continue;
          const work = works.get(d.key);
          const meta = work ? metadataFromWork(work, catalog, nowMs, this.ttlMs) : null;
          if (meta) metaStore.put(meta);
        }
        return { mutationToken: token, added: toWrite.length, total };
      },
      this.hooks,
    );
  }
}

/** DBを開く。DB名・IDBFactory・時計・UUID生成を注入できる。 */
export async function openMiruStorage(options: StorageOptions = {}): Promise<MiruStorage> {
  const factory = options.indexedDB ?? (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  if (!factory) throw new StorageError('unavailable', 'IndexedDB is not available');
  const uuid = options.randomUUID ?? (() => globalThis.crypto.randomUUID());
  const clock = options.now ?? (() => Date.now());
  // 誤設定はDBを開く前に拒否する。
  assertValidMetadataTtl(options.metadataTtlMs ?? METADATA_TTL_MS);
  const db = await openDatabase({
    factory,
    dbName: options.dbName ?? DEFAULT_DB_NAME,
    initialSettings: (): StoredSettings => ({
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      filter: 'all',
      mutationToken: uuid(),
      imageConfig: null,
    }),
  });
  return new MiruStorage(db, options, uuid, clock);
}
