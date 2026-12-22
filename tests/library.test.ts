// T100: 長期作品DB（第1段階）。node:sqliteでDO SQLiteを模して試験する。実通信・上流なし。
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import {
  LIBRARY_BEFORE_HEADER,
  LIBRARY_MAX_PAGE_BYTES,
  LIBRARY_PAGE_LIMIT,
  LIBRARY_PATH,
  LIBRARY_RETENTION_MS,
  LIBRARY_RKEY_SPAN,
  LIBRARY_START_HEADER,
  LIBRARY_STATS_SLACK_MS,
  LIBRARY_CONT_PAGE_LIMIT,
  SqliteLibrary,
  libraryBucketStart,
  parseLibraryQuery,
  parseLibraryRequest,
  type LibraryPort,
  type LibrarySql,
  type SqlValue,
} from '../worker/library';
import { CloudRefill, ENRICH_DAILY_LIMIT, ENRICH_DEADLINE_MS, ENRICH_MAX_PER_RUN } from '../worker/cloud-refill';
import { KEYS, createMemoryStore, type RefillSeed } from '../worker/coordinator';
import type { TmdbAdapter, TmdbRequest } from '../worker/tmdb-adapter';
import type { Catalog, Work } from '../src/domain/types';
import { validateCatalog } from '../src/domain/validate';
import type { WorkKey } from '../src/domain/index';
import { LibraryFeed, parseLibraryPage } from '../src/catalog-client/library';
import type { FetchPort } from '../src/catalog-client/fetch';

const BASE = 'jp-2026-12-17-0123456789abcdef0123456789abcdef';
const BASE2 = 'jp-2026-12-18-0123456789abcdef0123456789abcdef';
const T0 = Date.parse('2026-12-17T03:00:00Z');
const DAY = 24 * 3600e3;
const TRAILER = 'abcdefghijk';

function work(id: number, extra: Partial<Work> = {}): Work {
  return {
    key: `movie:${id}`, id, mediaType: 'movie', title: `作品${id}`, overview: '', posterPath: null,
    year: 2020, genreIds: [18], isJapaneseAnime: false, ...extra,
  };
}
function catalog(items: Work[], version = BASE, fetched = T0): Catalog {
  const d = new Date(fetched + 9 * 3600e3).toISOString().slice(0, 10);
  return {
    schemaVersion: 1, version, jobDateJst: d, region: 'JP', language: 'ja-JP',
    providerIds: { movie: [8], tv: [8] },
    sourceFetchedAt: new Date(fetched).toISOString(), publishPreparedAt: new Date(fetched + 1000).toISOString(),
    freshUntil: new Date(fetched + DAY).toISOString(), expiresAt: new Date(fetched + 3 * DAY).toISOString(),
    imageConfig: null, items,
  };
}

function setupDb() {
  const db = new DatabaseSync(':memory:');
  const writes: string[] = [];
  const sql: LibrarySql = {
    exec(query: string, ...bindings: SqlValue[]) {
      const st = db.prepare(query);
      if (/^\s*SELECT/i.test(query)) {
        const rows = st.all(...bindings) as Record<string, unknown>[];
        return { toArray: () => rows };
      }
      if (/^\s*(INSERT|UPDATE|DELETE)/i.test(query) && !query.includes('library_meta') && !/^\s*\S+\s+(OR IGNORE\s+)?(INTO|FROM)\s+library_enrich_queue/i.test(query)) {
        writes.push(query.split(' ')[0]!);
      }
      st.run(...bindings);
      return { toArray: () => [] };
    },
  };
  const transact = <T>(fn: () => T): T => {
    db.exec('BEGIN');
    try {
      const r = fn();
      db.exec('COMMIT');
      return r;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };
  const lib = new SqliteLibrary(sql, transact);
  const seqOf = (key: string) => (db.prepare('SELECT seq FROM library_works WHERE wkey = ?').get(key) as { seq: number }).seq;
  return { db, lib, writes, seqOf, sql, transact };
}

describe('SqliteLibrary: 映画の上映時間・監督（movie_info）', () => {
  const INFO = { runtimeMinutes: 106, directors: ['新海誠'] };
  const roundtrip = (lib: SqliteLibrary, key: string, now: number) => {
    const raw = JSON.parse(JSON.stringify(lib.readPage(null, now)));
    const p = parseLibraryPage(raw, null, now);
    return { raw: raw.items.find((e: { work: { key: string } }) => e.work.key === key), work: p!.items.find((e) => e.work.key === key)!.work };
  };

  it('applyServicesByKey/applyEnrichで保存し、workの兄弟として返す（workの形は変えない）。得られなければ保存値を保つ', () => {
    const { lib, seqOf } = setupDb();
    lib.syncCatalog(catalog([work(1), work(2)]), T0 + 1000);
    lib.applyServicesByKey('movie:1', { soleJpService: null, jpServices: null, movieInfo: INFO }, T0 + 1000);
    const a = roundtrip(lib, 'movie:1', T0 + 1000);
    expect(a.raw.movieInfo).toEqual(INFO);
    expect(a.raw.work.movieInfo).toBeUndefined();
    expect(a.work.movieInfo).toEqual(INFO);
    // 欠落は保存値を保つ
    lib.applyServicesByKey('movie:1', { soleJpService: 'netflix', movieInfo: null }, T0 + 2000);
    expect(roundtrip(lib, 'movie:1', T0 + 2000).work.movieInfo).toEqual(INFO);
    lib.applyEnrich(seqOf('movie:2'), { youtubeTrailerId: TRAILER, movieInfo: { runtimeMinutes: 45 } }, T0 + 2000);
    expect(roundtrip(lib, 'movie:2', T0 + 2000).work.movieInfo).toEqual({ runtimeMinutes: 45 });
    // 不正値は保存しない
    lib.applyServicesByKey('movie:1', { movieInfo: { runtimeMinutes: -1, directors: [''] } as never }, T0 + 2000);
    expect(roundtrip(lib, 'movie:1', T0 + 2000).work.movieInfo).toEqual(INFO);
  });

  it('TVの行には保存しない', () => {
    const { lib, db } = setupDb();
    lib.syncCatalog(catalog([work(5, { key: 'tv:5', mediaType: 'tv' })]), T0 + 1000);
    lib.applyServicesByKey('tv:5', { soleJpService: 'netflix', movieInfo: INFO }, T0 + 1000);
    expect((db.prepare("SELECT movie_info FROM library_works WHERE wkey = 'tv:5'").get() as { movie_info: unknown }).movie_info).toBeNull();
    expect(JSON.stringify(lib.readPage(null, T0 + 1000))).not.toContain('runtimeMinutes');
  });

  it('期限前更新で置換し、得られなければ消す', () => {
    const { lib, seqOf } = setupDb();
    lib.syncCatalog(catalog([work(1)]), T0 + 1000);
    lib.applyServicesByKey('movie:1', { movieInfo: INFO }, T0 + 1000);
    const seq = seqOf('movie:1');
    expect(lib.applyRefresh(seq, work(1), { youtubeTrailerId: null, soleJpService: null, movieInfo: { directors: ['B'] } }, T0 + DAY, T0 + DAY)).toBe(true);
    expect(roundtrip(lib, 'movie:1', T0 + DAY).work.movieInfo).toEqual({ directors: ['B'] });
    expect(lib.applyRefresh(seq, work(1), { youtubeTrailerId: null, soleJpService: null }, T0 + 2 * DAY, T0 + 2 * DAY)).toBe(true);
    expect(roundtrip(lib, 'movie:1', T0 + 2 * DAY).work.movieInfo).toBeUndefined();
  });

  it('列の追加はschema版と独立に1度だけ（既存行の再キュー・埋め直しをしない）', () => {
    const { lib, db, sql, transact } = setupDb();
    lib.syncCatalog(catalog([work(1), work(2)]), T0 + 1000);
    // 列追加前の表を再現（schema版は現行のまま）
    db.exec('ALTER TABLE library_works DROP COLUMN movie_info');
    db.exec("DELETE FROM library_meta WHERE k = 'movie_info_col'");
    const queueBefore = db.prepare('SELECT COUNT(*) AS n FROM library_enrich_queue').get() as { n: number };
    const rowsBefore = db.prepare('SELECT seq, rkey, checked_ms, vstat FROM library_works ORDER BY seq').all();
    const lib2 = new SqliteLibrary(sql, transact);
    expect(lib2.readPage(null, T0 + 1000).items).toHaveLength(2);
    const cols = (db.prepare('PRAGMA table_info(library_works)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain('movie_info');
    expect(db.prepare('SELECT COUNT(*) AS n FROM library_enrich_queue').get()).toEqual(queueBefore);
    expect(db.prepare('SELECT seq, rkey, checked_ms, vstat FROM library_works ORDER BY seq').all()).toEqual(rowsBefore);
    expect(db.prepare("SELECT COUNT(*) AS n FROM library_works WHERE movie_info IS NOT NULL").get()).toEqual({ n: 0 });
    // 2回目以降は何もしない
    expect(() => new SqliteLibrary(sql, transact).readPage(null, T0 + 1000)).not.toThrow();
  });
});

describe('SqliteLibrary', () => {
  it('正常系: 1作品1行・新しいseqから降順・実取得時刻を保持・soleJpServiceは元取得72時間以内だけ', () => {
    const { lib, db } = setupDb();
    lib.syncCatalog(catalog([work(1), work(2, { soleJpService: 'netflix', youtubeTrailerId: TRAILER }), work(3)]), T0 + 1000);
    const page = lib.readPage(null, T0 + 1000);
    expect(page.total).toBe(3);
    expect(page.nextBefore).toBeNull();
    expect(page.items.map((e) => e.work.key)).toEqual(['movie:3', 'movie:2', 'movie:1']);
    expect(page.items.every((e) => e.sourceFetchedAt === new Date(T0).toISOString())).toBe(true);
    expect(page.items[1]!.work.youtubeTrailerId).toBe(TRAILER);
    expect(page.items[1]!.work.soleJpService).toBe('netflix');
    // 72時間後は単社を省略（予告は残る）
    const old = lib.readPage(null, T0 + 3 * DAY);
    expect(old.items[1]!.work.youtubeTrailerId).toBe(TRAILER);
    expect(JSON.stringify(old.items)).not.toContain('netflix');
    // 既存テーブルを作らない・壊さない（別テーブルだけ）
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((t) => t.name);
    expect(tables).toContain('library_works');
    expect(tables).not.toContain('coordinator_state');
  });

  it('applyServicesByKey: 実SQLiteの複数→空→72時間経過をparseLibraryPageまで往復する', () => {
    const { lib } = setupDb();
    lib.syncCatalog(catalog([work(1)]), T0 + 1000);
    const roundtrip = (now: number) => {
      const p = parseLibraryPage(JSON.parse(JSON.stringify(lib.readPage(null, now))), null, now);
      expect(p).not.toBeNull();
      return p!.items.find((e) => e.work.key === 'movie:1')!.work;
    };
    // 複数社: 単社は付かず、jpServicesだけ載る。
    lib.applyServicesByKey('movie:1', { soleJpService: null, jpServices: ['netflix', 'unext'] }, T0 + 1000);
    const multi = roundtrip(T0 + 1000);
    expect(multi.jpServices).toEqual(['netflix', 'unext']);
    expect(multi.soleJpService).toBeUndefined();
    // 空（対象なし）は空配列のまま往復し、旧値を消す。
    lib.applyServicesByKey('movie:1', { soleJpService: null, jpServices: [] }, T0 + 2000);
    const empty = roundtrip(T0 + 2000);
    expect(empty.jpServices).toEqual([]);
    expect(empty.soleJpService).toBeUndefined();
    // 未確認（null）は保存値を保つ。
    lib.applyServicesByKey('movie:1', { soleJpService: null, jpServices: null }, T0 + 3000);
    expect(roundtrip(T0 + 3000).jpServices).toEqual([]);
    // 元取得から72時間ちょうど以降は省略（境界含む）。
    lib.applyServicesByKey('movie:1', { soleJpService: null, jpServices: ['hulu', 'netflix'] }, T0 + 3 * DAY - 1);
    expect(roundtrip(T0 + 3 * DAY - 1).jpServices).toEqual(['hulu', 'netflix']);
    const stale = roundtrip(T0 + 3 * DAY);
    expect(stale.jpServices).toBeUndefined();
    expect(stale.soleJpService).toBeUndefined();
  });

  it('同じ版の読み直しは書込み0・期限延長なし', () => {
    const { lib, writes } = setupDb();
    const c = catalog([work(1), work(2)]);
    lib.syncCatalog(c, T0 + 1000);
    expect(writes).toHaveLength(2);
    lib.syncCatalog(c, T0 + 10 * DAY);
    lib.syncCatalog(c, T0 + 20 * DAY);
    expect(writes).toHaveLength(2);
    expect(lib.readPage(null, T0 + 20 * DAY).items[0]!.sourceFetchedAt).toBe(new Date(T0).toISOString());
  });

  it('同じ系列の新しい版は新しい末尾分と予告付与の変更分だけ差分UPSERT（seqは安定）', () => {
    const { lib, writes, seqOf } = setupDb();
    const items = Array.from({ length: 10 }, (_, i) => work(i + 1));
    lib.syncCatalog(catalog(items), T0 + 1000);
    const s3 = seqOf('movie:3');
    writes.length = 0;
    const r1 = items.map((w) => (w.id === 3 ? { ...w, youtubeTrailerId: TRAILER } : w));
    lib.syncCatalog(catalog([...r1, work(11), work(12)], `${BASE}.r1`), T0 + 2000);
    expect(writes.sort()).toEqual(['INSERT', 'INSERT', 'UPDATE']);
    expect(seqOf('movie:3')).toBe(s3);
    expect(seqOf('movie:12')).toBeGreaterThan(seqOf('movie:10'));
    const page = lib.readPage(null, T0 + 2000);
    expect(page.total).toBe(12);
    expect(page.items.find((e) => e.work.key === 'movie:3')!.work.youtubeTrailerId).toBe(TRAILER);
    // 予告あり作品は変化なしなら書かない
    writes.length = 0;
    lib.syncCatalog(catalog([...r1, work(11), work(12)], `${BASE}.r2`), T0 + 3000);
    expect(writes).toEqual([]);
    // 古い版で巻き戻さない
    lib.syncCatalog(catalog(items, BASE), T0 + 4000);
    expect(lib.readPage(null, T0 + 4000).items.find((e) => e.work.key === 'movie:3')!.work.youtubeTrailerId).toBe(TRAILER);
  });

  it('新しい系列（実際の再取得）は取得時刻を進めるがseqは変えない。古い取得では戻さない', () => {
    const { lib, seqOf } = setupDb();
    lib.syncCatalog(catalog([work(1), work(2)]), T0 + 1000);
    const s1 = seqOf('movie:1');
    lib.syncCatalog(catalog([work(1), work(3)], BASE2, T0 + DAY), T0 + DAY + 1000);
    expect(seqOf('movie:1')).toBe(s1);
    const page = lib.readPage(null, T0 + DAY + 1000);
    expect(page.total).toBe(3);
    expect(page.items.find((e) => e.work.key === 'movie:1')!.sourceFetchedAt).toBe(new Date(T0 + DAY).toISOString());
    expect(page.items.find((e) => e.work.key === 'movie:2')!.sourceFetchedAt).toBe(new Date(T0).toISOString());
    lib.upsert([{ work: work(1, { title: '古い' }), sourceFetchedAt: new Date(T0).toISOString() }], T0 + DAY + 2000);
    expect(lib.readPage(null, T0 + DAY + 2000).items.find((e) => e.work.key === 'movie:1')!.work.title).toBe('作品1');
  });

  it('重複: 入力内・再投入とも1行、件数も重複しない。不正作品・未来/不正時刻は捨てる', () => {
    const { lib } = setupDb();
    const at = new Date(T0).toISOString();
    const r = lib.upsert(
      [
        { work: work(1), sourceFetchedAt: at },
        { work: work(1), sourceFetchedAt: at },
        { work: { ...work(2), key: 'movie:999' } as Work, sourceFetchedAt: at },
        { work: work(3), sourceFetchedAt: 'yesterday' },
        { work: work(4), sourceFetchedAt: new Date(T0 + DAY).toISOString() },
      ],
      T0 + 1000,
    );
    expect(r.inserted).toBe(1);
    expect(lib.upsert([{ work: work(1), sourceFetchedAt: at }], T0 + 2000)).toEqual({ inserted: 0, updated: 0, skipped: 1 });
    expect(lib.readPage(null, T0 + 2000).total).toBe(1);
  });

  it('期限: 元取得から150日で読取り対象外、掃除で削除し件数も減る。150日超の投入は拒否', () => {
    const { lib, db } = setupDb();
    lib.syncCatalog(catalog([work(1), work(2)]), T0 + 1000);
    lib.syncCatalog(catalog([work(3)], BASE2, T0 + 10 * DAY), T0 + 10 * DAY);
    const t = T0 + LIBRARY_RETENTION_MS;
    const page = lib.readPage(null, t);
    expect(page.total).toBe(1);
    expect(page.items.map((e) => e.work.key)).toEqual(['movie:3']);
    expect(lib.purge(t)).toBe(2);
    expect((db.prepare('SELECT COUNT(*) AS n FROM library_works').get() as { n: number }).n).toBe(1);
    expect(lib.readPage(null, t).total).toBe(1);
    expect(lib.upsert([{ work: work(9), sourceFetchedAt: new Date(T0).toISOString() }], t).inserted).toBe(0);
  });

  it('1000件超も保持し、100件ずつnextBeforeで重複なく辿れる', () => {
    const { lib } = setupDb();
    const at = new Date(T0).toISOString();
    lib.upsert(Array.from({ length: 1234 }, (_, i) => ({ work: work(i + 1), sourceFetchedAt: at })), T0 + 1000);
    const seen = new Set<string>();
    let before: number | null = null;
    let pages = 0;
    for (;;) {
      const p = lib.readPage(before, T0 + 1000);
      expect(p.total).toBe(1234);
      expect(p.items.length).toBeLessThanOrEqual(LIBRARY_PAGE_LIMIT);
      for (const e of p.items) seen.add(e.work.key);
      pages++;
      if (p.nextBefore === null) break;
      before = p.nextBefore;
    }
    expect(pages).toBe(13);
    expect(seen.size).toBe(1234);
    expect(lib.readPage(null, T0 + 1000).items[0]!.work.key).toBe('movie:1234');
  });

  it('1ページは1MiB以内（大きい作品で途中で切り、続きはnextBefore）', () => {
    const { lib } = setupDb();
    const at = new Date(T0).toISOString();
    const big = 'あ'.repeat(4000);
    lib.upsert(Array.from({ length: 150 }, (_, i) => ({ work: work(i + 1, { overview: big, title: 'い'.repeat(300) }), sourceFetchedAt: at })), T0 + 1000);
    const p = lib.readPage(null, T0 + 1000);
    expect(new TextEncoder().encode(JSON.stringify(p)).byteLength).toBeLessThanOrEqual(LIBRARY_MAX_PAGE_BYTES);
    expect(p.items.length).toBeLessThan(LIBRARY_PAGE_LIMIT);
    expect(p.nextBefore).not.toBeNull();
    const next = lib.readPage(p.nextBefore, T0 + 1000);
    expect(next.items[0]!.work.id).toBe(p.items[p.items.length - 1]!.work.id - 1);
  });

  it('壊れた行は出力せず飛ばす', () => {
    const { lib, db } = setupDb();
    lib.syncCatalog(catalog([work(1), work(2)]), T0 + 1000);
    db.prepare("UPDATE library_works SET work = '<script>' WHERE wkey = 'movie:2'").run();
    const p = lib.readPage(null, T0 + 1000);
    expect(p.items.map((e) => e.work.key)).toEqual(['movie:1']);
  });
});

describe('parseLibraryQuery', () => {
  it('初回はクエリなし、beforeは正の整数だけ（厳密）', () => {
    expect(parseLibraryQuery('')).toBeNull();
    expect(parseLibraryQuery('?before=1')).toBe(1);
    expect(parseLibraryQuery('?before=9007199254740991')).toBe(9007199254740991);
    for (const s of ['?', '?before=', '?before=0', '?before=01', '?before=-1', '?before=1.5', '?before=1e3', '?before=1&x=1', '?x=1', '?before=1&before=2', '?before=99999999999999999', '?before=%31']) {
      expect(parseLibraryQuery(s), s).toBeUndefined();
    }
  });
});

describe('ランダム巡回（rkey）', () => {
  const at = new Date(T0).toISOString();
  const NOWR = T0 + 1000;
  const fill = (lib: SqliteLibrary, n: number, from = 1) =>
    lib.upsert(Array.from({ length: n }, (_, i) => ({ work: work(from + i), sourceFetchedAt: at })), NOWR);
  const tour = (lib: SqliteLibrary, start: number) => {
    const keys: string[] = [];
    const sizes: number[] = [];
    let before: number | null = null;
    let pages = 0;
    for (;;) {
      const p = lib.readPage(before, NOWR, start);
      expect(p.items.length).toBeLessThanOrEqual(before === null ? LIBRARY_PAGE_LIMIT : LIBRARY_CONT_PAGE_LIMIT);
      sizes.push(p.items.length);
      if (before === null) expect('context' in p).toBe(true);
      keys.push(...p.items.map((e) => e.work.key));
      pages++;
      if (p.nextBefore === null) break;
      if (before !== null) expect(p.nextBefore).toBeLessThan(before);
      expect(p.nextBefore).toBeLessThan(LIBRARY_RKEY_SPAN + start);
      before = p.nextBefore;
    }
    return { keys, pages, sizes };
  };

  it('開始点より下を降順に読み、最後に1回だけ上端から開始点まで折り返す', () => {
    const { db } = setupDb();
    const ks = [10, 20, 30, 40, 50];
    let i = 0;
    const lib = new SqliteLibrary(
      { exec: (q: string, ...b: SqlValue[]) => {
        const st = db.prepare(q);
        if (/^\s*SELECT/i.test(q)) {
          const rows = st.all(...b) as Record<string, unknown>[];
          return { toArray: () => rows };
        }
        st.run(...b);
        return { toArray: () => [] };
      } },
      undefined,
      () => ks[i++] ?? 0,
    );
    fill(lib, 5); // movie:1..5 → rkey 10..50
    expect(lib.readPage(null, NOWR, 25).items.map((e) => e.work.id)).toEqual([2, 1, 5, 4, 3]);
    expect(lib.readPage(null, NOWR, 1).items.map((e) => e.work.id)).toEqual([5, 4, 3, 2, 1]);
    // 1件ずつ相当: 折り返し後の続き（論理座標 = rkey）からも重複なく進む。
    expect(lib.readPage(40, NOWR, 25).items.map((e) => e.work.id)).toEqual([3]);
    expect(lib.readPage(LIBRARY_RKEY_SPAN + 20, NOWR, 25).items.map((e) => e.work.id)).toEqual([1, 5, 4, 3]);
  });

  it('1000件超でも32種類のどの開始点からも100/500/500/端数で重複なく最後まで読み、全件に当たる', () => {
    const { lib } = setupDb();
    fill(lib, 1234);
    for (let k = 0; k < 32; k++) {
      const { keys, pages, sizes } = tour(lib, libraryBucketStart(k));
      expect(new Set(keys).size).toBe(keys.length);
      expect(keys.length).toBe(1234);
      expect(pages).toBe(4);
      expect(sizes).toEqual([100, 500, 500, 134]);
    }
  });

  it('続きのページは各区間1回のLIMIT付き範囲検索（折返し含め最大2回）で、読取り行数は501行以内', () => {
    const { db } = setupDb();
    const selects: { q: string; limit: SqlValue }[] = [];
    const lib = new SqliteLibrary({
      exec: (q: string, ...b: SqlValue[]) => {
        const st = db.prepare(q);
        if (/^\s*SELECT/i.test(q)) {
          if (q.includes('ORDER BY rkey')) selects.push({ q, limit: b[b.length - 1]! });
          const rows = st.all(...b) as Record<string, unknown>[];
          return { toArray: () => rows };
        }
        st.run(...b);
        return { toArray: () => [] };
      },
    });
    fill(lib, 1234);
    const start = libraryBucketStart(16);
    const first = lib.readPage(null, NOWR, start);
    selects.length = 0;
    const p = lib.readPage(first.nextBefore, NOWR, start);
    expect(p.items).toHaveLength(500);
    expect(selects.length).toBeLessThanOrEqual(2);
    expect(selects.reduce((n, s) => n + Number(s.limit), 0)).toBeLessThanOrEqual(LIBRARY_CONT_PAGE_LIMIT + 1 + LIBRARY_CONT_PAGE_LIMIT + 1);
    expect(Number(selects[0]!.limit)).toBe(LIBRARY_CONT_PAGE_LIMIT + 1);
  });

  it('続きが1MiBを超える分は含めず、次は未出の続きから（重複・欠落なし）', () => {
    const { lib } = setupDb();
    const big = 'あ'.repeat(800); // 1件 約2.4KB → 500件で1MiB超
    lib.upsert(Array.from({ length: 1200 }, (_, i) => ({ work: work(i + 1, { overview: big }), sourceFetchedAt: at })), NOWR);
    const { keys, sizes } = tour(lib, libraryBucketStart(5));
    expect(sizes[1]!).toBeLessThan(500);
    expect(new Set(keys).size).toBe(1200);
    expect(keys).toHaveLength(1200);
    for (let k = 0; k < 2; k++) expect(JSON.stringify(lib.readPage(null, NOWR, libraryBucketStart(k))).length).toBeLessThan(LIBRARY_MAX_PAGE_BYTES);
  });

  it('初回ページは新着順の先頭100件に偏らない', () => {
    const { lib } = setupDb();
    fill(lib, 1000);
    const newest = new Set(Array.from({ length: 100 }, (_, i) => `movie:${1000 - i}`));
    const firstPages = [1, 2 ** 50, 2 ** 51, 3 * 2 ** 50].map((s) => lib.readPage(null, NOWR, s).items.map((e) => e.work.key));
    for (const p of firstPages) {
      expect(p).toHaveLength(100);
      expect(p.filter((k) => newest.has(k)).length).toBeLessThan(50);
    }
    expect(new Set(firstPages.flat()).size).toBeGreaterThan(300);
  });

  it('rkeyは挿入時に1度だけ振り、更新では変えない', () => {
    const { lib, db } = setupDb();
    fill(lib, 3);
    const before = db.prepare('SELECT wkey, rkey FROM library_works ORDER BY seq').all();
    lib.upsert([{ work: work(2, { title: '改題' }), sourceFetchedAt: new Date(T0 + 500).toISOString() }], NOWR);
    expect(db.prepare('SELECT wkey, rkey FROM library_works ORDER BY seq').all()).toEqual(before);
    for (const r of before as { rkey: number }[]) expect(r.rkey >= 1 && r.rkey < LIBRARY_RKEY_SPAN).toBe(true);
  });

  it('rkey列の無い旧テーブル（第2段階）を移行し、既存行にも一意のrkeyを振る', () => {
    const { db, lib } = (() => {
      const r = setupDb();
      r.db.exec(
        'CREATE TABLE library_works (seq INTEGER PRIMARY KEY AUTOINCREMENT, wkey TEXT NOT NULL UNIQUE, fetched_ms INTEGER NOT NULL, ' +
          'fetched_at TEXT NOT NULL, work TEXT NOT NULL, trailer TEXT, sole TEXT, sole_ms INTEGER, checked_ms INTEGER)',
      );
      r.db.exec('CREATE TABLE library_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
      r.db.exec("INSERT INTO library_meta (k, v) VALUES ('schema', '2')");
      const ins = r.db.prepare('INSERT INTO library_works (wkey, fetched_ms, fetched_at, work, trailer, checked_ms) VALUES (?, ?, ?, ?, ?, ?)');
      for (let i = 1; i <= 150; i++) ins.run(`movie:${i}`, T0, at, JSON.stringify(work(i)), i <= 100 ? TRAILER : null, T0);
      return r;
    })();
    const { keys } = tour(lib, 2 ** 51);
    expect(new Set(keys).size).toBe(150);
    expect((db.prepare('SELECT COUNT(DISTINCT rkey) AS n FROM library_works WHERE rkey IS NOT NULL').get() as { n: number }).n).toBe(150);
    // 第2段階で確認済みの行は再キューしない。ただし予告なしの行だけは1度だけ再確認する。
    expect((db.prepare('SELECT COUNT(*) AS n FROM library_enrich_queue WHERE recheck = 1').get() as { n: number }).n).toBe(50);
    expect((db.prepare('SELECT COUNT(*) AS n FROM library_enrich_queue').get() as { n: number }).n).toBe(50);
    expect(lib.readPage(null, NOWR).total).toBe(150); // 連番順（?before=）も維持
  });

  it('クエリ検証: start（32種類の開始点のみ）単独・start&before（before<=2^52+start）。順序違い・範囲外は不正', () => {
    const S5 = libraryBucketStart(5);
    expect(parseLibraryRequest('')).toEqual({ start: null, before: null });
    expect(parseLibraryRequest('?before=7')).toEqual({ start: null, before: 7 });
    expect(parseLibraryRequest('?start=1')).toEqual({ start: 1, before: null });
    expect(parseLibraryRequest(`?start=${libraryBucketStart(31)}`)).toEqual({ start: libraryBucketStart(31), before: null });
    expect(parseLibraryRequest(`?start=${S5}&before=${LIBRARY_RKEY_SPAN + S5}`)).toEqual({ start: S5, before: LIBRARY_RKEY_SPAN + S5 });
    for (const s of [
      '?start=0', '?start=5', `?start=${S5 + 1}`, `?start=${libraryBucketStart(32)}`, `?start=${LIBRARY_RKEY_SPAN}`, '?before=1&start=1',
      `?start=1&before=${LIBRARY_RKEY_SPAN + 2}`, '?start=1&before=0', '?start=', '?start=1&x=1', '?start=01',
    ]) {
      expect(parseLibraryRequest(s), s).toBeUndefined();
    }
  });

  it('通し: ブラウザーのLibraryFeedが2回目の利用者（判断済みあり）でも全DBを重複なく最後まで読む', async () => {
    const { lib } = setupDb();
    lib.syncCatalog(catalog([work(1)]), NOWR);
    fill(lib, 1233, 2);
    const calls: string[] = [];
    const fetch: FetchPort = async (url) => {
      calls.push(url);
      const q = parseLibraryRequest(new URL(url, 'https://x.test').search);
      if (q === undefined) return new Response('{}', { status: 400 });
      return new Response(JSON.stringify(lib.readPage(q.before, NOWR, q.start)), { status: 200 });
    };
    const decided = new Set<WorkKey>(Array.from({ length: 400 }, (_, i) => `movie:${i * 3 + 1}` as WorkKey));
    const r = await LibraryFeed.start({ fetch, now: () => NOWR }, decided);
    if (r.kind !== 'ok') throw new Error(r.reason);
    const feed = r.feed;
    expect(feed.total).toBe(1234);
    while (feed.hasMore) expect(['added', 'none']).toContain(await feed.loadMore(decided, true));
    expect(feed.keys.length).toBe(1234 - 400);
    expect(new Set(feed.keys).size).toBe(feed.keys.length);
    expect(feed.keys.some((k) => decided.has(k))).toBe(false);
    expect(calls).toHaveLength(4); // 100/500/500/134
    expect(calls.every((u) => /^\/api\/library\?start=[1-9][0-9]*(&before=[1-9][0-9]*)?$/.test(u))).toBe(true);
    expect(new Set(calls.map((u) => /start=([0-9]+)/.exec(u)![1])).size).toBe(1);
  });
});

describe('CloudRefillと長期DB', () => {
  const ST = Date.parse('2026-12-17T04:40:00Z');
  const SEED: RefillSeed = {
    version: BASE, animationGenreId: 16, expiresAtMs: T0 + 3 * DAY,
    cursors: { movie: { nextPage: 4, done: false }, tv: { nextPage: 4, done: false }, animeMovie: { nextPage: 3, done: false }, animeTv: { nextPage: 3, done: false } },
  };
  function setup(library: LibraryPort | undefined, enabled = true, respond?: (id: number) => unknown) {
    const store = createMemoryStore();
    store.transaction((tx) => tx.put(KEYS.refillSeed, SEED));
    let clock = ST + 1000;
    const calls: TmdbRequest[] = [];
    const adapter: TmdbAdapter = {
      execute: (async (req: TmdbRequest) => {
        calls.push(req);
        clock += 300;
        if (req.kind !== 'providersAndTrailer') throw new Error('unexpected');
        const custom = respond?.(req.id);
        if (custom !== undefined) return custom;
        return { ok: true, value: { mediaType: req.mediaType, id: req.id, youtubeTrailerId: TRAILER, watchProviders: null } };
      }) as TmdbAdapter['execute'],
    };
    let kvBody = JSON.stringify(catalog(Array.from({ length: 6 }, (_, i) => work(i + 1))));
    const meta = { schemaVersion: 1, version: BASE, jobDateJst: '2026-12-17', region: 'JP', sourceFetchedAt: catalog([]).sourceFetchedAt, freshUntil: catalog([]).freshUntil, expiresAt: catalog([]).expiresAt, byteLength: 10 };
    let metaNow: unknown = meta;
    const r = new CloudRefill({
      store,
      now: () => clock,
      gate: { enabled, verifyDate: null },
      createAdapter: () => adapter,
      readBase: async () => kvBody,
      kvGetMetadata: async () => metaNow,
      kvPut: async (_k, v, o) => {
        kvBody = v;
        metaNow = o.metadata;
      },
      sleep: async (ms) => {
        clock += ms;
      },
      ...(library !== undefined ? { library } : {}),
    });
    return { r, calls, store };
  }

  it('毎5分のenrichで現在のカタログと予告付与後の版を取り込む（上流は従来どおり）', async () => {
    const { lib } = setupDb();
    const { r, calls } = setup(lib);
    const out = await r.enrich(ST);
    expect(out.kind).toBe('enriched');
    expect(calls).toHaveLength(4);
    const page = lib.readPage(null, ST + DAY);
    expect(page.total).toBe(6);
    expect(page.items.filter((e) => e.work.youtubeTrailerId === TRAILER)).toHaveLength(4);
  });

  it('長期DBが毎回障害でもenrichの結果は変わらない', async () => {
    const broken: LibraryPort = {
      syncCatalog: vi.fn(() => {
        throw new Error('db down');
      }),
      upsert: vi.fn(() => {
        throw new Error('db down');
      }),
      purge: vi.fn(() => {
        throw new Error('db down');
      }),
      nextEnrich: vi.fn(() => {
        throw new Error('db down');
      }),
      applyEnrich: vi.fn(() => {
        throw new Error('db down');
      }),
      markChecked: vi.fn(() => {
        throw new Error('db down');
      }),
    };
    const a = setup(broken);
    const b = setup(undefined);
    const oa = await a.r.enrich(ST);
    const ob = await b.r.enrich(ST);
    expect(oa).toEqual(ob);
    expect(broken.syncCatalog).toHaveBeenCalled();
    expect(a.store.dump()).toEqual(b.store.dump());
  });

  it('上流を使えない枠（予算・429待機）でも取り込みだけは進む（上流0）', async () => {
    const { lib } = setupDb();
    const { r, calls, store } = setup(lib);
    store.transaction((tx) => tx.put(KEYS.notBefore, ST + DAY));
    expect(await r.enrich(ST)).toEqual({ kind: 'skip', reason: 'rate_limited' });
    expect(calls).toHaveLength(0);
    expect(lib.readPage(null, ST).total).toBe(6);
  });

  const SLOT = 5 * 60 * 1000;
  const ids = (calls: TmdbRequest[]) => calls.map((c) => (c.kind === 'providersAndTrailer' ? c.id : -1));

  // ---- T111: 書込行予算で決まる1枠の件数（0〜40） ----
  it('件数0（行予算なし）: 上流0・長期DB書込みなし・集計もしない。枠は消費する', async () => {
    const { lib, db } = setupDb();
    const { r, calls, store } = setup(lib);
    lib.upsert([101].map((id) => ({ work: work(id), sourceFetchedAt: new Date(ST).toISOString() })), ST);
    const q0 = db.prepare('SELECT COUNT(*) AS n FROM library_enrich_queue').get();
    expect(await r.enrich(ST, { limit: 0 })).toEqual({ kind: 'skip', reason: 'row_budget' });
    expect(calls).toHaveLength(0);
    expect(db.prepare('SELECT COUNT(*) AS n FROM library_enrich_queue').get()).toEqual(q0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM library_meta WHERE k = 'stats'").get()).toEqual({ n: 0 });
    expect(store.dump()['enrich:progress']).toBeUndefined();
    // 同じ枠の再実行は重複（予算が付いても照会しない）
    expect(await r.enrich(ST, { limit: 40 })).toEqual({ kind: 'skip', reason: 'duplicate' });
    expect(calls).toHaveLength(0);
  });

  it('件数40: 短期6件＋長期DB34件（古い順の枠と新着の両方）、重複なし。上限超の指定は40に丸める', async () => {
    const { lib } = setupDb();
    const { r, calls, store } = setup(lib);
    lib.upsert(Array.from({ length: 100 }, (_, i) => ({ work: work(1001 + i), sourceFetchedAt: new Date(ST).toISOString() })), ST);
    await r.enrich(ST, { limit: 1000 });
    const a = ids(calls);
    expect(a).toHaveLength(ENRICH_MAX_PER_RUN);
    expect(new Set(a).size).toBe(a.length);
    expect(a.slice(0, 6)).toEqual([1, 2, 3, 4, 5, 6]);
    const db1 = a.slice(6);
    expect(db1).toContain(1001); // 最古
    expect(db1).toContain(1100); // 最新
    expect(store.dump()['enrich:day:2026-12-17']).toBe(ENRICH_MAX_PER_RUN);
    await r.enrich(ST + SLOT, { limit: 40 });
    const b = ids(calls).slice(40);
    expect(b).toHaveLength(40);
    expect(b.filter((id) => a.includes(id))).toEqual([]); // 照会済みは繰り返さない
    await r.enrich(ST + 2 * SLOT, { limit: 40 });
    expect(new Set(ids(calls)).size).toBe(106); // 3枠で全件（重複なし）
  });

  it('Cron開始からENRICH_DEADLINE_MSを超えたら残りは中止し、次枠で続ける（予約前なので日次に数えない）', async () => {
    const { lib } = setupDb();
    const { r, calls, store } = setup(lib);
    const out = await r.enrich(ST, { limit: 4, startedAtMs: ST + 1000 - ENRICH_DEADLINE_MS });
    expect(out).toMatchObject({ kind: 'enriched', stopped: 'deadline' });
    expect(ids(calls)).toEqual([1]);
    expect(store.dump()['enrich:day:2026-12-17']).toBe(1);
    await r.enrich(ST + SLOT, { limit: 4 });
    expect(ids(calls).slice(1)).toEqual([2, 3, 4, 5]);
  });

  it('短期分を優先しつつ長期DBにも毎回最低1枠（古い順を優先）。同じ取得で重複照会しない・時刻は延長しない', async () => {
    const { lib, db } = setupDb();
    const { r, calls } = setup(lib);
    // 短期版の外（満杯後にDBだけへ追加された作品）
    lib.upsert([101, 102, 103].map((id) => ({ work: work(id), sourceFetchedAt: new Date(ST).toISOString() })), ST);
    await r.enrich(ST);
    expect(ids(calls)).toEqual([1, 2, 3, 101]);
    await r.enrich(ST + SLOT);
    expect(ids(calls).slice(4)).toEqual([4, 5, 6, 102]);
    await r.enrich(ST + 2 * SLOT);
    expect(ids(calls).slice(8)).toEqual([103]);
    // 未確認なし: 上流0（キューは空）
    expect(await r.enrich(ST + 3 * SLOT)).toEqual({ kind: 'skip', reason: 'all_checked' });
    expect(calls).toHaveLength(9);
    const page = lib.readPage(null, ST + 4 * SLOT);
    for (const id of [101, 102, 103]) {
      const e = page.items.find((x) => x.work.key === `movie:${id}`)!;
      expect(e.work.youtubeTrailerId).toBe(TRAILER);
      expect(e.sourceFetchedAt).toBe(new Date(ST).toISOString()); // 予告だけの更新で延長しない
    }
    // キューは主キー順に読むだけ（作品表の全走査なし）
    const plan = (db.prepare(
      'EXPLAIN QUERY PLAN SELECT q.seq AS seq, w.wkey AS wkey, w.work AS work, w.fetched_ms AS fetched_ms FROM library_enrich_queue q JOIN library_works w ON w.seq = q.seq ORDER BY q.seq DESC LIMIT 50',
    ).all() as { detail: string }[]).map((p) => p.detail).join('\n');
    expect(plan).not.toMatch(/SCAN w\b|SCAN library_works/);
  });

  it('DB作品の照会: 失敗(429以外)は2回で確認済み、429は数えず停止・共有notBeforeへ', async () => {
    const { lib } = setupDb();
    let mode: 'fail' | '429' = '429';
    const { r, calls, store } = setup(lib, true, (id) =>
      id < 100 ? undefined : mode === '429' ? { ok: false, error: { kind: 'rate_limited', retryAt: ST + DAY } } : { ok: false, error: { kind: 'http', status: 500 } },
    );
    lib.upsert([work(101)].map((w) => ({ work: w, sourceFetchedAt: new Date(ST).toISOString() })), ST);
    const out = await r.enrich(ST); // 短期3件+長期の最低枠1件（101で429）
    expect(out).toMatchObject({ kind: 'enriched', stopped: 'rate_limited' });
    expect(ids(calls)).toEqual([1, 2, 3, 101]);
    expect(store.dump()[KEYS.notBefore]).toBe(ST + DAY);
    store.transaction((tx) => tx.delete(KEYS.notBefore));
    mode = 'fail';
    await r.enrich(ST + 2 * SLOT);
    await r.enrich(ST + 3 * SLOT);
    expect(ids(calls).filter((i) => i === 101)).toHaveLength(3); // 429の1回 + 失敗2回
    expect(await r.enrich(ST + 4 * SLOT)).toEqual({ kind: 'skip', reason: 'all_checked' });
  });

  it('単社は元取得72時間以内の確認済みだけ。再発見・短期同期で予告/単社が消えず、新しい取得の値を使う', () => {
    const { lib, seqOf } = setupDb();
    lib.upsert([{ work: work(201), sourceFetchedAt: new Date(T0).toISOString() }], T0);
    lib.applyEnrich(seqOf('movie:201'), { youtubeTrailerId: TRAILER, soleJpService: 'netflix' }, T0 + 1000);
    const get = (now: number) => lib.readPage(null, now).items.find((e) => e.work.key === 'movie:201')!;
    expect(get(T0 + 2000).work).toMatchObject({ youtubeTrailerId: TRAILER, soleJpService: 'netflix' });
    expect(get(T0 + 2000).sourceFetchedAt).toBe(new Date(T0).toISOString());
    expect(get(T0 + 3 * DAY).work.soleJpService).toBeUndefined(); // 古い作品は省略
    // 予告なしの再発見（新しい取得）: 題名は新しい値、予告は保持
    lib.upsert([{ work: work(201, { title: '新題名' }), sourceFetchedAt: new Date(T0 + 3600e3).toISOString() }], T0 + 3600e3);
    const e = get(T0 + 3600e3 + 1000);
    expect(e.work).toMatchObject({ title: '新題名', youtubeTrailerId: TRAILER, soleJpService: 'netflix' });
    // 確認から72時間以内の再発見は再照会キューへ入れない
    expect(lib.nextEnrich(4, T0 + 3600e3, new Set(), new Set())).toHaveLength(0);
  });

  it('短期版へ後から付いた単社も同じ系列の新しい版で取り込む', () => {
    const { lib } = setupDb();
    const items = [work(1), work(2)];
    lib.syncCatalog(catalog(items, `${BASE}.r1`), T0 + 1000);
    lib.syncCatalog(catalog([work(1), work(2, { soleJpService: 'netflix' })], `${BASE}.r2`), T0 + 2000);
    expect(lib.readPage(null, T0 + 3000).items.find((e) => e.work.key === 'movie:2')!.work.soleJpService).toBe('netflix');
  });

  it('context: 初回だけ最新の有効な短期版（items:[]・validateCatalog可）、期限切れはnull', () => {
    const { lib } = setupDb();
    lib.syncCatalog(catalog([work(1)], BASE), T0 + 1000);
    const page = lib.readPage(null, T0 + 2000);
    expect(page.context).not.toBeNull();
    expect(page.context!.items).toEqual([]);
    expect(page.context!.version).toBe(BASE);
    const v = validateCatalog(JSON.parse(JSON.stringify(page.context)));
    expect(v.ok).toBe(true);
    expect('context' in lib.readPage(Number.MAX_SAFE_INTEGER, T0 + 2000)).toBe(false);
    expect(lib.readPage(null, T0 + 3 * DAY).context).toBeNull();
    // 新しい系列で置き換わる
    lib.syncCatalog(catalog([work(1)], BASE2, T0 + DAY), T0 + DAY + 1000);
    expect(lib.readPage(null, T0 + DAY + 2000).context!.version).toBe(BASE2);
  });

  // ---- T107: 120日以上150日未満の期限前自動再取得 ----
  const MIN = 60e3;
  const at = (ms: number) => new Date(ms).toISOString();
  const details = (id: number, title: string) => ({
    mediaType: 'movie', id, title, originalTitle: null, overview: `${title}のあらすじ`, posterPath: '/new.jpg', date: '2021-05-06',
    genreIds: [16], originCountries: ['JP'], adult: false, voteAverage: 8, voteCount: 500,
  });
  const wpOf = (id: number, ids: number[]) => ({
    mediaType: 'movie', id, jpFlatrateProviderIds: ids, jpFlatrateProviders: ids.map((p) => ({ id: p, name: 'Netflix' })),
  });
  const ok = (id: number, o: Record<string, unknown> = {}) => ({
    ok: true, value: { mediaType: 'movie', id, youtubeTrailerId: null, watchProviders: wpOf(id, []), details: details(id, `新${id}`), ...o },
  });
  const day = (store: ReturnType<typeof createMemoryStore>, prefix: string) => store.dump()[`${prefix}2026-12-17`] as number | undefined;

  it('期限前更新: 120日以上150日未満を古い順に1回最大2件、余り2件は短期へ。本体・予告・単社を置換し時刻を進める（seq/rkey維持・配信終了でも保持）', async () => {
    const { lib, db } = setupDb();
    const { r, calls, store } = setup(lib, true, (id) =>
      id === 301 ? ok(id, { youtubeTrailerId: 'newTrailer1', watchProviders: wpOf(id, [8]) }) : id >= 300 ? ok(id) : undefined,
    );
    const rows: [number, number][] = [
      [301, ST - LIBRARY_RETENTION_MS + MIN], // 150日の1分前（対象・最古）
      [302, ST - 130 * DAY],
      [303, ST - 120 * DAY], // ちょうど120日（対象）
      [304, ST - 120 * DAY + MIN], // 120日未満（対象外）
    ];
    for (const [id, ms] of rows) lib.upsert([{ work: work(id, { youtubeTrailerId: TRAILER, soleJpService: 'netflix' }), sourceFetchedAt: at(ms) }], ST);
    const rkQ = "SELECT seq, rkey FROM library_works WHERE wkey LIKE 'movie:30_' ORDER BY seq";
    const rk = db.prepare(rkQ).all();
    expect(rk).toHaveLength(4);
    await r.enrich(ST);
    // 期限前更新2件→短期1件→長期DBの最低1枠（古い順。期限前更新と重なる301/302は除く）
    expect(ids(calls)).toEqual([301, 302, 1, 303]);
    expect(day(store, 'enrich:refresh:')).toBe(2);
    expect(day(store, 'enrich:day:')).toBe(4);
    await r.enrich(ST + SLOT);
    // 304（120日未満）は期限前更新では呼ばず、未確認キュー（新規DB）の最低1枠で照会
    expect(ids(calls).slice(4)).toEqual([303, 2, 3, 304]);
    await r.enrich(ST + 2 * SLOT);
    expect(ids(calls).slice(8)).toEqual([4, 5, 6]); // 重複照会しない
    const now = ST + 3 * SLOT;
    const page = lib.readPage(null, now);
    const get = (id: number) => page.items.find((e) => e.work.key === `movie:${id}`)!;
    expect(page.total).toBe(4 + 6); // 配信終了（単社なし）でも保持
    expect(get(301).work).toMatchObject({ title: '新301', overview: '新301のあらすじ', posterPath: '/new.jpg', year: 2021, genreIds: [16], isJapaneseAnime: true, youtubeTrailerId: 'newTrailer1', soleJpService: 'netflix' });
    expect(Date.parse(get(301).sourceFetchedAt)).toBeGreaterThan(ST);
    // 予告なし・単社なしの応答では古い予告・単社を持ち越さない
    expect(get(302).work.youtubeTrailerId).toBeUndefined();
    expect(get(302).work.soleJpService).toBeUndefined();
    expect(get(302).work.title).toBe('新302');
    // 対象外の304は本体・時刻とも変わらない（予告は照会で保持）
    expect(get(304).work.title).toBe('作品304');
    expect(get(304).sourceFetchedAt).toBe(at(ST - 120 * DAY + MIN));
    expect(db.prepare(rkQ).all()).toEqual(rk);
    expect(lib.nextRefresh(2, ST)).toEqual([]);
    // 時間が進み120日に達した304は対象になる（境界）
    expect(lib.nextRefresh(2, ST + MIN).map((t) => t.work.key)).toEqual(['movie:304']);
  });

  it('期限前更新の上限: 1回2件・日500回（失敗込み）、全体1000回の内数。余りは短期・新規DBへ', async () => {
    const { lib } = setupDb();
    const { r, calls, store } = setup(lib, true, (id) => (id >= 300 ? ok(id) : undefined));
    lib.upsert([301, 302, 303].map((id) => ({ work: work(id), sourceFetchedAt: at(ST - 125 * DAY + id) })), ST);
    store.transaction((tx) => tx.put('enrich:refresh:2026-12-17', 499));
    await r.enrich(ST);
    expect(ids(calls)).toEqual([301, 1, 2, 302]); // 残り1回だけ、余り3件は短期2件＋長期DBの最低1枠（古い順）
    expect(day(store, 'enrich:refresh:')).toBe(500);
    await r.enrich(ST + SLOT);
    expect(ids(calls).slice(4)).toEqual([3, 4, 5, 303]); // 500到達: 期限前更新0、余りは短期→新規DB
    // 全体（ENRICH_DAILY_LIMIT=11520）の残り1: 期限前更新1件だけで終わる
    expect(ENRICH_DAILY_LIMIT).toBe(11520);
    const b = setup(lib, true, (id) => (id >= 300 ? ok(id) : undefined));
    b.store.transaction((tx) => tx.put('enrich:day:2026-12-17', ENRICH_DAILY_LIMIT - 1));
    await b.r.enrich(ST + 2 * SLOT);
    expect(ids(b.calls)).toEqual([302]);
    expect(b.store.dump()['enrich:day:2026-12-17']).toBe(ENRICH_DAILY_LIMIT);
    expect(await b.r.enrich(ST + 3 * SLOT)).toEqual({ kind: 'skip', reason: 'budget' });
  });

  it('期限前更新の失敗: 不正応答・失敗は延長せず2回で次へ（後続を塞がない）。429は数えず共通停止', async () => {
    const { lib, db } = setupDb();
    let mode: '429' | 'bad' | 'fail' = '429';
    const { r, calls, store } = setup(lib, true, (id) => {
      if (id === 301) {
        if (mode === '429') return { ok: false, error: { kind: 'rate_limited', retryAt: ST + DAY } };
        if (mode === 'bad') return ok(id, { details: { ...details(999, 'x') } }); // 別IDの詳細
        return { ok: false, error: { kind: 'server', status: 500 } };
      }
      return id >= 300 ? ok(id) : undefined;
    });
    // 短期版は確認済みにして、期限前更新だけを見る
    store.transaction((tx) => tx.put('enrich:progress', { base: BASE, expiresAtMs: SEED.expiresAtMs, done: [1, 2, 3, 4, 5, 6].map((i) => `movie:${i}`), failed: {} }));
    lib.upsert([{ work: work(301), sourceFetchedAt: at(ST - 140 * DAY) }, { work: work(302), sourceFetchedAt: at(ST - 139 * DAY) }], ST);
    lib.markChecked(['movie:301', 'movie:302'], ST);
    expect(await r.enrich(ST)).toMatchObject({ kind: 'enriched', stopped: 'rate_limited' });
    expect(store.dump()[KEYS.notBefore]).toBe(ST + DAY);
    expect(ids(calls)).toEqual([301]); // 429で即停止（302へ進まない）
    expect(day(store, 'enrich:refresh:')).toBe(1); // 予約は数える
    store.transaction((tx) => tx.delete(KEYS.notBefore));
    mode = 'bad';
    await r.enrich(ST + SLOT); // 301失敗1回目（不正）+ 302成功
    mode = 'fail';
    await r.enrich(ST + 2 * SLOT); // 301失敗2回目
    expect(ids(calls)).toEqual([301, 301, 302, 301]);
    expect(lib.nextRefresh(2, ST + 3 * SLOT)).toEqual([]); // 上限で飛ばす（カーソル）
    const page = lib.readPage(null, ST + 3 * SLOT);
    const e = page.items.find((x) => x.work.key === 'movie:301')!;
    expect(e.sourceFetchedAt).toBe(at(ST - 140 * DAY)); // 失敗・不正で延長しない
    expect(e.work.title).toBe('作品301');
    expect(day(store, 'enrich:refresh:')).toBe(4);
    // 失敗回数表は掃除される・150日で行ごと消える
    expect(db.prepare('SELECT COUNT(*) AS n FROM library_refresh_fail').get()).toEqual({ n: 0 });
    expect(lib.purge(ST + 11 * DAY)).toBe(1);
    // 索引の範囲だけを読む（全表走査なし）
    const plan = (db.prepare(
      'EXPLAIN QUERY PLAN SELECT w.seq FROM library_works w LEFT JOIN library_refresh_fail f ON f.seq = w.seq WHERE w.fetched_ms > ? AND w.fetched_ms <= ? AND w.fetched_ms >= ? AND (w.fetched_ms, w.seq) > (?, ?) ORDER BY w.fetched_ms, w.seq LIMIT 20',
    ).all(1, 2, 3, 4, 5) as { detail: string }[]).map((p) => p.detail).join('\n');
    expect(plan).toMatch(/library_works_fetched/);
    expect(plan).not.toMatch(/SCAN w\b|TEMP B-TREE/);
  });

  it('通常の再発見: 最後の確認から120日以上の予告は持ち越さない（確認が新しければ保持）', () => {
    const { lib, seqOf } = setupDb();
    lib.upsert([{ work: work(401, { youtubeTrailerId: TRAILER }), sourceFetchedAt: at(ST - 121 * DAY) }], ST - 121 * DAY);
    lib.upsert([{ work: work(402), sourceFetchedAt: at(ST - 121 * DAY) }], ST - 121 * DAY);
    lib.applyEnrich(seqOf('movie:402'), { youtubeTrailerId: TRAILER }, ST - DAY);
    lib.upsert([401, 402].map((id) => ({ work: work(id), sourceFetchedAt: at(ST) })), ST);
    const page = lib.readPage(null, ST + 1000);
    expect(page.items.find((e) => e.work.key === 'movie:401')!.work.youtubeTrailerId).toBeUndefined();
    expect(page.items.find((e) => e.work.key === 'movie:402')!.work.youtubeTrailerId).toBe(TRAILER);
    // 予告なしの確認でも、古い予告は消す
    lib.upsert([{ work: work(403, { youtubeTrailerId: TRAILER }), sourceFetchedAt: at(ST - 125 * DAY) }], ST - 125 * DAY);
    lib.applyEnrich(seqOf('movie:403'), { youtubeTrailerId: null }, ST);
    expect(lib.readPage(null, ST + 1000).items.find((e) => e.work.key === 'movie:403')!.work.youtubeTrailerId).toBeUndefined();
  });

  // ---- T109: 集計と動画品質 ----
  const sumOk = (s: { total: number; checked: number; pending: number; failed: number; trailers: number; withoutTrailer: number }) =>
    s.checked + s.pending + s.failed === s.total && s.trailers + s.withoutTrailer === s.checked;

  it('集計: Cron時だけ（初回すぐ・1時間未満は再集計しない）。初回ページだけにstats、GETでは集計・書込みしない', () => {
    const { lib, seqOf, db } = setupDb();
    lib.upsert([1, 2, 3, 4, 5, 6].map((id) => ({ work: work(id), sourceFetchedAt: at(ST) })), ST);
    lib.applyEnrich(seqOf('movie:1'), { youtubeTrailerId: TRAILER }, ST); // 確認済み・予告あり
    lib.applyEnrich(seqOf('movie:2'), { youtubeTrailerId: null }, ST); // 確認済み・予告なし
    lib.applyEnrich(seqOf('movie:3'), null, ST);
    lib.applyEnrich(seqOf('movie:3'), null, ST); // 失敗打ち切り
    lib.applyEnrich(seqOf('movie:4'), { youtubeTrailerId: null, soleJpService: 'netflix', trailerChecked: false }, ST); // videos無効1回: 未確認のまま
    lib.applyEnrich(seqOf('movie:5'), { youtubeTrailerId: null, trailerChecked: false }, ST);
    lib.applyEnrich(seqOf('movie:5'), { youtubeTrailerId: null, trailerChecked: false }, ST); // videos無効2回: 失敗（予告なしにしない）
    // 6は未確認キュー内
    const before = lib.readPage(null, ST);
    expect(before.stats).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS n FROM library_meta WHERE k = 'stats'").get()).toEqual({ n: 0 });
    expect(lib.refreshStats(ST)).toBe(true);
    const s = lib.readPage(null, ST + 1000).stats!;
    expect(s).toEqual({ asOf: at(ST), total: 6, checked: 2, pending: 2, failed: 2, trailers: 1, withoutTrailer: 1 });
    expect(sumOk(s)).toBe(true);
    expect(JSON.stringify(s)).not.toMatch(/movie|作品|abcdefghijk/); // 作品データを含まない
    expect('stats' in lib.readPage(Number.MAX_SAFE_INTEGER, ST)).toBe(false);
    expect(lib.readPage(null, ST + 1000).items.find((e) => e.work.key === 'movie:4')!.work.soleJpService).toBe('netflix');
    // 1時間未満は再集計しない
    lib.applyEnrich(seqOf('movie:6'), { youtubeTrailerId: TRAILER }, ST + 1000);
    // Cronの揺れ分（LIBRARY_STATS_SLACK_MS）だけ早めてよいが、それより前は再集計しない
    expect(lib.refreshStats(ST + 30 * MIN)).toBe(false);
    expect(lib.refreshStats(ST + 60 * MIN - LIBRARY_STATS_SLACK_MS - 1)).toBe(false);
    expect(lib.readPage(null, ST + 59 * MIN).stats!.pending).toBe(2);
    expect(lib.refreshStats(ST + 60 * MIN)).toBe(true);
    expect(lib.readPage(null, ST + 60 * MIN).stats).toMatchObject({ checked: 3, pending: 1, failed: 2, trailers: 2 });
  });

  it('集計: 毎5分のenrichで初回すぐ・以後1時間ごと。短期由来の失敗打ち切りは成功にしない', async () => {
    const { lib } = setupDb();
    const { r } = setup(lib, true, (id) => (id === 2 ? { ok: false, error: { kind: 'server', status: 500 } } : undefined));
    await r.enrich(ST);
    const s1 = lib.readPage(null, ST + 1000).stats!;
    expect(s1).toMatchObject({ total: 6, checked: 3, pending: 3, failed: 0 }); // 同期・照会後に集計
    await r.enrich(ST + SLOT);
    expect(lib.readPage(null, ST + SLOT).stats!.asOf).toBe(s1.asOf); // 1時間未満は再集計しない
    // 短期の6件は2回の枠で照会済み（2は失敗2回で打ち切り）
    expect(lib.refreshStats(ST + 2 * 3600e3)).toBe(true);
    const s2 = lib.readPage(null, ST + 2 * 3600e3).stats!;
    expect(s2).toMatchObject({ total: 6, failed: 1, pending: 0, checked: 5, trailers: 5, withoutTrailer: 0 });
    expect(sumOk(s2)).toBe(true);
  });

  it('短期のdone/打ち切りとDBキュー: 打ち切りは失敗として外し、成功は確認済みとして外す', () => {
    const { lib, db } = setupDb();
    lib.upsert([1, 2, 3].map((id) => ({ work: work(id), sourceFetchedAt: at(ST) })), ST);
    const short = new Set(['movie:1', 'movie:2', 'movie:3']);
    expect(lib.nextEnrich(4, ST, short, new Set(['movie:1', 'movie:2']), new Set(['movie:2']))).toEqual([]);
    lib.markChecked(['movie:3'], ST, new Set(['movie:3']));
    expect(db.prepare('SELECT COUNT(*) AS n FROM library_enrich_queue').get()).toEqual({ n: 0 });
    lib.refreshStats(ST);
    expect(lib.readPage(null, ST).stats).toMatchObject({ total: 3, checked: 1, failed: 2, pending: 0 });
  });

  it('過去の予告なしは移行時に1度だけ再確認（予告列は消さない・短期doneでも長期側で照会・繰返さない）', () => {
    const { lib, seqOf, sql, transact, db } = setupDb();
    lib.upsert([1, 2, 3].map((id) => ({ work: work(id), sourceFetchedAt: at(ST) })), ST);
    lib.applyEnrich(seqOf('movie:1'), { youtubeTrailerId: TRAILER }, ST);
    lib.applyEnrich(seqOf('movie:2'), { youtubeTrailerId: null }, ST);
    lib.applyEnrich(seqOf('movie:3'), { youtubeTrailerId: null }, ST);
    expect(lib.nextEnrich(4, ST, new Set(), new Set())).toEqual([]);
    // 旧版（v3）のDBを再現: schemaを3に戻し、v3に無かったvstatはNULL（ALTERで足された列の初期値）
    db.exec("UPDATE library_meta SET v = '3' WHERE k = 'schema'");
    db.exec('UPDATE library_works SET vstat = NULL');
    const lib2 = new SqliteLibrary(sql, transact);
    // 3は短期版にあり旧規則で確認済み（done）でも、長期側で1度照会する
    const got = lib2.nextEnrich(4, ST + 1000, new Set(['movie:3']), new Set(['movie:3']));
    expect(got.map((t) => t.work.key)).toEqual(['movie:3', 'movie:2']);
    expect(lib2.readPage(null, ST + 1000).items.find((e) => e.work.key === 'movie:1')!.work.youtubeTrailerId).toBe(TRAILER);
    for (const t of got) lib2.applyEnrich(t.seq, { youtubeTrailerId: t.work.id === 2 ? 'jaTrailer01' : null }, ST + 2000);
    expect(new SqliteLibrary(sql, transact).nextEnrich(4, ST + 3000, new Set(), new Set())).toEqual([]);
    lib2.refreshStats(ST + 3000);
    expect(lib2.readPage(null, ST + 3000).stats).toMatchObject({ total: 3, checked: 3, trailers: 2, withoutTrailer: 1 });
  });

  it('長期キュー: 先頭が短期版の作品ばかりでも古い未確認へ進む（巡回カーソル）', () => {
    const { lib } = setupDb();
    lib.upsert(Array.from({ length: 60 }, (_, i) => ({ work: work(i + 1), sourceFetchedAt: at(ST) })), ST);
    const short = new Set(Array.from({ length: 50 }, (_, i) => `movie:${i + 11}`)); // 新しい50件は短期側（未確認）
    const a = lib.nextEnrich(2, ST, short, new Set());
    expect(a.map((t) => t.work.id)).toEqual([10, 9]);
    const b = lib.nextEnrich(2, ST, short, new Set()); // 未反映でも続きから
    expect(b.map((t) => t.work.id)).toEqual([8, 7]);
    for (const t of [...a, ...b]) lib.applyEnrich(t.seq, { youtubeTrailerId: null }, ST);
    expect(lib.nextEnrich(10, ST, short, new Set()).map((t) => t.work.id)).toEqual([6, 5, 4, 3, 2, 1]);
    expect(lib.nextEnrich(2, ST, short, new Set()).map((t) => t.work.id)).toEqual([6, 5]); // 末尾で折り返す
  });
});

// worker/index.tsはCloudflare型で検査するため型なし動的import（worker.test.tsと同じ）。
const WORKER_ENTRY = '../worker/index.ts';
interface WorkerModule {
  handleFetch(request: Request, env: unknown): Promise<Response>;
}
const load = async (): Promise<WorkerModule> => (await import(/* @vite-ignore */ WORKER_ENTRY)) as WorkerModule;

describe('GET /api/library', () => {
  function env(res: () => Promise<Response>) {
    const stubFetch = vi.fn(async (_input: string, _init: RequestInit) => res());
    const kvGet = vi.fn(async () => ({ value: null, metadata: null }));
    return {
      env: { CATALOG_KV: { getWithMetadata: kvGet }, CATALOG_COORDINATOR: { idFromName: (n: string) => ({ n }), get: () => ({ fetch: stubFetch }) } },
      stubFetch,
      kvGet,
    };
  }
  const body = { total: 1, items: [{ work: work(1), sourceFetchedAt: new Date(T0).toISOString() }], nextBefore: null };
  const upstream = vi.fn(async () => new Response('should not be called'));
  vi.stubGlobal('fetch', upstream);

  it('初回・beforeありを同一DOの内部読取りルートへ検証済み値だけで転送（APIキー不要・上流0）', async () => {
    const w = await load();
    const m = env(async () => new Response(JSON.stringify(body), { status: 200 }));
    const r1 = await w.handleFetch(new Request('https://x.test/api/library'), m.env);
    expect(r1.status).toBe(200);
    expect(r1.headers.get('Content-Type')).toContain('application/json');
    expect(r1.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(await r1.json()).toEqual(body);
    expect(m.stubFetch.mock.calls[0]![0]).toBe(`https://coordinator.internal${LIBRARY_PATH}`);
    expect(m.stubFetch.mock.calls[0]![1].method).toBe('GET');
    expect(m.stubFetch.mock.calls[0]![1].headers).toEqual({});
    await w.handleFetch(new Request('https://x.test/api/library?before=123', { headers: { Authorization: 'x', [LIBRARY_BEFORE_HEADER]: '5' } }), m.env);
    expect(m.stubFetch.mock.calls[1]![1].headers).toEqual({ [LIBRARY_BEFORE_HEADER]: '123' });
    const S2 = String(libraryBucketStart(2));
    await w.handleFetch(new Request(`https://x.test/api/library?start=${S2}`, { headers: { [LIBRARY_START_HEADER]: '5' } }), m.env);
    expect(m.stubFetch.mock.calls[2]![1].headers).toEqual({ [LIBRARY_START_HEADER]: S2 });
    await w.handleFetch(new Request(`https://x.test/api/library?start=${S2}&before=4503599627370573`), m.env);
    expect(m.stubFetch.mock.calls[3]![1].headers).toEqual({ [LIBRARY_START_HEADER]: S2, [LIBRARY_BEFORE_HEADER]: '4503599627370573' });
    expect(upstream).not.toHaveBeenCalled();
    expect(m.kvGet).not.toHaveBeenCalled();
  });

  it('不正なbefore・余分なクエリは400、GET以外は405（DOへ送らない）', async () => {
    const w = await load();
    const m = env(async () => new Response('{}', { status: 200 }));
    for (const q of ['?before=', '?before=0', '?before=abc', '?page=1', '?before=1&before=2', '?start=0', '?start=77', '?before=1&start=2', '?start=1&before=4503599627370498']) {
      expect((await w.handleFetch(new Request(`https://x.test/api/library${q}`), m.env)).status, q).toBe(400);
    }
    expect((await w.handleFetch(new Request('https://x.test/api/library', { method: 'POST' }), m.env)).status).toBe(405);
    expect(m.stubFetch).not.toHaveBeenCalled();
  });

  it('DO障害は503（Retry-After）。/api/catalogには影響しない', async () => {
    const w = await load();
    const m = env(async () => {
      throw new Error('down');
    });
    const r = await w.handleFetch(new Request('https://x.test/api/library'), m.env);
    expect(r.status).toBe(503);
    expect(r.headers.get('Retry-After')).toBe('60');
    const m2 = env(async () => new Response('x', { status: 500 }));
    expect((await w.handleFetch(new Request('https://x.test/api/library'), m2.env)).status).toBe(503);
    const c = await w.handleFetch(new Request('https://x.test/api/catalog'), m.env);
    expect(c.status).toBe(503); // 有効版なし（KVのみ）＝従来どおり
    expect(m.kvGet).toHaveBeenCalled();
  });
});

describe('GET /api/library の共有キャッシュ（caches.default）', () => {
  const S = libraryBucketStart(7);
  interface FakeCache {
    store: Map<string, { body: string; status: number; headers: Headers }>;
    match: ReturnType<typeof vi.fn>;
    put: ReturnType<typeof vi.fn>;
  }
  function fakeCache(): FakeCache {
    const store = new Map<string, { body: string; status: number; headers: Headers }>();
    const c: FakeCache = {
      store,
      match: vi.fn(async (req: Request) => {
        const e = store.get(req.url);
        return e === undefined ? undefined : new Response(e.body, { status: e.status, headers: e.headers });
      }),
      put: vi.fn(async (req: Request, res: Response) => {
        expect(req.method).toBe('GET');
        expect([...req.headers.keys()]).toEqual([]);
        store.set(req.url, { body: await res.text(), status: res.status, headers: new Headers(res.headers) });
      }),
    };
    vi.stubGlobal('caches', { default: c });
    return c;
  }
  let n = 0;
  function env(status = 200) {
    const stubFetch = vi.fn(async () => new Response(JSON.stringify({ total: 1, items: [], nextBefore: null, n: ++n }), { status }));
    const kvGet = vi.fn();
    const kvPut = vi.fn();
    return {
      env: { CATALOG_KV: { getWithMetadata: kvGet, put: kvPut }, CATALOG_COORDINATOR: { idFromName: (x: string) => ({ x }), get: () => ({ fetch: stubFetch }) } },
      stubFetch,
      kvGet,
      kvPut,
    };
  }
  const get = (w: WorkerModule, m: ReturnType<typeof env>, q: string, headers: Record<string, string> = {}) =>
    w.handleFetch(new Request(`https://x.test/api/library${q}`, { headers }), m.env);

  it('同一ページは2回目からキャッシュヒットでDOを呼ばない。ブラウザーにはno-store。KVへ書かない', async () => {
    const c = fakeCache();
    const w = await load();
    const m = env();
    const r1 = await get(w, m, `?start=${S}&before=123`, { Cookie: 'sid=a', Authorization: 'x' });
    const b1 = await r1.text();
    const r2 = await get(w, m, `?start=${S}&before=123`, { Cookie: 'sid=b' });
    expect(r2.status).toBe(200);
    expect(await r2.text()).toBe(b1);
    expect(r1.headers.get('Cache-Control')).toBe('no-store');
    expect(r2.headers.get('Cache-Control')).toBe('no-store');
    expect(r2.headers.get('X-Library-Cached-At')).toBeNull();
    expect(m.stubFetch).toHaveBeenCalledTimes(1);
    expect(c.put).toHaveBeenCalledTimes(1);
    const [key] = [...c.store.keys()];
    expect(key).toMatch(new RegExp(`^https://x\\.test/__atomiru-internal/library-page/f1/static\\?start=${S}&before=123$`));
    expect(c.store.get(key!)!.headers.get('Cache-Control')).toBe('public, max-age=300');
    expect(m.kvPut).not.toHaveBeenCalled();
    expect(m.kvGet).not.toHaveBeenCalled();
    // 初回ページ（beforeなし）も同じ開始点なら共有
    await get(w, m, `?start=${S}`);
    await get(w, m, `?start=${S}`);
    expect(m.stubFetch).toHaveBeenCalledTimes(2);
  });

  it('別カーソル・別開始点・別デプロイ版は区別する。連番順（startなし）はキャッシュしない', async () => {
    const c = fakeCache();
    const w = await load();
    const m = env();
    await get(w, m, `?start=${S}&before=123`);
    await get(w, m, `?start=${S}&before=124`);
    await get(w, m, `?start=${libraryBucketStart(8)}&before=123`);
    expect(m.stubFetch).toHaveBeenCalledTimes(3);
    const m2 = { ...m, env: { ...m.env, CF_VERSION_METADATA: { id: 'abc-123' } } };
    await w.handleFetch(new Request(`https://x.test/api/library?start=${S}&before=123`), m2.env);
    expect(m.stubFetch).toHaveBeenCalledTimes(4);
    expect(c.store.size).toBe(4);
    await get(w, m, '?before=123');
    await get(w, m, '?before=123');
    expect(m.stubFetch).toHaveBeenCalledTimes(6);
    expect(c.store.size).toBe(4);
  });

  it('Cache APIの例外・非200・期限切れ・未来時刻のエントリは使わずDO経由。DOの失敗はキャッシュしない', async () => {
    const w = await load();
    const m = env();
    // match/putとも例外
    vi.stubGlobal('caches', { default: { match: async () => { throw new Error('x'); }, put: () => { throw new Error('y'); } } });
    const r = await get(w, m, `?start=${S}`);
    expect(r.status).toBe(200);
    expect(m.stubFetch).toHaveBeenCalledTimes(1);
    vi.stubGlobal('caches', { default: { match: async () => { throw new Error('x'); }, put: async () => { throw new Error('y'); } } });
    expect((await get(w, m, `?start=${S}`)).status).toBe(200);
    // caches自体が無い
    vi.stubGlobal('caches', undefined);
    expect((await get(w, m, `?start=${S}`)).status).toBe(200);
    expect(m.stubFetch).toHaveBeenCalledTimes(3);
    // 不正エントリ
    const c = fakeCache();
    const key = `https://x.test/__atomiru-internal/library-page/f1/static?start=${S}`;
    const put = (status: number, at: number | string) =>
      c.store.set(key, { body: '{"bad":1}', status, headers: new Headers({ 'X-Library-Cached-At': String(at) }) });
    for (const [status, at] of [[500, Date.now()], [200, Date.now() - 301_000], [200, Date.now() + 60_000], [200, 'x']] as const) {
      put(status, at);
      const before = m.stubFetch.mock.calls.length;
      const res = await get(w, m, `?start=${S}`);
      expect(await res.text()).not.toBe('{"bad":1}');
      expect(m.stubFetch.mock.calls.length).toBe(before + 1);
    }
    // DOの503はキャッシュしない
    const c2 = fakeCache();
    const bad = env(503);
    expect((await get(w, bad, `?start=${S}&before=9`)).status).toBe(503);
    expect(c2.put).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('should not be called')));
  });
});
