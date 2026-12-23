// 公開タイムライン（直近7日の「作品キー＋サーバー時刻」だけ）。利用者情報は保存しない。
// 表はDO SQLiteの timeline(at INTEGER PRIMARY KEY, wkey TEXT)。照会はすべて主キー（時刻）範囲で、全表走査しない。
// 作品の中身は長期作品DB（library_works）の有効行からだけ返す（上流0）。
import { LIBRARY_RETENTION_MS, LIBRARY_TABLE, validateLibraryWork, type LibrarySql } from './library';

export const TIMELINE_TABLE = 'timeline';
/** DO内部専用ルート（DO bindingからのみ到達）。 */
export const TIMELINE_PAGE_PATH = '/internal/timeline';
export const TIMELINE_POST_PATH = '/internal/timeline-post';
export const TIMELINE_KEY_HEADER = 'X-Timeline-Key';
export const TIMELINE_BEFORE_HEADER = 'X-Timeline-Before';

/** 表示・保持期間。 */
export const TIMELINE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const TIMELINE_PAGE_SIZE = 20;
/** 1ページで読む時刻表の最大行数（欠落作品を飛ばしても上限内で止める）。 */
export const TIMELINE_SCAN_LIMIT = 100;
/** 応答本文の上限（超える分は次ページへ）。 */
export const TIMELINE_MAX_PAGE_BYTES = 64 * 1024;
export const TIMELINE_PER_MINUTE = 10;
export const TIMELINE_PER_DAY = 1200;
export const TIMELINE_DEDUP_MS = 5 * 60 * 1000;
export const TIMELINE_PURGE_BATCH = 500;
export const TIMELINE_POST_MAX_BYTES = 80;
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** 取得時刻の未来側の許容（library.tsと同じ）。 */
const MAX_FUTURE_SKEW_MS = 10 * 60 * 1000;
const KEY_RE = /^(movie|tv):[1-9][0-9]{0,9}$/;
const BEFORE_RE = /^[1-9][0-9]{0,15}$/;

export function isTimelineKey(v: unknown): v is string {
  return typeof v === 'string' && KEY_RE.test(v);
}

/** before（エポックms）の検証。null=未指定、undefined=不正。 */
export function parseTimelineBefore(raw: string | null): number | null | undefined {
  if (raw === null) return null;
  if (!BEFORE_RE.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : undefined;
}

/** 公開GETのquery（空か ?before=数字 のみ）。 */
export function parseTimelineQuery(search: string): number | null | undefined {
  if (search === '') return null;
  const m = /^\?before=([0-9]+)$/.exec(search);
  return m === null ? undefined : parseTimelineBefore(m[1]!);
}

/** POST本文（厳密に {"key":"movie:1"} の形だけ）。不正はnull。 */
export function parseTimelineBody(text: string): string | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const keys = Object.keys(v);
  if (keys.length !== 1 || keys[0] !== 'key') return null;
  const key = (v as { key: unknown }).key;
  return isTimelineKey(key) ? key : null;
}

export interface TimelineItem {
  readonly key: string;
  readonly title: string;
  readonly posterPath: string | null;
  readonly mediaType: 'movie' | 'tv';
  readonly year: number | null;
  readonly overview: string;
  readonly at: number;
}
export interface TimelinePage {
  readonly items: TimelineItem[];
  readonly nextBefore: number | null;
}
export type TimelineAddResult = 'ok' | 'duplicate' | 'unknown_work' | 'rate_limited';

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) ? v : null;
}

export class SqliteTimeline {
  private ready = false;

  constructor(
    private readonly sql: LibrarySql,
    private readonly transact: <T>(fn: () => T) => T = (fn) => fn(),
  ) {}

  private init(): void {
    if (this.ready) return;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS ${TIMELINE_TABLE} (at INTEGER PRIMARY KEY, wkey TEXT NOT NULL)`);
    this.ready = true;
  }

  private count(from: number): number {
    const r = this.sql.exec(`SELECT COUNT(*) AS n FROM ${TIMELINE_TABLE} WHERE at > ?`, from).toArray()[0];
    return num(r?.['n']) ?? 0;
  }

  /** 長期作品DBの有効行（期限内・検証済み）か。表が無ければfalse。 */
  private isActiveWork(key: string, now: number): boolean {
    let rows: Record<string, unknown>[];
    try {
      rows = this.sql
        .exec(
          `SELECT work FROM ${LIBRARY_TABLE} WHERE wkey = ? AND fetched_ms > ? AND fetched_ms <= ?`,
          key,
          now - LIBRARY_RETENTION_MS,
          now + MAX_FUTURE_SKEW_MS,
        )
        .toArray();
    } catch {
      return false;
    }
    const raw = rows[0]?.['work'];
    if (typeof raw !== 'string') return false;
    try {
      const w = validateLibraryWork(JSON.parse(raw));
      return w !== null && w.key === key;
    } catch {
      return false;
    }
  }

  /** 1件記録する。重複（5分内の同キー）は書かずにduplicate。上限超過はrate_limited。 */
  add(key: string, now: number): TimelineAddResult {
    if (!isTimelineKey(key) || !Number.isSafeInteger(now) || now <= 0) return 'unknown_work';
    this.init();
    return this.transact(() => {
      // 5分内の行数は毎分上限で高々50行（主キー範囲）。
      const dup = this.sql
        .exec(`SELECT 1 AS x FROM ${TIMELINE_TABLE} WHERE at > ? AND wkey = ? LIMIT 1`, now - TIMELINE_DEDUP_MS, key)
        .toArray();
      if (dup.length > 0) return 'duplicate';
      if (this.count(now - MINUTE_MS) >= TIMELINE_PER_MINUTE) return 'rate_limited';
      const dayStart = Math.floor(now / DAY_MS) * DAY_MS;
      if (this.count(dayStart - 1) >= TIMELINE_PER_DAY) return 'rate_limited';
      if (!this.isActiveWork(key, now)) return 'unknown_work';
      // 主キー一意のため同msは+1ずつずらす（最大値は主キー末尾の1件照会）。
      const last = num(this.sql.exec(`SELECT MAX(at) AS m FROM ${TIMELINE_TABLE}`).toArray()[0]?.['m']);
      const at = last !== null && last >= now ? last + 1 : now;
      this.sql.exec(`INSERT INTO ${TIMELINE_TABLE} (at, wkey) VALUES (?, ?)`, at, key);
      return 'ok';
    });
  }

  /** 新しい順の1ページ。before未満・直近7日・有効作品だけ。欠落作品は飛ばす。 */
  readPage(before: number | null, now: number): TimelinePage {
    this.init();
    const cutoff = now - TIMELINE_WINDOW_MS;
    const upper = before === null ? Number.MAX_SAFE_INTEGER : before;
    return this.transact(() => {
      let rows: Record<string, unknown>[];
      try {
        rows = this.sql
          .exec(
            `SELECT t.at AS at, t.wkey AS wkey, l.work AS work, l.fetched_ms AS fms FROM ` +
              `(SELECT at, wkey FROM ${TIMELINE_TABLE} WHERE at > ? AND at < ? ORDER BY at DESC LIMIT ?) t ` +
              `LEFT JOIN ${LIBRARY_TABLE} l ON l.wkey = t.wkey ORDER BY t.at DESC`,
            cutoff,
            upper,
            TIMELINE_SCAN_LIMIT,
          )
          .toArray();
      } catch {
        // 作品DB未作成（新規DO）。
        return { items: [], nextBefore: null };
      }
      const items: TimelineItem[] = [];
      let bytes = 32;
      let lastAt: number | null = null;
      for (const r of rows) {
        const at = num(r['at']);
        if (at === null) continue;
        const fms = num(r['fms']);
        let item: TimelineItem | null = null;
        if (fms !== null && fms > now - LIBRARY_RETENTION_MS && fms <= now + MAX_FUTURE_SKEW_MS && typeof r['work'] === 'string') {
          try {
            const w = validateLibraryWork(JSON.parse(r['work']));
            if (w !== null && w.key === r['wkey']) {
              item = { key: w.key, title: w.title, posterPath: w.posterPath, mediaType: w.mediaType, year: w.year, overview: w.overview, at };
            }
          } catch {
            item = null;
          }
        }
        if (item !== null) {
          const size = JSON.stringify(item).length * 3 + 1;
          if (items.length > 0 && bytes + size > TIMELINE_MAX_PAGE_BYTES) return { items, nextBefore: lastAt };
          items.push(item);
          bytes += size;
        }
        lastAt = at;
        if (items.length >= TIMELINE_PAGE_SIZE) break;
      }
      // 20件そろった、または走査上限に達した場合だけ続きがあり得る。
      const more = items.length >= TIMELINE_PAGE_SIZE || rows.length >= TIMELINE_SCAN_LIMIT;
      return { items, nextBefore: more && lastAt !== null && lastAt > cutoff ? lastAt : null };
    });
  }

  /** 7日を過ぎた行を最大batch件だけ古い順に消す（主キー範囲）。 */
  purge(now: number, batch: number = TIMELINE_PURGE_BATCH): number {
    if (!Number.isSafeInteger(now)) return 0;
    this.init();
    const cutoff = now - TIMELINE_WINDOW_MS;
    return this.transact(() => {
      const rows = this.sql
        .exec(`SELECT at FROM ${TIMELINE_TABLE} WHERE at <= ? ORDER BY at LIMIT ?`, cutoff, batch)
        .toArray();
      const last = num(rows[rows.length - 1]?.['at']);
      if (last === null) return 0;
      this.sql.exec(`DELETE FROM ${TIMELINE_TABLE} WHERE at <= ?`, last);
      return rows.length;
    });
  }
}
