// アトミル長期作品DB（第1段階）。既存SQLite DurableObjectに別テーブルを置き、1作品1行で保持する。
// - key（movie:id / tv:id）は一意。seqは挿入時に1度だけ振る安定連番（更新では変えない・再利用しない）。
// - sourceFetchedAtは元カタログの実取得時刻をそのまま使う。同じ版を読み直しても期限は延びない。
// - 元取得から150日で読取り対象外になり、定期掃除で消す（期限インデックスの範囲だけを走査）。
// - 画像バイナリ・個人情報は持たない。未確認になり得るsoleJpServiceは保存しない（長期ページで省略）。
// - 件数上限は持たない（1000件上限は既存の短期カタログだけ）。
// - 失敗は呼出し側で握りつぶす前提（現行サイトの経路を止めない）。
// Cloudflare型に依存しない構造型だけを使う（tests/はブラウザー側tsconfigでも型検査されるため）。
import { parseIsoDateTime } from '../src/domain/time';
import type { Catalog, Work } from '../src/domain/types';
import { MAX_CATALOG_BYTES, isYoutubeTrailerId, utf8ByteLength, validateCatalog } from '../src/domain/validate';
import { parseRefillVersion } from './refill';

export const LIBRARY_PATH = '/internal/library';
export const LIBRARY_BEFORE_HEADER = 'X-Library-Before';
export const LIBRARY_TABLE = 'library_works';
export const LIBRARY_META_TABLE = 'library_meta';
/** 元取得からの保持期間。 */
export const LIBRARY_RETENTION_MS = 150 * 24 * 60 * 60 * 1000;
export const LIBRARY_PAGE_LIMIT = 100;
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
}

/** 公開時の作品形。未確認になり得る単社表示は出さない。 */
function publicWork(w: Work): Work {
  if (w.soleJpService === undefined) return w;
  const { soleJpService: _omit, ...rest } = w;
  return rest;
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
  ) {}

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
        'work TEXT NOT NULL)',
    );
    s.exec(`CREATE INDEX IF NOT EXISTS ${LIBRARY_TABLE}_fetched ON ${LIBRARY_TABLE} (fetched_ms)`);
    s.exec(`CREATE TABLE IF NOT EXISTS ${LIBRARY_META_TABLE} (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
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
    const marker = this.transact(() => this.readMarker());
    if (marker !== null && marker.version === catalog.version) return; // 同じ版: 読み書きなし・延長なし
    const mv = marker === null ? null : parseRefillVersion(marker.version);
    const cv = parseRefillVersion(catalog.version);
    let candidates: readonly Work[];
    if (mv !== null && cv !== null && mv.base === cv.base) {
      if (cv.revision < mv.revision) return; // 古い版で巻き戻さない
      // 同じ系列の新しい版: 新しい末尾分と、予告付与で変わり得る作品（予告あり）だけを比較する。
      candidates = catalog.items.filter((w, i) => i >= marker!.count || w.youtubeTrailerId !== undefined);
    } else {
      candidates = catalog.items; // 初回・新しい系列
    }
    const entries = candidates.map((work) => ({ work, sourceFetchedAt: catalog.sourceFetchedAt }));
    this.transact(() => {
      this.write(entries, now);
      this.setMeta('sync', JSON.stringify({ version: catalog.version, count: catalog.items.length } satisfies SyncMarker));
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
    const byKey = new Map<string, { work: Work; json: string; ms: number; at: string }>();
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
      const stored = publicWork(w);
      byKey.set(w.key, { work: stored, json: JSON.stringify(stored), ms, at: new Date(ms).toISOString() });
    }
    const keys = [...byKey.keys()];
    const existing = new Map<string, { ms: number; json: string }>();
    for (let i = 0; i < keys.length; i += LOOKUP_BATCH) {
      const part = keys.slice(i, i + LOOKUP_BATCH);
      const rows = this.sql
        .exec(`SELECT wkey, fetched_ms, work FROM ${LIBRARY_TABLE} WHERE wkey IN (${part.map(() => '?').join(', ')})`, ...part)
        .toArray();
      for (const r of rows) {
        if (typeof r['wkey'] === 'string' && typeof r['fetched_ms'] === 'number' && typeof r['work'] === 'string') {
          existing.set(r['wkey'], { ms: r['fetched_ms'], json: r['work'] });
        }
      }
    }
    for (const [key, e] of byKey) {
      const cur = existing.get(key);
      if (cur === undefined) {
        // 同時投入の重複にも備え、一意制約で無視する（seqは消費しない）。
        this.sql.exec(
          `INSERT INTO ${LIBRARY_TABLE} (wkey, fetched_ms, fetched_at, work) VALUES (?, ?, ?, ?) ON CONFLICT(wkey) DO NOTHING`,
          key,
          e.ms,
          e.at,
          e.json,
        );
        inserted++;
        continue;
      }
      // Discoverの再発見は予告を持たない。保存済みの予告IDは引き継ぐ（予告の付与・更新は別処理）。
      if (e.work.youtubeTrailerId === undefined && e.ms >= cur.ms) {
        const kept = storedTrailer(cur.json);
        if (kept !== null) {
          e.work = { ...e.work, youtubeTrailerId: kept };
          e.json = JSON.stringify(e.work);
        }
      }
      // 実取得が新しい場合だけ時刻を進める。同じ取得なら内容差分だけ書く（期限は延ばさない）。
      if (e.ms > cur.ms || (e.ms === cur.ms && e.json !== cur.json)) {
        this.sql.exec(
          `UPDATE ${LIBRARY_TABLE} SET fetched_ms = ?, fetched_at = ?, work = ? WHERE wkey = ? AND fetched_ms <= ?`,
          e.ms,
          e.at,
          e.json,
          key,
          e.ms,
        );
        updated++;
      } else skipped++;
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
      }
      this.setMeta('count', String(Math.max(0, countBefore - seqs.length)));
      return seqs.length;
    });
  }

  /** 読取り専用（書込みなし。初回のテーブル作成だけはCREATE IF NOT EXISTS）。新しいseqから降順。 */
  readPage(before: number | null, now: number): LibraryPage {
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
      const rows = this.sql
        .exec(
          `SELECT seq, fetched_at, work FROM ${LIBRARY_TABLE} WHERE seq < ? AND fetched_ms > ? ORDER BY seq DESC LIMIT ?`,
          before ?? Number.MAX_SAFE_INTEGER,
          cutoff,
          LIBRARY_PAGE_LIMIT + 1,
        )
        .toArray();
      const items: LibraryEntry[] = [];
      // 末尾の `"nextBefore":<最大桁>` 分も見込む。
      let bytes = utf8ByteLength(JSON.stringify({ total, items: [], nextBefore: Number.MAX_SAFE_INTEGER }));
      let lastSeq: number | null = null;
      let more = rows.length > LIBRARY_PAGE_LIMIT;
      for (const r of rows.slice(0, LIBRARY_PAGE_LIMIT)) {
        const seq = r['seq'];
        if (typeof seq !== 'number') continue;
        let entry: LibraryEntry | null = null;
        try {
          const w = typeof r['work'] === 'string' ? validateLibraryWork(JSON.parse(r['work'])) : null;
          const at = r['fetched_at'];
          if (w !== null && typeof at === 'string' && parseIsoDateTime(at) !== null) entry = { work: publicWork(w), sourceFetchedAt: at };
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
        lastSeq = seq; // 壊れた行も飛ばして続きへ進む
      }
      return { total, items, nextBefore: more && lastSeq !== null ? lastSeq : null };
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

/** 内部ヘッダー値（数字のみ）。 */
export function parseLibraryBeforeHeader(v: string | null): number | null | undefined {
  if (v === null) return null;
  if (!/^[1-9][0-9]{0,15}$/.test(v)) return undefined;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : undefined;
}
