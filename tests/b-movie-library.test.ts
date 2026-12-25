// B映画: 長期DBページの印・別枠、クライアントの仮想ジャンル、ジャンル選択肢。node:sqliteでDO SQLiteを模す。
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  LIBRARY_B_MOVIE_CONT_PAGE,
  LIBRARY_B_MOVIE_PAGE,
  LIBRARY_RETENTION_MS,
  SqliteLibrary,
  libraryBucketStart,
  pickBMovieKeys,
  type LibrarySql,
  type SqlValue,
} from '../worker/library';
import { B_MOVIE_CONT_PAGE_MAX, B_MOVIE_GENRE_ID, B_MOVIE_PAGE_MAX, parseLibraryPage } from '../src/catalog-client/library';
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

  it('探すカードのポスタータグはB級映画を先頭（選択中でも1回）、次に選択中の通常ジャンル、最大2つ', () => {
    const card = appSource.slice(appSource.indexOf('private renderCard('), appSource.indexOf('const overviewId', appSource.indexOf('private renderCard(')));
    expect(card).toContain('const allGenres = labels.filter((g) => g !== B_MOVIE_GENRE_LABEL);');
    expect(card).toContain('const first = [this.genre].filter((g) => g !== NO_GENRE && allGenres.includes(g));');
    expect(card).toContain(
      'const genres = [...(isBMovie ? [B_MOVIE_GENRE_LABEL] : []), ...first, ...allGenres.filter((g) => !first.includes(g))].slice(0, 2);',
    );
    // B級映画の札だけ専用クラス。他は従来どおり。
    expect(card).toContain("class: g === B_MOVIE_GENRE_LABEL ? 'poster-genre poster-genre-b' : 'poster-genre'");
    expect(card).toMatch(/'poster-genres'[\s\S]*?\.\.\.genres\.map/);
  });

  it('B級映画の札CSS：黄#f6cf39に暗い文字、寸法系は変えない', () => {
    const i = stylesCss.indexOf('.poster-genre.poster-genre-b {');
    expect(i).toBeGreaterThan(-1);
    const block = stylesCss.slice(i, stylesCss.indexOf('\n}', i));
    expect(block).toContain('background: #f6cf39;');
    expect(block).toContain('color: #111;');
    expect(block).not.toMatch(/position|margin|padding|width|height|top|left/);
  });

  it('B級映画はB2枠、B以外の★★★はS7枠（B+★★★はB2＋通常の金星）', () => {
    const card = appSource.slice(appSource.indexOf('private renderCard('), appSource.indexOf('this.enterNext = false;', appSource.indexOf('private renderCard(')));
    expect(card).toContain("const frameKind = isBMovie ? 'b2' : ribbon && rating?.stars === 3 ? 's7' : null;");
    expect(card).toContain("'aria-hidden': 'true', 'data-frame': frameKind");
    expect(card).toContain('class: `ticket-frame frame-${frameKind}');
    expect(appSource).not.toContain("'s5'");
    // 点灯演出は先頭の作品キーが変わったときだけ開始。キーは枠の有無にかかわらず更新。
    expect(card).toMatch(
      /if \(this\.frameTopKey !== work\.key\) \{\s*this\.frameTopKey = work\.key;\s*this\.framePremiereAt = frameKind === 's7' && !prefersReducedMotion\(\) \? now : null;\s*\}/,
    );
    // 同じ作品の再描画：演出中（800ms未満）は経過時間ぶん先から続け、終了後はクラスを付けない（最初からの再生なし）。
    expect(card).toContain("const premiere = frameKind === 's7' && premiereElapsed !== null && premiereElapsed < S7_PREMIERE_MS;");
    expect(card).toContain("${premiere ? ' frame-s7-premiere' : ''}");
    expect(card).toContain("frame.style.setProperty('--s7-skip', `-${Math.round(premiereElapsed)}ms`)");
    expect(appSource).toContain('const S7_PREMIERE_MS = 800;');
    expect(card).not.toMatch(/setTimeout|setInterval|requestAnimationFrame/);
    // 星（リボン）はB2でもそのまま出す。枠は最後の子（他要素の順序・配置を変えない）。
    expect(card).toMatch(/\.\.\.\(ribbon \? \[ribbon\] : \[\]\),\s*badge,\s*\.\.\.\(frame \? \[frame\] : \[\]\),\s*\);/);
  });

  it('枠のCSS：操作不可・寸法不変・予告編中は非表示・B2は黄黒帯、S7は赤枠＋電球の1回だけの点灯', () => {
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
    expect(stylesCss).not.toMatch(/frame-s5|--s5-/);
    // S7：8pxの赤#8d1818、外周の暗線#45100e、内側の金線#ffdf87。
    const s7 = block('.ticket > .frame-s7');
    expect(s7).toContain('inset 0 0 0 1px #45100e');
    expect(s7).toContain('inset 0 0 0 7px #8d1818');
    expect(s7).toContain('inset 0 0 0 8px #ffdf87');
    expect(s7).toMatch(/--s7-bulb: radial-gradient\(circle,[^;]*#f6b733 2\.3px/);
    expect(s7).not.toMatch(/animation|margin|padding|width|height/);
    // 電球：上下は::before、左右は::after。静的なタイルを約12px間隔に丸めて並べ、角丸の弧は避ける。
    const top = block('.ticket > .frame-s7::before');
    expect(top).toContain('inset: 0 8px;');
    expect(top).toContain('var(--s7-bulb) left top / 12px 8px round no-repeat');
    expect(top).toContain('var(--s7-bulb) left bottom / 12px 8px round no-repeat');
    // 「::after {」は共通ルール（::before,と併記）にも現れるので、左右の列の単独ルール（最後の出現）を取る。
    const sideAt = stylesCss.lastIndexOf('.ticket > .frame-s7::after {');
    expect(sideAt).toBeGreaterThan(stylesCss.indexOf('.ticket > .frame-s7::before,\n.ticket > .frame-s7::after {'));
    const side = stylesCss.slice(sideAt, stylesCss.indexOf('\n}', sideAt));
    expect(side).toContain('inset: 8px 0;');
    expect(side).toContain('var(--s7-bulb) left top / 8px 12px no-repeat round');
    expect(side).toContain('var(--s7-bulb) right top / 8px 12px no-repeat round');
    const bulbs = block('.ticket > .frame-s7::before,\n.ticket > .frame-s7::after');
    expect(bulbs).toContain('pointer-events: none;');
    expect(bulbs).toMatch(/mask-image: conic-gradient\(from var\(--s7-chase\)/);
    expect(bulbs).not.toContain('animation');
    // 演出はクラスが付いたときだけ：520msの追いかけ＋500〜800msの明るさの波。
    const play = block('.ticket > .frame-s7.frame-s7-premiere::before,\n.ticket > .frame-s7.frame-s7-premiere::after');
    expect(play).toContain('s7-chase 520ms linear both');
    expect(play).toContain('s7-pulse 300ms ease-out 500ms both');
    expect(play).toContain('animation-delay: var(--s7-skip, 0ms), calc(500ms + var(--s7-skip, 0ms));');
    expect(play).not.toMatch(/infinite/);
    expect(stylesCss).toContain('@keyframes s7-chase {');
    expect(stylesCss).toContain('@keyframes s7-pulse {');
    expect(stylesCss).toContain('@property --s7-chase {');
    expect(stylesCss).toContain('@property --s7-dim {');
    // 予告編中は隠す（displayを戻すと演出が再生し直されるのでvisibility）。
    const trailer = block('.ticket.trailer-on > .frame-s7');
    expect(trailer).toContain('visibility: hidden;');
    expect(trailer).toContain('display: block;');
    expect(stylesCss.indexOf('.ticket.trailer-on > .frame-s7 {')).toBeGreaterThan(stylesCss.indexOf('.ticket.trailer-on > .ticket-frame {'));
    // 動きを減らす設定では静止（全球点灯）。
    expect(stylesCss).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{\s*\.ticket > \.frame-s7\.frame-s7-premiere::before,\s*\.ticket > \.frame-s7\.frame-s7-premiere::after \{\s*animation: none;/,
    );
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

describe('B映画の別枠: 続きページは最大64件', () => {
  // setupのrkeyはidの昇順で全てbucket3の開始点未満 → 初回はid 150..51、続きはid 50..1。
  const start = libraryBucketStart(3);
  const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `movie:${from + i}`);

  it('定数: 初回8件・続き64件（クライアントも同じ）', () => {
    expect(LIBRARY_B_MOVIE_PAGE).toBe(8);
    expect(LIBRARY_B_MOVIE_CONT_PAGE).toBe(64);
    expect(B_MOVIE_PAGE_MAX).toBe(LIBRARY_B_MOVIE_PAGE);
    expect(B_MOVIE_CONT_PAGE_MAX).toBe(LIBRARY_B_MOVIE_CONT_PAGE);
  });

  it('B映画65件以上: 初回は8件のまま、続きは64件・itemsと重複なし・IN 1回', () => {
    const { lib, queries } = setup(150);
    const keys = ids(1, 150);
    const first = lib.readPage(null, T0 + 1000, start, keys);
    expect(first.bMovieItems ?? []).toHaveLength(LIBRARY_B_MOVIE_PAGE);
    expect(first.nextBefore).not.toBeNull();
    const plain = lib.readPage(first.nextBefore, T0 + 1000, start);
    queries.length = 0;
    const p = lib.readPage(first.nextBefore, T0 + 1000, start, keys);
    // 通常の続き（件数・位置）は変えない。
    expect(p.items.map((e) => e.work.key)).toEqual(plain.items.map((e) => e.work.key));
    expect(p.nextBefore).toBe(plain.nextBefore);
    expect(p.items.map((e) => e.work.key)).toEqual(ids(1, 50).reverse());
    const extra = p.bMovieItems ?? [];
    expect(extra).toHaveLength(LIBRARY_B_MOVIE_CONT_PAGE);
    const main = new Set(p.items.map((e) => e.work.key));
    expect(extra.every((e) => !main.has(e.work.key) && e.bMovie === true)).toBe(true);
    expect(new Set(extra.map((e) => e.work.key)).size).toBe(extra.length);
    expect(queries.filter((q) => /WHERE wkey IN/.test(q))).toHaveLength(1);
  });

  it('B映画12件: 続きでは通常ページにない全件を別枠に、初回は8件以内', () => {
    const { lib } = setup(150);
    // 101..108は初回ページ側、1..4は続きページ側。
    const keys = [...ids(101, 108), ...ids(1, 4)];
    const first = lib.readPage(null, T0 + 1000, start, keys);
    expect((first.bMovieItems ?? []).length).toBeLessThanOrEqual(LIBRARY_B_MOVIE_PAGE);
    const p = lib.readPage(first.nextBefore, T0 + 1000, start, keys);
    expect(new Set((p.bMovieItems ?? []).map((e) => e.work.key))).toEqual(new Set(ids(101, 108)));
    const marked = p.items.filter((e) => e.bMovie === true).map((e) => e.work.key);
    expect(new Set(marked)).toEqual(new Set(ids(1, 4)));
  });

  it('pickBMovieKeys: 記録12件は続きで除外以外を全件、並びはbucket/beforeで変わる', () => {
    const keys = ids(1, 12);
    expect(pickBMovieKeys(keys, libraryBucketStart(0), null, new Set())).toHaveLength(LIBRARY_B_MOVIE_PAGE);
    const a = pickBMovieKeys(keys, libraryBucketStart(0), 1000, new Set());
    const b = pickBMovieKeys(keys, libraryBucketStart(0), 2000, new Set());
    expect(new Set(a)).toEqual(new Set(keys));
    expect(new Set(b)).toEqual(new Set(keys));
    expect(b).not.toEqual(a);
    expect(pickBMovieKeys(keys, libraryBucketStart(0), 1000, new Set())).toEqual(a);
    const ex = new Set(['movie:2', 'movie:7']);
    const c = pickBMovieKeys(keys, libraryBucketStart(9), 1000, ex);
    expect(new Set(c)).toEqual(new Set(keys.filter((k) => !ex.has(k))));
    // 65件以上は続きでも64件まで。
    expect(pickBMovieKeys(ids(1, 100), libraryBucketStart(0), 12345, new Set())).toHaveLength(LIBRARY_B_MOVIE_CONT_PAGE);
  });

  it('parseLibraryPage: 続き（before指定）は別枠64件まで、初回は8件まで、重複は除く', () => {
    const entry = (id: number) => ({ work: work(id), sourceFetchedAt: AT, bMovie: true });
    const bonus = [entry(1), ...Array.from({ length: 70 }, (_, i) => entry(100 + i))];
    const raw = { total: 1, nextBefore: null, items: [entry(1)], bMovieItems: bonus };
    const cont = parseLibraryPage(raw, 1_000_000, T0 + 1000, libraryBucketStart(0))!;
    // 先頭64件のうち重複1件を除く63件 + 通常1件。
    expect(cont.items).toHaveLength(1 + 63);
    expect(new Set(cont.items.map((e) => e.work.key)).size).toBe(cont.items.length);
    expect(cont.items.every((e) => e.work.genreIds?.includes(B_MOVIE_GENRE_ID))).toBe(true);
    const head = parseLibraryPage(raw, null, T0 + 1000, libraryBucketStart(0))!;
    expect(head.items).toHaveLength(1 + 7);
  });

  it('parseLibraryPage: 続きでB映画12件は全件受け取る', () => {
    const entry = (id: number) => ({ work: work(id), sourceFetchedAt: AT, bMovie: true });
    const raw = { total: 0, nextBefore: null, items: [], bMovieItems: Array.from({ length: 12 }, (_, i) => entry(200 + i)) };
    const p = parseLibraryPage(raw, 1_000_000, T0 + 1000, libraryBucketStart(0))!;
    expect(p.items.map((e) => e.work.key)).toEqual(Array.from({ length: 12 }, (_, i) => `movie:${200 + i}`));
  });
});
