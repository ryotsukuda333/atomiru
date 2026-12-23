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
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const stylesCss = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf8');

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

  it('探すカードのポスタータグにB級映画を出さない（選択中でも）。他2つは選択中ジャンルを先頭に', () => {
    const card = appSource.slice(appSource.indexOf('private renderCard('), appSource.indexOf('const overviewId', appSource.indexOf('private renderCard(')));
    expect(card).not.toContain('[this.genre, B_MOVIE_GENRE_LABEL]');
    expect(card).toContain('labels.filter((g) => g !== B_MOVIE_GENRE_LABEL)');
    expect(card).toContain('const first = [this.genre].filter((g) => g !== NO_GENRE && allGenres.includes(g));');
    expect(card).toContain('...allGenres.filter((g) => !first.includes(g))].slice(0, 2)');
    // ポスタータグはB除外後のgenresだけから作る。
    expect(card).toMatch(/'poster-genres'[^\n]*\.\.\.genres\.map/);
  });

  it('B級映画はB2枠、B以外の★★★はS5枠（B+★★★はB2＋通常の金星）', () => {
    const card = appSource.slice(appSource.indexOf('private renderCard('), appSource.indexOf('this.enterNext = false;', appSource.indexOf('private renderCard(')));
    expect(card).toContain("const frameKind = isBMovie ? 'b2' : ribbon && rating?.stars === 3 ? 's5' : null;");
    expect(card).toContain("'aria-hidden': 'true', 'data-frame': frameKind");
    // 星（リボン）はB2でもそのまま出す。枠は最後の子（他要素の順序・配置を変えない）。
    expect(card).toMatch(/\.\.\.\(ribbon \? \[ribbon\] : \[\]\),\s*badge,\s*\.\.\.\(frame \? \[frame\] : \[\]\),\s*\);/);
  });

  it('枠のCSS：操作不可・寸法不変・予告編中は非表示・B2は黄黒帯、S5は全周の金ファセット', () => {
    const block = (sel: string) => {
      const i = stylesCss.indexOf(`${sel} {`);
      expect(i).toBeGreaterThan(-1);
      return stylesCss.slice(i, stylesCss.indexOf('\n}', i));
    };
    const base = block('.ticket > .ticket-frame');
    expect(base).toContain('position: absolute;');
    expect(base).toContain('inset: 0;');
    expect(base).toContain('pointer-events: none;');
    expect(base).toContain('border-radius: inherit;');
    expect(base).not.toMatch(/content:|margin|padding|width|height/);
    expect(block('.ticket.trailer-on > .ticket-frame')).toContain('display: none;');
    const b2 = block('.ticket > .frame-b2');
    expect(b2).toContain('#f6cf39 0 10.78px, #000 10.78px 21.56px');
    expect(b2).toMatch(/124deg/);
    expect(b2).toContain('top / 100% 10px no-repeat');
    expect(b2).toContain('bottom / 100% 10px no-repeat');
    expect(b2).toContain('inset 0 0 0 2px #f6cf39');
    const s5 = block('.ticket > .frame-s5');
    expect(s5.match(/repeating-conic-gradient/g)).toHaveLength(4);
    expect(s5).toContain('top left / 16px 7px repeat-x');
    expect(s5).toContain('bottom left / 16px 7px repeat-x');
    expect(s5).toContain('top left / 7px 16px repeat-y');
    expect(s5).toContain('top right / 7px 16px repeat-y');
    expect(s5).toMatch(/linear-gradient\(90deg/);
    expect(s5).not.toContain('box-shadow');
    const s5Inner = block('.ticket > .frame-s5::after');
    expect(s5Inner).toContain('inset: 7px;');
    expect(s5Inner).toContain('inset 0 0 0 1px #f3d98a');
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
