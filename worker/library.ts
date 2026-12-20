// アトミル長期作品DB（第1段階）。既存SQLite DurableObjectに別テーブルを置き、1作品1行で保持する。
// - key（movie:id / tv:id）は一意。seqは挿入時に1度だけ振る安定連番（更新では変えない・再利用しない）。
// - sourceFetchedAtは元カタログの実取得時刻をそのまま使う。同じ版を読み直しても期限は延びない。
// - 元取得から150日で読取り対象外になり、定期掃除で消す（期限インデックスの範囲だけを走査）。
// - 画像バイナリ・個人情報は持たない。予告・単社は別列（作品JSONの更新で消えない）。単社は元取得・確認とも
//   72時間以内のものだけページに出す。予告/単社の更新では元取得時刻・期限を延ばさない。
// - 未確認作品は主キーだけのキュー表で管理し、毎5分の付与の余り枠で照会する（全表走査しない）。
// - 初回ページには最新の有効な短期版のitems:[]（context）を付ける。
// - 件数上限は持たない（1000件上限は既存の短期カタログだけ）。
// - 失敗は呼出し側で握りつぶす前提（現行サイトの経路を止めない）。
// Cloudflare型に依存しない構造型だけを使う（tests/はブラウザー側tsconfigでも型検査されるため）。
import { parseIsoDateTime } from '../src/domain/time';
import type { Catalog, Work } from '../src/domain/types';
import { MAX_CATALOG_BYTES, isSoleJpService, isYoutubeTrailerId, utf8ByteLength, validateCatalog } from '../src/domain/validate';
import { parseRefillVersion } from './refill';

export const LIBRARY_PATH = '/internal/library';
export const LIBRARY_BEFORE_HEADER = 'X-Library-Before';
/** ランダム巡回の開始点（rkey空間内・利用者識別を含まない乱数）。 */
export const LIBRARY_START_HEADER = 'X-Library-Start';
/**
 * rkeyの値域 [1, SPAN)。挿入時に1度だけ振る不変の一意乱数。巡回の論理座標は
 * 開始点Sより下（rkey<S）を rkey+SPAN、S以上を rkey に写し、降順に読む（最後に1回だけ折り返す）。
 * 論理座標の最大は SPAN+S-1 < 2^53 で安全な整数に収まる。
 */
export const LIBRARY_RKEY_SPAN = 2 ** 52;
/** 巡回の開始点は32種類だけ（1 + k*2^47, k=0..31）。同じページを利用者間で共有しキャッシュに乗せる。 */
export const LIBRARY_START_BUCKETS = 32;
export const LIBRARY_START_STEP = LIBRARY_RKEY_SPAN / LIBRARY_START_BUCKETS;
/** k番目の開始点。 */
export function libraryBucketStart(k: number): number {
  return 1 + k * LIBRARY_START_STEP;
}
/** 32種類の開始点のどれかか。 */
export function isLibraryStart(v: unknown): v is number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) return false;
  const k = (v - 1) / LIBRARY_START_STEP;
  return Number.isInteger(k) && k < LIBRARY_START_BUCKETS;
}
export const LIBRARY_TABLE = 'library_works';
export const LIBRARY_META_TABLE = 'library_meta';
/** 予告/単社の未確認キュー（seqが主キーのみ。追加インデックスなし。空なら照会は即終了）。 */
export const LIBRARY_QUEUE_TABLE = 'library_enrich_queue';
/** 単社表示を出す期間（元取得から・確認から）。 */
export const LIBRARY_SOLE_TTL_MS = 72 * 60 * 60 * 1000;
/** 1回のnextEnrichで見るキュー先頭の最大行数（短期側で確認済みの行はここで消化する）。 */
export const LIBRARY_QUEUE_SCAN = 50;
/** 照会失敗（429以外）をこの回数で確認済み扱い。 */
export const LIBRARY_ENRICH_MAX_FAILURES = 2;
const SCHEMA_VERSION = '3';
/** 元取得からの保持期間。 */
export const LIBRARY_RETENTION_MS = 150 * 24 * 60 * 60 * 1000;
/** 期限前の自動再取得を始める経過時間（元取得から120日以上150日未満が対象）。 */
export const LIBRARY_REFRESH_AFTER_MS = 120 * 24 * 60 * 60 * 1000;
/** 期限前更新の試行回数（予約済みの送信を数える。429は数えない）。達した作品は飛ばし、150日で消える。 */
export const LIBRARY_REFRESH_MAX_FAILURES = 2;
/** 期限前更新の失敗回数表（seq主キーのみ。成功・掃除で消す）。 */
export const LIBRARY_REFRESH_FAIL_TABLE = 'library_refresh_fail';
/** 1回のnextRefreshで索引から読む最大行数。 */
export const LIBRARY_REFRESH_SCAN = 20;
export const LIBRARY_PAGE_LIMIT = 100;
/** ランダム巡回の続き（start&before）の1回の上限。1MiBを超える分は次の未出位置から。 */
export const LIBRARY_CONT_PAGE_LIMIT = 500;
export const LIBRARY_MAX_PAGE_BYTES = 1024 * 1024;
/** 1回の掃除で消す最大行数（長時間の書込みを避ける）。 */
export const LIBRARY_PURGE_BATCH = 500;
/** IN句1回あたりのkey数。 */
const LOOKUP_BATCH = 50;
/** 取得時刻の未来側の許容（時計ずれ）。 */
const MAX_FUTURE_SKEW_MS = 10 * 60 * 1000;

export type SqlValue = string | number | null;

/** Cloudflare SqlStorage.exec と同じ形の最小ポート。 */
export interface LibrarySql {
  exec(query: string, ...bindings: SqlValue[]): { toArray(): Record<string, unknown>[] };
}

export interface LibraryEntry {
  readonly work: Work;
  readonly sourceFetchedAt: string;
}

export interface LibraryPage {
  /** 初回（beforeなし）だけ。最新の有効な短期版のitems:[]（期限切れ・無しはnull）。 */
  readonly context?: Catalog | null;
  readonly total: number;
  readonly items: LibraryEntry[];
  readonly nextBefore: number | null;
}

export interface LibraryWriteResult {
  readonly inserted: number;
  readonly updated: number;
  readonly skipped: number;
}

/** CloudRefillDepsへ渡す任意ポート（次タスクで毎時の新作品だけを別途投入する）。 */
export interface LibraryPort {
  /** 現在のカタログ全体を差分取り込み（同じ版は何もしない）。 */
  syncCatalog(catalog: Catalog, now: number): void;
  /** 個別作品の差分UPSERT。 */
  upsert(entries: readonly LibraryEntry[], now: number): LibraryWriteResult;
  /** 期限切れ行の掃除（最大LIBRARY_PURGE_BATCH行）。消した行数。 */
  purge(now: number): number;
  /**
   * 未確認キューの先頭（新しいseq順）から最大limit件。短期版にある作品は除外し、
   * そのうち短期側で確認済み（shortDone）のものは照会せずに確認済みにする。全表走査はしない。
   */
  nextEnrich(limit: number, now: number, shortKeys: ReadonlySet<string>, shortDone: ReadonlySet<string>): LibraryEnrichTarget[];
  /** 照会結果を予告/単社の列だけに反映（元取得時刻・期限は変えない）。null=失敗（429以外）。 */
  applyEnrich(seq: number, result: { readonly youtubeTrailerId?: string | null; readonly soleJpService?: string | null } | null, now: number): void;
  /** 短期側で確認した作品をキューから外す。 */
  markChecked(keys: readonly string[], now: number): void;
  /**
   * 任意。元取得から120日以上150日未満の作品を古い順に最大limit件（fetched_ms索引の範囲だけ。
   * 試行上限に達した先頭の行は永続カーソルで飛ばす）。
   */
  nextRefresh?(limit: number, now: number): LibraryEnrichTarget[];
  /** 任意。送信予約の直後に試行を1回数える（失敗・中断も含め有限回）。 */
  beginRefresh?(seq: number): void;
  /** 任意。上流429で送れなかった試行を戻す（作品の失敗に数えない）。 */
  cancelRefresh?(seq: number): void;
  /**
   * 任意。期限前更新の成功。作品本体・予告・単社を新しい値に置き換え（無い値は消す）、元取得時刻を
   * fetchedMsへ進める。seq・rkeyは変えない。行が既に同じか新しい取得なら何もしない。
   */
  applyRefresh?(seq: number, work: Work, extras: { readonly youtubeTrailerId: string | null; readonly soleJpService: string | null }, fetchedMs: number, now: number): boolean;
}

export interface LibraryEnrichTarget {
  readonly seq: number;
  readonly work: Work;
}

/** 保存用の作品形。予告・単社は別列に置く（JSONの更新で消えないように）。 */
function baseWork(w: Work): Work {
  if (w.soleJpService === undefined && w.youtubeTrailerId === undefined) return w;
  const { soleJpService: _s, youtubeTrailerId: _t, ...rest } = w;
  return rest;
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}
function int(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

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

/** 保持期間内の実取得時刻か（未来・不正・150日超はnull）。 */
function fetchedMs(iso: string, now: number): number | null {
  const t = parseIsoDateTime(iso);
  if (t === null || !Number.isFinite(now)) return null;
  if (t > now + MAX_FUTURE_SKEW_MS) return null;
  if (!(now - t < LIBRARY_RETENTION_MS)) return null;
  return t;
}

/** 保存済み行の有効な予告ID（無ければnull）。 */
function storedTrailer(json: string): string | null {
  try {
    const v = (JSON.parse(json) as { youtubeTrailerId?: unknown }).youtubeTrailerId;
    return isYoutubeTrailerId(v) ? v : null;
  } catch {
    return null;
  }
}

interface SyncMarker {
  version: string;
  count: number;
}

export class SqliteLibrary implements LibraryPort {
  private ready = false;

  constructor(
    private readonly sql: LibrarySql,
    /** transactionSync相当（同期closureを原子的に確定）。 */
    private readonly transact: <T>(fn: () => T) => T = (fn) => fn(),
    /** rkey用の乱数（[1, SPAN)の整数。範囲外・使用済みは引き直す）。 */
    private readonly randomKey: () => number = defaultRandomKey,
  ) {}

  /** 未使用のrkey（一意索引で1件照会）。 */
  private freshRkey(): number {
    for (;;) {
      const k = this.randomKey();
      if (!isRkey(k)) continue;
      if (this.sql.exec(`SELECT 1 AS x FROM ${LIBRARY_TABLE} WHERE rkey = ?`, k).toArray().length === 0) return k;
    }
  }

  /** 既存テーブル・KVには触れない。別テーブルだけをCREATE IF NOT EXISTS。 */
  private init(): void {
    if (this.ready) return;
    const s = this.sql;
    s.exec(
      `CREATE TABLE IF NOT EXISTS ${LIBRARY_TABLE} (` +
        'seq INTEGER PRIMARY KEY AUTOINCREMENT, ' +
        'wkey TEXT NOT NULL UNIQUE, ' +
        'fetched_ms INTEGER NOT NULL, ' +
        'fetched_at TEXT NOT NULL, ' +
        'work TEXT NOT NULL, trailer TEXT, sole TEXT, sole_ms INTEGER, checked_ms INTEGER, rkey INTEGER)',
    );
    s.exec(`CREATE INDEX IF NOT EXISTS ${LIBRARY_TABLE}_fetched ON ${LIBRARY_TABLE} (fetched_ms)`);
    s.exec(`CREATE TABLE IF NOT EXISTS ${LIBRARY_META_TABLE} (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
    s.exec(`CREATE TABLE IF NOT EXISTS ${LIBRARY_QUEUE_TABLE} (seq INTEGER PRIMARY KEY, fails INTEGER NOT NULL DEFAULT 0)`);
    s.exec(`CREATE TABLE IF NOT EXISTS ${LIBRARY_REFRESH_FAIL_TABLE} (seq INTEGER PRIMARY KEY, fails INTEGER NOT NULL DEFAULT 0)`);
    const schema = this.getMeta('schema');
    if (schema !== SCHEMA_VERSION) {
      // 旧段階の表へ列を追加（既にあればエラーを無視）。
      for (const col of ['trailer TEXT', 'sole TEXT', 'sole_ms INTEGER', 'checked_ms INTEGER', 'rkey INTEGER']) {
        try {
          s.exec(`ALTER TABLE ${LIBRARY_TABLE} ADD COLUMN ${col}`);
        } catch {
          // 既存列
        }
      }
    }
    s.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${LIBRARY_TABLE}_rkey ON ${LIBRARY_TABLE} (rkey)`);
    if (schema !== SCHEMA_VERSION) {
      this.transact(() => {
        // 第2段階より前の既存行は1度だけ未確認キューへ（'2'からの移行では済んでいる）。
        if (schema !== '2') {
          s.exec(`INSERT OR IGNORE INTO ${LIBRARY_QUEUE_TABLE} (seq, fails) SELECT seq, 0 FROM ${LIBRARY_TABLE} WHERE checked_ms IS NULL`);
        }
        // rkeyの無い既存行へ1度だけ振る（以後不変）。
        for (const r of s.exec(`SELECT seq FROM ${LIBRARY_TABLE} WHERE rkey IS NULL`).toArray()) {
          const seq = int(r['seq']);
          if (seq !== null) s.exec(`UPDATE ${LIBRARY_TABLE} SET rkey = ? WHERE seq = ?`, this.freshRkey(), seq);
        }
        this.setMeta('schema', SCHEMA_VERSION);
      });
    }
    this.ready = true;
  }

  private getMeta(k: string): string | null {
    const row = this.sql.exec(`SELECT v FROM ${LIBRARY_META_TABLE} WHERE k = ?`, k).toArray()[0];
    return row === undefined || typeof row['v'] !== 'string' ? null : row['v'];
  }

  private setMeta(k: string, v: string): void {
    this.sql.exec(
      `INSERT INTO ${LIBRARY_META_TABLE} (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
      k,
      v,
    );
  }

  /** 保存中の行数（初回だけCOUNT(*)で作り、以後は増減で保つ）。 */
  private storedCount(): number {
    const v = this.getMeta('count');
    const n = v === null ? NaN : Number(v);
    if (Number.isSafeInteger(n) && n >= 0) return n;
    const row = this.sql.exec(`SELECT COUNT(*) AS n FROM ${LIBRARY_TABLE}`).toArray()[0];
    const c = typeof row?.['n'] === 'number' ? row['n'] : 0;
    this.setMeta('count', String(c));
    return c;
  }

  private readMarker(): SyncMarker | null {
    const v = this.getMeta('sync');
    if (v === null) return null;
    try {
      const m = JSON.parse(v) as Partial<SyncMarker>;
      return typeof m.version === 'string' && typeof m.count === 'number' && Number.isSafeInteger(m.count)
        ? { version: m.version, count: m.count }
        : null;
    } catch {
      return null;
    }
  }

  syncCatalog(catalog: Catalog, now: number): void {
    this.init();
    const { marker, hasContext } = this.transact(() => ({ marker: this.readMarker(), hasContext: this.getMeta('context') !== null }));
    const context = JSON.stringify({ ...catalog, items: [] } satisfies Catalog);
    if (marker !== null && marker.version === catalog.version) {
      if (!hasContext) this.transact(() => this.setMeta('context', context));
      return; // 同じ版: 作品の読み書きなし・延長なし
    }
    const mv = marker === null ? null : parseRefillVersion(marker.version);
    const cv = parseRefillVersion(catalog.version);
    let candidates: readonly Work[];
    if (mv !== null && cv !== null && mv.base === cv.base) {
      if (cv.revision < mv.revision) return; // 古い版で巻き戻さない
      // 同じ系列の新しい版: 新しい末尾分と、付与で変わり得る作品（予告あり・単社あり）だけを比較する。
      candidates = catalog.items.filter(
        (w, i) => i >= marker!.count || w.youtubeTrailerId !== undefined || w.soleJpService !== undefined,
      );
    } else {
      candidates = catalog.items; // 初回・新しい系列
    }
    const entries = candidates.map((work) => ({ work, sourceFetchedAt: catalog.sourceFetchedAt }));
    this.transact(() => {
      this.write(entries, now);
      this.setMeta('sync', JSON.stringify({ version: catalog.version, count: catalog.items.length } satisfies SyncMarker));
      this.setMeta('context', context);
    });
  }

  upsert(entries: readonly LibraryEntry[], now: number): LibraryWriteResult {
    this.init();
    return this.transact(() => this.write(entries, now));
  }

  /** transact内で呼ぶ。差分だけを書く（同一内容・古い取得は書かない）。 */
  private write(entries: readonly LibraryEntry[], now: number): LibraryWriteResult {
    const countBefore = this.storedCount(); // 挿入前に確定（初回のCOUNT(*)と二重計上しない）
    let inserted = 0;
    let updated = 0;
    let skipped = 0;
    // 入力内の重複keyは新しい取得（同時刻なら後勝ち）だけを残す。
    const byKey = new Map<string, { json: string; ms: number; at: string; trailer: string | null; sole: string | null }>();
    for (const e of entries) {
      const ms = fetchedMs(e.sourceFetchedAt, now);
      const w = ms === null ? null : validateLibraryWork(e.work);
      if (ms === null || w === null) {
        skipped++;
        continue;
      }
      const prev = byKey.get(w.key);
      if (prev !== undefined) {
        skipped++;
        if (prev.ms > ms) continue;
      }
      byKey.set(w.key, {
        json: JSON.stringify(baseWork(w)),
        ms,
        at: new Date(ms).toISOString(),
        trailer: w.youtubeTrailerId ?? null,
        sole: w.soleJpService ?? null,
      });
    }
    const keys = [...byKey.keys()];
    interface Cur { seq: number; ms: number; json: string; trailer: string | null; trailerCol: string | null; soleMs: number | null; sole: string | null; checked: number | null }
    const existing = new Map<string, Cur>();
    for (let i = 0; i < keys.length; i += LOOKUP_BATCH) {
      const part = keys.slice(i, i + LOOKUP_BATCH);
      const rows = this.sql
        .exec(
          `SELECT seq, wkey, fetched_ms, work, trailer, sole, sole_ms, checked_ms FROM ${LIBRARY_TABLE} WHERE wkey IN (${part.map(() => '?').join(', ')})`,
          ...part,
        )
        .toArray();
      for (const r of rows) {
        const seq = int(r['seq']);
        const ms = int(r['fetched_ms']);
        const json = str(r['work']);
        if (typeof r['wkey'] === 'string' && seq !== null && ms !== null && json !== null) {
          existing.set(r['wkey'], {
            seq, ms, json,
            // 旧形式（JSON内の予告）も引き継ぐ。
            trailer: str(r['trailer']) ?? storedTrailer(json),
            trailerCol: str(r['trailer']),
            sole: str(r['sole']),
            soleMs: int(r['sole_ms']),
            checked: int(r['checked_ms']),
          });
        }
      }
    }
    for (const [key, e] of byKey) {
      const cur = existing.get(key);
      if (cur === undefined) {
        // 同時投入の重複にも備え、一意制約で無視する（seqは消費しない）。新規は未確認キューへ。
        this.sql.exec(
          `INSERT INTO ${LIBRARY_TABLE} (wkey, fetched_ms, fetched_at, work, trailer, sole, sole_ms, rkey) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(wkey) DO NOTHING`,
          key,
          e.ms,
          e.at,
          e.json,
          e.trailer,
          e.sole,
          e.sole === null ? null : e.ms,
          this.freshRkey(),
        );
        this.sql.exec(`INSERT OR IGNORE INTO ${LIBRARY_QUEUE_TABLE} (seq, fails) SELECT seq, 0 FROM ${LIBRARY_TABLE} WHERE wkey = ?`, key);
        inserted++;
        continue;
      }
      let changed = false;
      // 実取得が新しい場合だけ時刻を進める（再発見は実取得の新しい値を使う）。同じ取得なら内容差分だけ（期限は延ばさない）。
      if (e.ms > cur.ms || (e.ms === cur.ms && e.json !== cur.json)) {
        this.sql.exec(
          `UPDATE ${LIBRARY_TABLE} SET fetched_ms = ?, fetched_at = ?, work = ? WHERE seq = ? AND fetched_ms <= ?`,
          e.ms,
          e.at,
          e.json,
          cur.seq,
          e.ms,
        );
        changed = true;
        // 新しい取得で、確認が無い/古い（単社が出せない）ものだけ再確認キューへ。同じ取得では再照会しない。
        if (e.ms > cur.ms && (cur.checked === null || !(now - cur.checked < LIBRARY_SOLE_TTL_MS))) {
          this.sql.exec(`INSERT OR IGNORE INTO ${LIBRARY_QUEUE_TABLE} (seq, fails) VALUES (?, 0)`, cur.seq);
        }
      }
      // 予告・単社は別列。入力に無ければ保存値を保つ。DB側の確認より古い取得の値では上書きしない。
      // ただし新しい取得での再発見でも、最後の確認（無ければ元取得）から120日以上の予告は持ち越さない
      // （再発見だけで古い予告が延命しないように。再確認キューで新しく照会する）。
      const staleTrailer = e.ms > cur.ms && !(now - (cur.checked ?? cur.ms) < LIBRARY_REFRESH_AFTER_MS);
      const trailer =
        e.trailer !== null && e.trailer !== cur.trailer && (cur.trailer === null || cur.checked === null || e.ms > cur.checked)
          ? e.trailer
          : staleTrailer
            ? null
            : cur.trailer;
      if (trailer !== cur.trailerCol) {
        this.sql.exec(`UPDATE ${LIBRARY_TABLE} SET trailer = ? WHERE seq = ?`, trailer, cur.seq);
        changed = true;
      }
      if (e.sole !== null && (cur.soleMs === null || e.ms >= cur.soleMs) && (e.sole !== cur.sole || e.ms !== cur.soleMs)) {
        this.sql.exec(`UPDATE ${LIBRARY_TABLE} SET sole = ?, sole_ms = ? WHERE seq = ?`, e.sole, e.ms, cur.seq);
        changed = true;
      }
      if (changed) updated++;
      else skipped++;
    }
    if (inserted > 0) this.setMeta('count', String(countBefore + inserted));
    return { inserted, updated, skipped };
  }

  purge(now: number): number {
    if (!Number.isFinite(now)) return 0;
    this.init();
    const cutoff = now - LIBRARY_RETENTION_MS;
    return this.transact(() => {
      const rows = this.sql
        .exec(`SELECT seq FROM ${LIBRARY_TABLE} WHERE fetched_ms <= ? ORDER BY fetched_ms LIMIT ?`, cutoff, LIBRARY_PURGE_BATCH)
        .toArray();
      const seqs = rows.map((r) => r['seq']).filter((s): s is number => typeof s === 'number');
      if (seqs.length === 0) return 0;
      const countBefore = this.storedCount();
      for (let i = 0; i < seqs.length; i += LOOKUP_BATCH) {
        const part = seqs.slice(i, i + LOOKUP_BATCH);
        this.sql.exec(`DELETE FROM ${LIBRARY_TABLE} WHERE seq IN (${part.map(() => '?').join(', ')})`, ...part);
        this.sql.exec(`DELETE FROM ${LIBRARY_QUEUE_TABLE} WHERE seq IN (${part.map(() => '?').join(', ')})`, ...part);
        this.sql.exec(`DELETE FROM ${LIBRARY_REFRESH_FAIL_TABLE} WHERE seq IN (${part.map(() => '?').join(', ')})`, ...part);
      }
      this.setMeta('count', String(Math.max(0, countBefore - seqs.length)));
      return seqs.length;
    });
  }

  nextEnrich(limit: number, now: number, shortKeys: ReadonlySet<string>, shortDone: ReadonlySet<string>): LibraryEnrichTarget[] {
    if (!(limit > 0) || !Number.isFinite(now)) return [];
    this.init();
    const cutoff = now - LIBRARY_RETENTION_MS;
    return this.transact(() => {
      // キュー（主キー）の先頭だけを見る。空なら即終了（作品表は走査しない）。
      const rows = this.sql
        .exec(
          `SELECT q.seq AS seq, w.wkey AS wkey, w.work AS work, w.fetched_ms AS fetched_ms FROM ${LIBRARY_QUEUE_TABLE} q ` +
            `JOIN ${LIBRARY_TABLE} w ON w.seq = q.seq ORDER BY q.seq DESC LIMIT ?`,
          LIBRARY_QUEUE_SCAN,
        )
        .toArray();
      const out: LibraryEnrichTarget[] = [];
      const drop: number[] = [];
      const doneSeqs: number[] = [];
      for (const r of rows) {
        const seq = int(r['seq']);
        const key = str(r['wkey']);
        const ms = int(r['fetched_ms']);
        if (seq === null || key === null || ms === null) continue;
        if (shortKeys.has(key)) {
          if (shortDone.has(key)) doneSeqs.push(seq); // 短期側で同じ系列に確認済み: 照会しない
          continue; // 短期側で確認する
        }
        if (!(ms > cutoff)) {
          drop.push(seq); // 保持期限切れ（掃除待ち）は照会しない
          continue;
        }
        let w: Work | null = null;
        try {
          w = validateLibraryWork(JSON.parse(str(r['work']) ?? 'null'));
        } catch {
          w = null;
        }
        if (w === null) {
          drop.push(seq);
          continue;
        }
        if (out.length < limit) out.push({ seq, work: w });
      }
      const del = [...drop, ...doneSeqs];
      if (del.length > 0) this.sql.exec(`DELETE FROM ${LIBRARY_QUEUE_TABLE} WHERE seq IN (${del.map(() => '?').join(', ')})`, ...del);
      if (doneSeqs.length > 0) {
        this.sql.exec(`UPDATE ${LIBRARY_TABLE} SET checked_ms = ? WHERE seq IN (${doneSeqs.map(() => '?').join(', ')})`, now, ...doneSeqs);
      }
      return out;
    });
  }

  applyEnrich(
    seq: number,
    result: { readonly youtubeTrailerId?: string | null; readonly soleJpService?: string | null } | null,
    now: number,
  ): void {
    this.init();
    this.transact(() => {
      if (result === null) {
        const row = this.sql.exec(`SELECT fails FROM ${LIBRARY_QUEUE_TABLE} WHERE seq = ?`, seq).toArray()[0];
        if (row === undefined) return;
        const n = (int(row['fails']) ?? 0) + 1;
        if (n < LIBRARY_ENRICH_MAX_FAILURES) {
          this.sql.exec(`UPDATE ${LIBRARY_QUEUE_TABLE} SET fails = ? WHERE seq = ?`, n, seq);
          return;
        }
      } else {
        // 予告・単社の列だけ（元取得時刻・期限は変えない）。得られなかった値は保存値を保つ。
        const t = isYoutubeTrailerId(result.youtubeTrailerId) ? result.youtubeTrailerId : null;
        const s = isSoleJpService(result.soleJpService) ? result.soleJpService : null;
        if (t !== null) this.sql.exec(`UPDATE ${LIBRARY_TABLE} SET trailer = ? WHERE seq = ?`, t, seq);
        // 予告なしの確認で、前回確認（無ければ元取得）から120日以上の古い予告は持ち越さない。
        else {
          this.sql.exec(
            `UPDATE ${LIBRARY_TABLE} SET trailer = NULL WHERE seq = ? AND trailer IS NOT NULL AND COALESCE(checked_ms, fetched_ms) <= ?`,
            seq,
            now - LIBRARY_REFRESH_AFTER_MS,
          );
        }
        if (s !== null) this.sql.exec(`UPDATE ${LIBRARY_TABLE} SET sole = ?, sole_ms = ? WHERE seq = ?`, s, now, seq);
      }
      this.sql.exec(`UPDATE ${LIBRARY_TABLE} SET checked_ms = ? WHERE seq = ?`, now, seq);
      this.sql.exec(`DELETE FROM ${LIBRARY_QUEUE_TABLE} WHERE seq = ?`, seq);
    });
  }

  private readRefreshCursor(): { ms: number; seq: number } | null {
    const v = this.getMeta('refresh_cursor');
    if (v === null) return null;
    try {
      const c = JSON.parse(v) as { ms?: unknown; seq?: unknown };
      return Number.isSafeInteger(c.ms) && Number.isSafeInteger(c.seq) ? { ms: c.ms as number, seq: c.seq as number } : null;
    } catch {
      return null;
    }
  }

  nextRefresh(limit: number, now: number): LibraryEnrichTarget[] {
    if (!(limit > 0) || !Number.isFinite(now)) return [];
    this.init();
    const lower = now - LIBRARY_RETENTION_MS; // fetched_ms > lower（150日未満）
    const upper = now - LIBRARY_REFRESH_AFTER_MS; // fetched_ms <= upper（120日以上）
    return this.transact(() => {
      const cur = this.readRefreshCursor() ?? { ms: lower, seq: 0 };
      // fetched_ms索引の範囲だけを古い順に（seqは索引に含まれるrowid）。上限に達した先頭行はカーソルで飛ばす。
      const rows = this.sql
        .exec(
          `SELECT w.seq AS seq, w.wkey AS wkey, w.work AS work, w.fetched_ms AS fetched_ms, f.fails AS fails FROM ${LIBRARY_TABLE} w ` +
            `LEFT JOIN ${LIBRARY_REFRESH_FAIL_TABLE} f ON f.seq = w.seq ` +
            'WHERE w.fetched_ms > ? AND w.fetched_ms <= ? AND w.fetched_ms >= ? AND (w.fetched_ms, w.seq) > (?, ?) ' +
            'ORDER BY w.fetched_ms, w.seq LIMIT ?',
          lower,
          upper,
          cur.ms,
          cur.ms,
          cur.seq,
          LIBRARY_REFRESH_SCAN,
        )
        .toArray();
      const out: LibraryEnrichTarget[] = [];
      let skip: { ms: number; seq: number } | null = null;
      const given: number[] = [];
      let prefix = true;
      for (const r of rows) {
        const seq = int(r['seq']);
        const ms = int(r['fetched_ms']);
        if (seq === null || ms === null) continue;
        let w: Work | null = null;
        if ((int(r['fails']) ?? 0) < LIBRARY_REFRESH_MAX_FAILURES) {
          try {
            w = validateLibraryWork(JSON.parse(str(r['work']) ?? 'null'));
          } catch {
            w = null;
          }
          if (w !== null && w.key !== str(r['wkey'])) w = null;
        }
        if (w === null) {
          // 試行上限・壊れた行: 以後は照会しない（150日で掃除）。先頭に連続する分だけカーソルを進める。
          if (prefix) {
            skip = { ms, seq };
            given.push(seq);
          }
          continue;
        }
        prefix = false;
        if (out.length < limit) out.push({ seq, work: w });
        else break;
      }
      if (skip !== null) {
        this.setMeta('refresh_cursor', JSON.stringify(skip));
        this.sql.exec(`DELETE FROM ${LIBRARY_REFRESH_FAIL_TABLE} WHERE seq IN (${given.map(() => '?').join(', ')})`, ...given);
      }
      return out;
    });
  }

  beginRefresh(seq: number): void {
    this.init();
    this.transact(() => {
      this.sql.exec(
        `INSERT INTO ${LIBRARY_REFRESH_FAIL_TABLE} (seq, fails) VALUES (?, 1) ON CONFLICT(seq) DO UPDATE SET fails = fails + 1`,
        seq,
      );
    });
  }

  cancelRefresh(seq: number): void {
    this.init();
    this.transact(() => {
      this.sql.exec(`UPDATE ${LIBRARY_REFRESH_FAIL_TABLE} SET fails = fails - 1 WHERE seq = ?`, seq);
      this.sql.exec(`DELETE FROM ${LIBRARY_REFRESH_FAIL_TABLE} WHERE seq = ? AND fails <= 0`, seq);
    });
  }

  applyRefresh(
    seq: number,
    work: Work,
    extras: { readonly youtubeTrailerId: string | null; readonly soleJpService: string | null },
    fetchedMs: number,
    now: number,
  ): boolean {
    if (!Number.isSafeInteger(fetchedMs) || !Number.isFinite(now) || fetchedMs > now + MAX_FUTURE_SKEW_MS) return false;
    const w = validateLibraryWork(baseWork(work));
    if (w === null) return false;
    const trailer = isYoutubeTrailerId(extras.youtubeTrailerId) ? extras.youtubeTrailerId : null;
    const sole = isSoleJpService(extras.soleJpService) ? extras.soleJpService : null;
    this.init();
    return this.transact(() => {
      const row = this.sql.exec(`SELECT wkey, fetched_ms FROM ${LIBRARY_TABLE} WHERE seq = ?`, seq).toArray()[0];
      const ms = int(row?.['fetched_ms']);
      if (row === undefined || str(row['wkey']) !== w.key || ms === null || !(fetchedMs > ms)) return false;
      // 本体・予告・単社を新しい値へ置換（古い予告・単社は持ち越さない）。seq・rkeyは不変。
      this.sql.exec(
        `UPDATE ${LIBRARY_TABLE} SET fetched_ms = ?, fetched_at = ?, work = ?, trailer = ?, sole = ?, sole_ms = ?, checked_ms = ? WHERE seq = ?`,
        fetchedMs,
        new Date(fetchedMs).toISOString(),
        JSON.stringify(w),
        trailer,
        sole,
        sole === null ? null : fetchedMs,
        now,
        seq,
      );
      this.sql.exec(`DELETE FROM ${LIBRARY_REFRESH_FAIL_TABLE} WHERE seq = ?`, seq);
      this.sql.exec(`DELETE FROM ${LIBRARY_QUEUE_TABLE} WHERE seq = ?`, seq);
      return true;
    });
  }

  markChecked(keys: readonly string[], now: number): void {
    if (keys.length === 0) return;
    this.init();
    this.transact(() => {
      for (let i = 0; i < keys.length; i += LOOKUP_BATCH) {
        const part = keys.slice(i, i + LOOKUP_BATCH);
        const ph = part.map(() => '?').join(', ');
        this.sql.exec(
          `DELETE FROM ${LIBRARY_QUEUE_TABLE} WHERE seq IN (SELECT seq FROM ${LIBRARY_TABLE} WHERE wkey IN (${ph}))`,
          ...part,
        );
        this.sql.exec(`UPDATE ${LIBRARY_TABLE} SET checked_ms = ? WHERE wkey IN (${ph})`, now, ...part);
      }
    });
  }

  /** 保存済みの短期版コンテキスト（items:[]・検証済み・期限内のみ）。 */
  private readContext(now: number): Catalog | null {
    const v = this.getMeta('context');
    if (v === null) return null;
    try {
      const r = validateCatalog(JSON.parse(v));
      if (!r.ok || r.catalog.items.length !== 0) return null;
      const exp = parseIsoDateTime(r.catalog.expiresAt);
      return exp !== null && now < exp ? r.catalog : null;
    } catch {
      return null;
    }
  }

  /**
   * 読取り専用（書込みなし。初回のテーブル作成だけはCREATE IF NOT EXISTS）。
   * startなし: 新しいseqから降順（試験・検証用）。startあり: rkeyの論理座標で降順に巡回
   * （rkey<startを先に、続けてrkey>=startを。全件に当たるまで重複なし）。beforeは前ページのnextBefore。
   */
  readPage(before: number | null, now: number, start: number | null = null): LibraryPage {
    this.init();
    const cutoff = now - LIBRARY_RETENTION_MS;
    return this.transact(() => {
      // 全件数はメタの件数から期限切れ（未掃除分のみ・インデックス範囲）を引く。全走査しない。
      const expiredRow = this.sql.exec(`SELECT COUNT(*) AS n FROM ${LIBRARY_TABLE} WHERE fetched_ms <= ?`, cutoff).toArray()[0];
      const expired = typeof expiredRow?.['n'] === 'number' ? expiredRow['n'] : 0;
      const v = this.getMeta('count');
      const counted = v === null ? NaN : Number(v);
      const base = Number.isSafeInteger(counted) && counted >= 0
        ? counted
        : Number(this.sql.exec(`SELECT COUNT(*) AS n FROM ${LIBRARY_TABLE}`).toArray()[0]?.['n'] ?? 0);
      const total = Math.max(0, base - expired);
      const head = before === null ? { context: this.readContext(now) } : {};
      const cols = 'seq, fetched_ms, fetched_at, work, trailer, sole, sole_ms, rkey';
      // 初回・連番順は100件、ランダム巡回の続きは500件（各区間1回のLIMIT付き範囲検索、折返しは1回だけ）。
      const limit = start !== null && before !== null ? LIBRARY_CONT_PAGE_LIMIT : LIBRARY_PAGE_LIMIT;
      const want = limit + 1;
      // 各行を続き位置（論理座標）とともに読む。
      const rows: { cur: number; r: Record<string, unknown> }[] = [];
      const take = (query: string, toCur: (r: Record<string, unknown>) => number | null, ...b: SqlValue[]): void => {
        for (const r of this.sql.exec(query, ...b, want - rows.length).toArray()) {
          const cur = toCur(r);
          if (cur !== null) rows.push({ cur, r });
        }
      };
      if (start === null) {
        take(
          `SELECT ${cols} FROM ${LIBRARY_TABLE} WHERE seq < ? AND fetched_ms > ? ORDER BY seq DESC LIMIT ?`,
          (r) => int(r['seq']),
          before ?? Number.MAX_SAFE_INTEGER,
          cutoff,
        );
      } else {
        const span = LIBRARY_RKEY_SPAN;
        const b = before ?? span + start;
        const rk = (add: number) => (r: Record<string, unknown>) => {
          const k = int(r['rkey']);
          return k === null ? null : k + add;
        };
        // 第1区間: rkey < start（論理座標 rkey+span）。
        if (b > span) {
          take(
            `SELECT ${cols} FROM ${LIBRARY_TABLE} WHERE rkey < ? AND fetched_ms > ? ORDER BY rkey DESC LIMIT ?`,
            rk(span),
            Math.min(b - span, start),
            cutoff,
          );
        }
        // 第2区間（1回だけ折り返す）: start <= rkey < min(b, span)。
        if (rows.length < want) {
          take(
            `SELECT ${cols} FROM ${LIBRARY_TABLE} WHERE rkey >= ? AND rkey < ? AND fetched_ms > ? ORDER BY rkey DESC LIMIT ?`,
            rk(0),
            start,
            Math.min(b, span),
            cutoff,
          );
        }
      }
      const items: LibraryEntry[] = [];
      // 末尾の `"nextBefore":<最大桁>` 分も見込む。
      let bytes = utf8ByteLength(JSON.stringify({ ...head, total, items: [], nextBefore: Number.MAX_SAFE_INTEGER }));
      let lastSeq: number | null = null;
      let more = rows.length > limit;
      for (const { cur, r } of rows.slice(0, limit)) {
        let entry: LibraryEntry | null = null;
        try {
          const raw = typeof r['work'] === 'string' ? (JSON.parse(r['work']) as Record<string, unknown>) : null;
          const at = r['fetched_at'];
          const ms = int(r['fetched_ms']);
          if (raw !== null && typeof raw === 'object' && typeof at === 'string' && parseIsoDateTime(at) !== null && ms !== null) {
            const { soleJpService: _s, youtubeTrailerId: legacyTrailer, ...rest } = raw;
            const trailer = str(r['trailer']) ?? (isYoutubeTrailerId(legacyTrailer) ? legacyTrailer : null);
            // 単社は元取得・確認とも72時間以内の確認済みだけ（古い作品は省略）。
            const sole = str(r['sole']);
            const soleMs = int(r['sole_ms']);
            const soleOk = sole !== null && soleMs !== null && now - ms < LIBRARY_SOLE_TTL_MS && now - soleMs < LIBRARY_SOLE_TTL_MS;
            const w = validateLibraryWork({
              ...rest,
              ...(trailer !== null ? { youtubeTrailerId: trailer } : {}),
              ...(soleOk ? { soleJpService: sole } : {}),
            });
            if (w !== null) entry = { work: w, sourceFetchedAt: at };
          }
        } catch {
          entry = null;
        }
        if (entry !== null) {
          const add = utf8ByteLength(JSON.stringify(entry)) + 1;
          if (bytes + add > LIBRARY_MAX_PAGE_BYTES || bytes + add > MAX_CATALOG_BYTES) {
            more = true;
            break;
          }
          bytes += add;
          items.push(entry);
        }
        lastSeq = cur; // 壊れた行も飛ばして続きへ進む
      }
      return { ...head, total, items, nextBefore: more && lastSeq !== null ? lastSeq : null };
    });
  }
}

/** `before`クエリの厳密検証。初回はクエリ無し（null）。不正はundefined。 */
export function parseLibraryQuery(search: string): number | null | undefined {
  if (search === '') return null;
  const m = /^\?before=([1-9][0-9]{0,15})$/.exec(search);
  if (m === null) return undefined;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) ? n : undefined;
}

function isRkey(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v < LIBRARY_RKEY_SPAN;
}

/** [1, 2^52) の一様乱数（crypto。0は呼出側で引き直す）。 */
function defaultRandomKey(): number {
  const a = new Uint32Array(2);
  crypto.getRandomValues(a);
  return (a[0]! % 2 ** 20) * 2 ** 32 + a[1]!;
}

export interface LibraryRequest {
  /** ランダム巡回の開始点（nullは連番順）。 */
  readonly start: number | null;
  readonly before: number | null;
}

/** start/beforeの範囲検査（startあり: 32種類の開始点のどれか、1<=before<=SPAN+start）。 */
function checkRequest(start: number | null, before: number | null): LibraryRequest | undefined {
  if (start !== null && !isLibraryStart(start)) return undefined;
  if (before !== null && !(Number.isSafeInteger(before) && before >= 1)) return undefined;
  if (start !== null && before !== null && before > LIBRARY_RKEY_SPAN + start) return undefined;
  return { start, before };
}

/** /api/libraryのクエリの厳密検証。'' / ?before=N（連番順・試験用）/ ?start=S / ?start=S&before=N。不正はundefined。 */
export function parseLibraryRequest(search: string): LibraryRequest | undefined {
  if (search === '') return { start: null, before: null };
  const m = /^\?(?:before=([1-9][0-9]{0,15})|start=([1-9][0-9]{0,15})(?:&before=([1-9][0-9]{0,15}))?)$/.exec(search);
  if (m === null) return undefined;
  if (m[1] !== undefined) return checkRequest(null, Number(m[1]));
  return checkRequest(Number(m[2]), m[3] === undefined ? null : Number(m[3]));
}

/** 内部ヘッダー（start/before）の検証。 */
export function parseLibraryHeaders(start: string | null, before: string | null): LibraryRequest | undefined {
  const s = parseLibraryBeforeHeader(start);
  const b = parseLibraryBeforeHeader(before);
  if (s === undefined || b === undefined) return undefined;
  return checkRequest(s, b);
}

/** 内部ヘッダー値（数字のみ）。 */
export function parseLibraryBeforeHeader(v: string | null): number | null | undefined {
  if (v === null) return null;
  if (!/^[1-9][0-9]{0,15}$/.test(v)) return undefined;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : undefined;
}
