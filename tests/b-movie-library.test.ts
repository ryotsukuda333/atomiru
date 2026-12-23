// B映画: 長期DBページの印・別枠、クライアントの仮想ジャンル、ジャンル選択肢。node:sqliteでDO SQLiteを模す。
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  LIBRARY_B_MOVIE_PAGE,
  LIBRARY_RETENTION_MS,
  SqliteLibrary,
  libraryBucketStart,
  pickBMovieKeys,
  type LibrarySql,
  type SqlValue,
} from '../worker/library';
import { B_MOVIE_GENRE_ID, parseLibraryPage } from '../src/catalog-client/library';
import { B_MOVIE_GENRE_LABEL, genreAllowedFor, genreLabels, genreOptions, genreRefillId } from '../src/ui/genres';
import type { Work } from '../src/domain/types';
import appSource from '../src/ui/app.ts?raw';

const T0 = Date.parse('2026-12-17T03:00:00Z');
const AT = new Date(T0).toISOString();

function work(id: number, extra: Partial<Work> = {}): Work {
  return { key: `movie:${id}`, id, mediaType: 'movie', title: `作品${id}`, overview: '', posterPath: null, year: 2020, genreIds: [18], isJapaneseAnime: false, ...extra };
}

function setup(n: number) {
  const db = new DatabaseSync(':memory:');
  const queries: string[] = [];
  const sql: LibrarySql = {
    exec(query: string, ...b: SqlValue[]) {
      queries.push(query);
      const st = db.prepare(query);
      if (/^\s*SELECT/i.test(query)) {
        const rows = st.all(...b) as Record<string, unknown>[];
        return { toArray: () => rows };
      }
      st.run(...b);
      return { toArray: () => [] };
    },
  };
  let r = 0;
  const lib = new SqliteLibrary(sql, (fn) => fn(), () => (r += 2 ** 40));
  lib.upsert(Array.from({ length: n }, (_, i) => ({ work: work(i + 1), sourceFetchedAt: AT })), T0);
  return { db, lib, queries };
}

describe('SqliteLibrary.readPage: B映画', () => {
  const start = libraryBucketStart(3);

  it('キーなしは従来どおり（印・別枠なし）', () => {
    const { lib } = setup(150);
    const a = lib.readPage(null, T0 + 1000, start);
    const b = lib.readPage(null, T0 + 1000, start, []);
    expect(b).toEqual(a);
    expect(JSON.stringify(b)).not.toContain('bMovie');
  });

  it('通常itemsに一致すれば兄弟bMovie:true、別枠は最大8件・重複なし・ページ送りは不変', () => {
    const { lib, queries } = setup(150);
    const plain = lib.readPage(null, T0 + 1000, start);
    const keys = Array.from({ length: 150 }, (_, i) => `movie:${i + 1}`);
    queries.length = 0;
    const p = lib.readPage(null, T0 + 1000, start, keys);
    expect(p.nextBefore).toBe(plain.nextBefore);
    expect(p.total).toBe(plain.total);
    expect(p.items.map((e) => e.work.key)).toEqual(plain.items.map((e) => e.work.key));
    expect(p.items.every((e) => e.bMovie === true)).toBe(true);
    const extra = p.bMovieItems ?? [];
    expect(extra.length).toBeGreaterThan(0);
    expect(extra.length).toBeLessThanOrEqual(LIBRARY_B_MOVIE_PAGE);
    const main = new Set(p.items.map((e) => e.work.key));
    expect(extra.every((e) => !main.has(e.work.key) && e.bMovie === true)).toBe(true);
    // wkey IN 1回だけ（全走査しない）。
    expect(queries.filter((q) => /WHERE wkey IN/.test(q))).toHaveLength(1);
  });

  it('startなし（連番順）は別枠なし', () => {
    const { lib } = setup(150);
    const p = lib.readPage(null, T0 + 1000, null, ['movie:1', 'movie:2']);
    expect(p.bMovieItems).toBeUndefined();
  });

  it('期限切れ・存在しないキーは別枠に出さない', () => {
    const { lib } = setup(150);
    const p = lib.readPage(null, T0 + LIBRARY_RETENTION_MS + 1, start, ['movie:1', 'movie:9999']);
    expect(p.bMovieItems).toBeUndefined();
  });

  it('回転窓はstart/beforeで変わり、決定的', () => {
    const keys = Array.from({ length: 100 }, (_, i) => `movie:${i + 1}`);
    const a = pickBMovieKeys(keys, libraryBucketStart(0), null, new Set());
    expect(pickBMovieKeys(keys, libraryBucketStart(0), null, new Set())).toEqual(a);
    expect(pickBMovieKeys(keys, libraryBucketStart(5), null, new Set())).not.toEqual(a);
    expect(pickBMovieKeys(keys, libraryBucketStart(0), 12345, new Set())).not.toEqual(a);
    expect(a).toHaveLength(8);
    expect(pickBMovieKeys(['tv:1', 'bad'], libraryBucketStart(0), null, new Set())).toEqual([]);
  });
});

describe('parseLibraryPage: B映画', () => {
  const entry = (id: number, extra: Record<string, unknown> = {}) => ({ work: work(id), sourceFetchedAt: AT, ...extra });

  it('兄弟trueの映画だけ仮想ジャンルを足し、別枠は8件まで・重複なし', () => {
    const raw = {
      total: 3,
      nextBefore: null,
      items: [entry(1, { bMovie: true }), entry(2), entry(3, { bMovie: 'yes' })],
      bMovieItems: [entry(1, { bMovie: true }), ...Array.from({ length: 12 }, (_, i) => entry(100 + i, { bMovie: true }))],
    };
    const p = parseLibraryPage(raw, null, T0 + 1000, libraryBucketStart(0))!;
    const byKey = new Map(p.items.map((e) => [e.work.key, e.work]));
    expect(byKey.get('movie:1')!.genreIds).toEqual([18, B_MOVIE_GENRE_ID]);
    expect(byKey.get('movie:2')!.genreIds).toEqual([18]);
    expect(byKey.get('movie:3')!.genreIds).toEqual([18]);
    // 別枠の先頭8件のうち重複1件を除く7件。
    expect(p.items).toHaveLength(3 + 7);
  });

  it('TVには付けない', () => {
    const tv = { work: { ...work(5), key: 'tv:5', mediaType: 'tv' }, sourceFetchedAt: AT, bMovie: true };
    const p = parseLibraryPage({ total: 1, nextBefore: null, items: [tv] }, null, T0 + 1000)!;
    expect(p.items[0]!.work.genreIds).not.toContain(B_MOVIE_GENRE_ID);
  });
});

describe('genres: B級映画', () => {
  it('表示名・選択可能な種類・送信しない', () => {
    expect(genreLabels([B_MOVIE_GENRE_ID])).toEqual([B_MOVIE_GENRE_LABEL]);
    expect(genreAllowedFor(B_MOVIE_GENRE_LABEL, 'movie')).toBe(true);
    expect(genreAllowedFor(B_MOVIE_GENRE_LABEL, 'all')).toBe(true);
    expect(genreAllowedFor(B_MOVIE_GENRE_LABEL, 'tv')).toBe(false);
    expect(genreAllowedFor(B_MOVIE_GENRE_LABEL, 'anime')).toBe(false);
    for (const f of ['all', 'movie', 'tv', 'anime'] as const) expect(genreRefillId(B_MOVIE_GENRE_LABEL, f)).toBeNull();
    expect(genreOptions([work(1, { genreIds: [18, B_MOVIE_GENRE_ID] })], '', 'movie')).toContain(B_MOVIE_GENRE_LABEL);
  });

  it('探すカードでB級映画タグを優先する', () => {
    expect(appSource).toContain('[this.genre, B_MOVIE_GENRE_LABEL]');
  });

  it('B級映画は長期DBの最後で短期版・汎用refillへ進まない', () => {
    const page = appSource.slice(appSource.indexOf('private async runLibraryPage'), appSource.indexOf('private async loadLibraryPage'));
    const guard = page.indexOf('if (this.genre === B_MOVIE_GENRE_LABEL) return true;');
    expect(guard).toBeGreaterThan(page.indexOf('this.renderLibraryStatus();\n    // B'));
    expect(guard).toBeLessThan(page.indexOf('this.sync.check()'));
    const refill = appSource.slice(appSource.indexOf('private async runRefill'));
    const after = refill.indexOf('await this.runLibraryPage()');
    const bGuard = refill.indexOf('if (this.genre === B_MOVIE_GENRE_LABEL) return;');
    expect(after).toBeGreaterThan(-1);
    expect(bGuard).toBeGreaterThan(after);
    expect(bGuard).toBeLessThan(refill.indexOf('const req: RefillRequest'));
  });
});
