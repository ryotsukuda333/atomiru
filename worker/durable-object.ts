// 実Cloudflare SQLite Durable Object。状態はSQLiteテーブル1つに置き、transactionSyncで確定する。
// 上流送信の可否・予算・再送防止はcoordinator.tsが判断する（プラットフォームのalarm「1回」に依存しない）。
// refill（追加読込み）はcloud-refill.tsが同じstore・予算キーを共有して判断する。
// このファイルはCloudflareの型（tsconfig.worker.json）で型検査する。
import {
  CRON_ENRICH_PATH,
  CRON_REFILL_PATH,
  CRON_SLOT_MS,
  CloudRefill,
  type EnrichOptions,
  SCHEDULED_TIME_HEADER,
  REFILL_PATH,
  isValidRefillVersion,
  nextRefillExpiry,
  probeCatalogKv,
  purgeExpiredRefill,
} from './cloud-refill';
import { Coordinator, type AlarmPlan, type CoordinatorStore, type StoreTx, type UpstreamGate } from './coordinator';
import { LIBRARY_BEFORE_HEADER, LIBRARY_PATH, LIBRARY_START_HEADER, SqliteLibrary, parseLibraryHeaders, type SqlValue } from './library';
import { readBMovieKeys } from './b-movies';
import { readCatalog } from './read-catalog';
import { runMeteredCron } from './row-budget';
import { isRefillFilter, parseRefillGenre } from './refill';
import { createTmdbAdapter } from './tmdb-adapter';
import {
  SqliteTimeline,
  TIMELINE_BEFORE_HEADER,
  TIMELINE_KEY_HEADER,
  TIMELINE_PAGE_PATH,
  TIMELINE_POST_PATH,
  isTimelineKey,
  parseTimelineBefore,
} from './timeline';
import type { CatalogKvMetadata } from './types';

export interface Env {
  /** 旧構成（Worker単体で静的配信）の互換用。Pages構成ではバインドしない。 */
  readonly ASSETS?: Fetcher;
  readonly CATALOG_KV: KVNamespace;
  readonly CATALOG_COORDINATOR: DurableObjectNamespace;
  /** Secret。Cloudflare側にのみ置く。 */
  readonly TMDB_API_TOKEN?: string;
  /** 'true'のときだけ上流を許可。未指定=0呼出。 */
  readonly ENABLE_UPSTREAM?: string;
  readonly VERIFY_DATE?: string;
}

/** DO内部専用のパス。DO bindingからのみ到達でき、公開ルートではない。 */
export const REGISTER_PATH = '/internal/register';
/** 公開GETで有効版が無いときの遅延初回構築。検証ジョブは作らない。 */
export const LAZY_REGISTER_PATH = '/internal/register-lazy';
export { CRON_ENRICH_PATH, CRON_REFILL_PATH, LIBRARY_BEFORE_HEADER, LIBRARY_PATH, LIBRARY_START_HEADER, REFILL_PATH, SCHEDULED_TIME_HEADER };

export function readGate(env: Pick<Env, 'TMDB_API_TOKEN' | 'ENABLE_UPSTREAM' | 'VERIFY_DATE'>): UpstreamGate {
  const token = env.TMDB_API_TOKEN;
  const enabled = env.ENABLE_UPSTREAM === 'true' && typeof token === 'string' && token.trim() !== '';
  const vd = env.VERIFY_DATE;
  return { enabled, verifyDate: typeof vd === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(vd) ? vd : null };
}

const TABLE = 'coordinator_state';

/**
 * DO SQLiteの実際の書込行（cursor.rowsWritten）の累計。SqliteCoordinatorStoreとSqliteLibraryの全execで
 * 結果を読み切った直後に同期加算する（行数はインデックス更新も含めSQLite側の実測）。
 * rowsWrittenが数値で無い環境では以後null（保守的な既定件数へ戻る）。
 */
export class RowMeter {
  private total = 0;
  private ok = true;

  /** execして結果を読み切り、書込行を加算する。 */
  exec<T extends Record<string, SqlStorageValue>>(sql: SqlStorage, query: string, ...bindings: unknown[]): T[] {
    const cursor = sql.exec<T>(query, ...bindings);
    const rows = cursor.toArray();
    const n = (cursor as { rowsWritten?: unknown }).rowsWritten;
    if (typeof n === 'number' && Number.isFinite(n) && n >= 0) this.total += n;
    else this.ok = false;
    return rows;
  }

  read(): number | null {
    return this.ok ? this.total : null;
  }
}

/** SQLite storage port。全操作はtransactionSyncの同期closure内で行う。 */
export class SqliteCoordinatorStore implements CoordinatorStore {
  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly meter: RowMeter = new RowMeter(),
  ) {
    meter.exec(storage.sql, `CREATE TABLE IF NOT EXISTS ${TABLE} (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
  }

  transaction<T>(fn: (tx: StoreTx) => T): T {
    const sql = this.storage.sql;
    const meter = this.meter;
    const tx: StoreTx = {
      get(key) {
        const row = meter.exec<{ v: string }>(sql, `SELECT v FROM ${TABLE} WHERE k = ?`, key)[0];
        return row === undefined ? undefined : JSON.parse(row.v);
      },
      put(key, value) {
        meter.exec(
          sql,
          `INSERT INTO ${TABLE} (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
          key,
          JSON.stringify(value),
        );
      },
      delete(key) {
        meter.exec(sql, `DELETE FROM ${TABLE} WHERE k = ?`, key);
      },
      keys(prefix) {
        return meter
          .exec<{ k: string }>(sql, `SELECT k FROM ${TABLE} WHERE substr(k, 1, ?) = ? ORDER BY k`, prefix.length, prefix)
          .map((r) => r.k);
      },
    };
    return this.storage.transactionSync(() => fn(tx));
  }
}

export class CatalogCoordinatorObject implements DurableObject {
  private readonly coordinator: Coordinator;
  private readonly store: SqliteCoordinatorStore;
  private readonly refill: CloudRefill;
  /** 長期作品DB（別テーブル。既存テーブル・KVとは独立）。 */
  private readonly library: SqliteLibrary;
  /** 公開タイムライン（同じSQLite・別テーブル。作品キーとサーバー時刻だけ）。 */
  private readonly timeline: SqliteTimeline;
  /** このDOインスタンスの実書込行の累計（Cron枠の予算計測用。再起動で0から数え直すが台帳はDO永続）。 */
  private readonly meter = new RowMeter();

  constructor(
    private readonly ctx: DurableObjectState,
    env: Env,
  ) {
    const gate = readGate(env);
    const meter = this.meter;
    const store = new SqliteCoordinatorStore(ctx.storage, meter);
    this.store = store;
    const sql = ctx.storage.sql;
    const libSql = {
      exec: (query: string, ...bindings: SqlValue[]) => {
        const rows = meter.exec<Record<string, SqlStorageValue>>(sql, query, ...bindings);
        return { toArray: () => rows };
      },
    };
    this.library = new SqliteLibrary(libSql, (fn) => ctx.storage.transactionSync(fn));
    this.timeline = new SqliteTimeline(libSql, (fn) => ctx.storage.transactionSync(fn));
    const createAdapter = () => {
      if (!gate.enabled || env.TMDB_API_TOKEN === undefined) throw new Error('upstream disabled');
      return createTmdbAdapter({
        fetch: (input, init) => fetch(input, init),
        apiToken: env.TMDB_API_TOKEN,
        now: () => Date.now(),
      });
    };
    this.coordinator = new Coordinator({
      store,
      // DO生成ごとに新しいtoken。consumedの所有者判定（重複通知と実再起動の区別）に使う。
      instanceToken: crypto.randomUUID(),
      now: () => Date.now(),
      random: () => Math.random(),
      newId: () => crypto.randomUUID(),
      gate,
      createAdapter,
      kv: {
        put: (key: string, value: string, options: { expiration: number; metadata: CatalogKvMetadata }) =>
          env.CATALOG_KV.put(key, value, options),
      },
      // 集計のみ。作品情報は渡されない。
      log: (event) => console.log(JSON.stringify(event)),
    });
    this.refill = new CloudRefill({
      store,
      now: () => Date.now(),
      gate,
      createAdapter,
      readBase: async () => {
        const res = await readCatalog(new Request('https://coordinator.internal/api/catalog'), {
          kv: env.CATALOG_KV,
          now: () => Date.now(),
        });
        if (res.status !== 200) {
          await res.body?.cancel().catch(() => {});
          return null;
        }
        return await res.text();
      },
      kvGetMetadata: async (key) => {
        const e = await env.CATALOG_KV.getWithMetadata(key, 'stream');
        void e.value?.cancel().catch(() => {});
        return e.value === null ? null : e.metadata;
      },
      kvPut: (key, value, options) => env.CATALOG_KV.put(key, value, options),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      probeKv: () => probeCatalogKv(env.CATALOG_KV, Date.now()),
      library: this.library,
    });
  }

  /** refill種・累積版の期限掃除alarmを確実に置く（coordinatorの計画は変えない）。 */
  private async ensureExpiryAlarm(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) {
      const exp = nextRefillExpiry(this.store);
      if (exp !== null) await this.ctx.storage.setAlarm(exp);
    }
  }

  private async apply(plan: AlarmPlan): Promise<void> {
    // refill種・累積版はexpiresAtで消すため、その時刻にもalarmを置く。
    const exp = nextRefillExpiry(this.store);
    if (plan.kind === 'set') await this.ctx.storage.setAlarm(exp === null ? plan.at : Math.min(plan.at, exp));
    else if (plan.kind === 'clear') {
      if (exp === null) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(exp);
    }
  }

  /** Worker からDO binding経由でだけ呼ばれる内部ルート。 */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === LIBRARY_PATH) return this.handleLibrary(request);
    if (request.method === 'GET' && url.pathname === TIMELINE_PAGE_PATH) return this.handleTimelinePage(request);
    if (request.method !== 'POST') return new Response(null, { status: 404 });
    if (url.pathname === TIMELINE_POST_PATH) return this.handleTimelinePost(request);
    if (url.pathname === REGISTER_PATH || url.pathname === LAZY_REGISTER_PATH) {
      await this.apply(this.coordinator.register({ allowVerify: url.pathname === REGISTER_PATH }));
      return new Response(null, { status: 204 });
    }
    if (url.pathname === CRON_REFILL_PATH) {
      // Cron専用（毎5分）。上流無効なら何もしない。検証ジョブは作らない（allowVerify:false固定）。
      // 枠時刻付きなら同じ直列チェーンで新規補充（最大2）→既存の予告付与（書込行の実測予算で0〜40）を毎回両方行う。
      // 枠時刻なし（旧Worker）は補充だけ。
      const startedAt = Date.now();
      const raw = request.headers.get(SCHEDULED_TIME_HEADER);
      if (raw !== null && !/^\d{1,16}$/.test(raw)) return new Response(null, { status: 400 });
      const st = raw === null ? undefined : Number(raw);
      if (st !== undefined && !Number.isSafeInteger(st)) return new Response(null, { status: 400 });
      if (st === undefined) {
        await this.runRefill(undefined, true);
        return new Response(null, { status: 204 });
      }
      await this.runMetered(st, startedAt, (allowDiscover) => this.runRefill(st, allowDiscover));
      return new Response(null, { status: 204 });
    }
    if (url.pathname === CRON_ENRICH_PATH) {
      // 旧Worker互換（予告/単社付与のみ）。上流無効・重複枠・予算なしは上流0。
      const startedAt = Date.now();
      const raw = request.headers.get(SCHEDULED_TIME_HEADER);
      const st = raw !== null && /^\d{1,16}$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(st)) return new Response(null, { status: 400 });
      await this.runMetered(st, startedAt, async () => {});
      return new Response(null, { status: 204 });
    }
    if (url.pathname === REFILL_PATH) {
      const version = request.headers.get('X-Catalog-Version');
      const filter = request.headers.get('X-Catalog-Filter');
      if (!isValidRefillVersion(version) || !isRefillFilter(filter)) return new Response(null, { status: 400 });
      const rawGenre = request.headers.get('X-Catalog-Genre');
      const genre = rawGenre === null ? null : parseRefillGenre(rawGenre, filter);
      if (rawGenre !== null && genre === null) return new Response(null, { status: 400 });
      const r = await this.refill.handle(version, filter, genre);
      await this.ensureExpiryAlarm();
      if (r.status === 204) return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
      const headers: Record<string, string> = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
      if (r.retryAfterSec !== undefined) headers['Retry-After'] = String(r.retryAfterSec);
      return new Response(r.body ?? JSON.stringify({ error: r.error ?? 'internal_error' }), { status: r.status, headers });
    }
    return new Response(null, { status: 404 });
  }

  /** 新規補充1枠（allowDiscover=falseは書込行の大幅な赤字で上流・DB書込みなし）。 */
  private async runRefill(st: number | undefined, allowDiscover: boolean): Promise<void> {
    const out = await this.refill.scheduled(st, { allowDiscover });
    if (out.kind === 'register') await this.apply(this.coordinator.register({ allowVerify: false }));
    else if (out.kind === 'refill') await this.ensureExpiryAlarm();
    const detail = out.kind === 'skip' ? out.reason : out.kind === 'refill' ? out.reply.status : null;
    console.log(JSON.stringify({ event: 'cron_refill', kind: out.kind, detail }));
  }

  /**
   * Cron 1枠を書込行の実測予算で行う（row-budget.ts）。開始から補充終了までの実測と繰越から
   * 予告付与の件数（0〜40）を決め、最後に枠全体の実書込を引いて台帳をDO永続に精算する。
   */
  private async runMetered(st: number, startedAt: number, refill: (allowDiscover: boolean) => Promise<void>): Promise<void> {
    try {
      const res = await runMeteredCron({
        store: this.store,
        slot: Math.floor(st / CRON_SLOT_MS),
        now: () => Date.now(),
        rowsWritten: () => this.meter.read(),
        refill,
        enrich: (limit) => this.runEnrich(st, limit === undefined ? { startedAtMs: startedAt } : { limit, startedAtMs: startedAt }),
      });
      console.log(JSON.stringify({ event: 'cron_rows', ...res }));
    } catch {
      console.log(JSON.stringify({ event: 'cron_rows', mode: 'error' }));
    }
  }

  /** 予告/単社付与1枠（重複枠は永続抑止・補充と同じ直列チェーン）。集計だけログに出す（作品情報は出さない）。 */
  private async runEnrich(st: number, opts: EnrichOptions): Promise<void> {
    const out = await this.refill.enrich(st, opts);
    if (out.kind === 'enriched') await this.ensureExpiryAlarm();
    console.log(
      JSON.stringify(
        out.kind === 'skip'
          ? { event: 'cron_enrich', kind: out.kind, detail: out.reason }
          : { event: 'cron_enrich', kind: out.kind, checked: out.checked, changed: out.changed, stopped: out.stopped },
      ),
    );
  }

  /** 長期DBの読取り専用ページ（上流0・書込みなし）。障害は503（現行サイトには影響しない）。 */
  private handleLibrary(request: Request): Response {
    const q = parseLibraryHeaders(request.headers.get(LIBRARY_START_HEADER), request.headers.get(LIBRARY_BEFORE_HEADER));
    const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
    if (q === undefined) return new Response(JSON.stringify({ error: 'invalid_request' }), { status: 400, headers });
    try {
      const now = Date.now();
      // B映画の記録（読取りのみ）。読めなければ印なし（通常ページはそのまま）。
      let bKeys: string[] = [];
      try {
        bKeys = this.store.transaction((tx) => readBMovieKeys(tx, now));
      } catch {
        bKeys = [];
      }
      const page = this.library.readPage(q.before, now, q.start, bKeys);
      return new Response(JSON.stringify(page), { status: 200, headers });
    } catch {
      return new Response(JSON.stringify({ error: 'library_unavailable' }), { status: 503, headers: { ...headers, 'Retry-After': '60' } });
    }
  }

  /** タイムラインの読取り専用ページ（上流0・書込みなし）。 */
  private handleTimelinePage(request: Request): Response {
    const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
    const before = parseTimelineBefore(request.headers.get(TIMELINE_BEFORE_HEADER));
    if (before === undefined) return new Response(JSON.stringify({ error: 'invalid_request' }), { status: 400, headers });
    try {
      return new Response(JSON.stringify(this.timeline.readPage(before, Date.now())), { status: 200, headers });
    } catch {
      return new Response(JSON.stringify({ error: 'timeline_unavailable' }), { status: 503, headers: { ...headers, 'Retry-After': '60' } });
    }
  }

  /** 検証済みの作品キー1つだけを記録（時刻はDOのサーバー時刻）。 */
  private handleTimelinePost(request: Request): Response {
    const key = request.headers.get(TIMELINE_KEY_HEADER);
    if (!isTimelineKey(key)) return new Response(null, { status: 400 });
    let r: ReturnType<SqliteTimeline['add']>;
    try {
      r = this.timeline.add(key, Date.now());
    } catch {
      return new Response(null, { status: 503, headers: { 'Retry-After': '60' } });
    }
    if (r === 'ok' || r === 'duplicate') return new Response(null, { status: 204 });
    if (r === 'rate_limited') return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
    return new Response(null, { status: 404 });
  }

  /** 進行はalarmのみ。再配信・自動再試行されても永続attemptで再送しない。 */
  async alarm(): Promise<void> {
    const now = Date.now();
    this.store.transaction((tx) => purgeExpiredRefill(tx, now));
    try {
      this.library.purge(now);
    } catch {
      // 長期DBの掃除失敗は既存の進行に影響させない（次回Cronでも掃除する）。
    }
    await this.apply(await this.coordinator.onAlarm());
  }
}
