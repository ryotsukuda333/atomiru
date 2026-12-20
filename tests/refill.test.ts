import { describe, expect, it } from 'vitest';
import {
  INITIAL_REFILL_CURSORS,
  MAX_DISCOVER_PER_REFILL,
  REFILL_MOVIE_GENRE_IDS,
  REFILL_TV_GENRE_IDS,
  compareRequestedVersion,
  genreSlots,
  initialGenreCursors,
  nextRefillVersion,
  parseRefillGenre,
  parseRefillVersion,
  refillCatalog,
  type RefillDiscoverOutcome,
  type RefillDiscoverRequest,
} from '../worker/refill';
import { FILTERS, type Catalog, type Filter, type Work } from '../src/domain/types';
import { DEMO_GENRE_IDS } from '../src/demo/catalog';
import { genreName, genreRefillId } from '../src/ui/genres';
import { MAX_CATALOG_BYTES, MAX_ITEMS, parseCatalogJson } from '../src/domain/validate';
import type { DiscoverItem, DiscoverPage } from '../worker/types';

const BASE = 'jp-2026-12-17-0123456789abcdef0123456789abcdef';
const T0 = Date.parse('2026-12-17T03:00:00Z');

function work(id: number, mediaType: 'movie' | 'tv' = 'movie'): Work {
  return {
    key: `${mediaType}:${id}`, id, mediaType, title: `作品${id}`, overview: '', posterPath: null,
    year: 2020, genreIds: [18], isJapaneseAnime: false, voteAverage: 7.5, voteCount: 10,
  };
}

function baseCatalog(items: Work[] = [work(9), work(3), work(5, 'tv')], version = BASE): Catalog {
  return {
    schemaVersion: 1, version, jobDateJst: '2026-12-17', region: 'JP', language: 'ja-JP',
    providerIds: { movie: [8], tv: [8] },
    sourceFetchedAt: new Date(T0).toISOString(), publishPreparedAt: new Date(T0 + 1000).toISOString(),
    freshUntil: new Date(T0 + 24 * 3600e3).toISOString(), expiresAt: new Date(T0 + 72 * 3600e3).toISOString(),
    imageConfig: null, items,
  };
}

function item(mediaType: 'movie' | 'tv', id: number, anime: boolean): DiscoverItem {
  return {
    mediaType, id, title: `新${id}`, originalTitle: null, overview: 'x', posterPath: `/p${id}.jpg`, date: '2020-01-01',
    genreIds: anime ? [16] : [18], originCountries: anime ? ['JP'] : ['US'], adult: false, voteAverage: 8.1, voteCount: 50,
  };
}

function mockDiscover(opts: { totalPages?: number; ids?: (r: RefillDiscoverRequest) => number[]; fail?: (n: number) => RefillDiscoverOutcome | null } = {}) {
  const reqs: RefillDiscoverRequest[] = [];
  const discover = async (r: RefillDiscoverRequest): Promise<RefillDiscoverOutcome> => {
    reqs.push(r);
    const f = opts.fail?.(reqs.length);
    if (f) return f;
    const total = opts.totalPages ?? 10;
    const ids = opts.ids?.(r) ?? [0, 1].map((i) => (r.japaneseAnime ? 5000 : 1000) + r.page * 10 + i);
    const page: DiscoverPage = {
      mediaType: r.mediaType, page: r.page, totalPages: total, totalResults: total * 2,
      results: r.page > total ? [] : ids.map((id) => item(r.mediaType, id, r.japaneseAnime !== undefined)),
      beyondLastPage: r.page > total,
    };
    return { ok: true, page };
  };
  return { reqs, discover };
}

const run = (discover: ReturnType<typeof mockDiscover>['discover'], over: Partial<Parameters<typeof refillCatalog>[0]> = {}) =>
  refillCatalog({ base: baseCatalog(), filter: 'all', cursors: INITIAL_REFILL_CURSORS, animationGenreId: 16, now: T0 + 3600e3, discover, ...over });

describe('refill versions', () => {
  it('parses and increments the revision suffix', () => {
    expect(parseRefillVersion(BASE)).toEqual({ base: BASE, revision: 0 });
    expect(nextRefillVersion(BASE)).toBe(`${BASE}.r1`);
    expect(nextRefillVersion(`${BASE}.r1`)).toBe(`${BASE}.r2`);
    expect(parseRefillVersion(`${BASE}.r0`)).toBeNull();
    expect(parseRefillVersion('jp-2026-12-17-xyz')).toBeNull();
    expect(compareRequestedVersion(BASE, `${BASE}.r2`)).toBe('behind');
    expect(compareRequestedVersion(`${BASE}.r2`, `${BASE}.r2`)).toBe('current');
    expect(compareRequestedVersion(`${BASE}.r3`, `${BASE}.r2`)).toBe('mismatch');
    expect(compareRequestedVersion(BASE.replace('0123', '9999'), BASE)).toBe('mismatch');
  });
});

describe('refillCatalog', () => {
  it('makes at most 3 discover calls from the post-initial pages and appends unique items without touching old ones', async () => {
    const m = mockDiscover();
    const base = baseCatalog();
    const r = await run(m.discover, { base });
    expect(m.reqs).toHaveLength(MAX_DISCOVER_PER_REFILL);
    expect(m.reqs.map((q) => [q.slot, q.page])).toEqual([['movie', 4], ['tv', 4], ['animeMovie', 3]]);
    expect(m.reqs[2]!.japaneseAnime).toEqual({ animationGenreId: 16 });
    expect(r.kind).toBe('catalog');
    if (r.kind !== 'catalog') return;
    expect(r.catalog.version).toBe(`${BASE}.r1`);
    expect(r.catalog.items.slice(0, 3)).toEqual(base.items);
    expect(r.added).toBe(6);
    for (const f of ['sourceFetchedAt', 'jobDateJst', 'freshUntil', 'expiresAt', 'publishPreparedAt', 'providerIds', 'imageConfig'] as const) {
      expect(r.catalog[f]).toEqual(base[f]);
    }
    expect(r.catalog.items.find((w) => w.id === 5030)).toMatchObject({ isJapaneseAnime: true, voteAverage: 8.1, voteCount: 50 });
    expect(r.cursors.movie).toEqual({ nextPage: 5, done: false });
    expect(r.cursors.animeTv).toEqual({ nextPage: 3, done: false });
    expect(parseCatalogJson(r.body).ok).toBe(true);
  });

  it('uses only Japanese anime slots for the anime filter and media-focused slots otherwise', async () => {
    const a = mockDiscover();
    await run(a.discover, { filter: 'anime' });
    expect(a.reqs.every((q) => q.japaneseAnime !== undefined)).toBe(true);
    const t = mockDiscover();
    await run(t.discover, { filter: 'tv' });
    expect(t.reqs.every((q) => q.mediaType === 'tv')).toBe(true);
  });

  it('marks slots done at the last page and never requests them again; all done -> exhausted with no calls', async () => {
    const m = mockDiscover({ totalPages: 4 });
    const r = await run(m.discover, { filter: 'movie' });
    expect(r.cursors.movie.done).toBe(true);
    const again = mockDiscover();
    const done = { nextPage: 9, done: true };
    const r2 = await run(again.discover, { cursors: { movie: done, tv: done, animeMovie: done, animeTv: done } });
    expect(r2).toMatchObject({ kind: 'exhausted', calls: 0 });
    expect(again.reqs).toHaveLength(0);
  });

  it('returns exhausted when every new result is already in the catalog', async () => {
    const m = mockDiscover({ ids: () => [9, 3] });
    const r = await run(m.discover, { filter: 'movie' });
    expect(r.kind).toBe('exhausted');
  });

  it('stops without retry on budget refusal or 429, keeping partial results', async () => {
    const budget = mockDiscover({ fail: () => ({ ok: false, reason: 'budget' }) });
    expect(await run(budget.discover)).toMatchObject({ kind: 'error', reason: 'budget', calls: 0 });
    expect(budget.reqs).toHaveLength(1);
    const rl = mockDiscover({ fail: (n) => (n === 2 ? { ok: false, reason: 'rate_limited', retryAt: T0 + 9e6 } : null) });
    const r = await run(rl.discover);
    expect(rl.reqs).toHaveLength(2);
    expect(r.kind).toBe('catalog');
    expect(r.cursors.tv).toEqual(INITIAL_REFILL_CURSORS.tv);
  });

  it('passes every stored provider ID (not just [0]) per media type; old single-ID catalogs keep their one ID', async () => {
    const multi = { ...baseCatalog(), providerIds: { movie: [8, 9, 84], tv: [15, 1860] } };
    const m = mockDiscover();
    const r = await run(m.discover, { base: multi });
    expect(r.kind).toBe('catalog');
    expect(m.reqs.map((q) => [q.mediaType, q.providerIds])).toEqual([
      ['movie', [8, 9, 84]],
      ['tv', [15, 1860]],
      ['movie', [8, 9, 84]],
    ]);
    if (r.kind === 'catalog') expect(r.catalog.providerIds).toEqual(multi.providerIds);
    const g = mockDiscover();
    await run(g.discover, { base: multi, filter: 'tv', genreId: 80 });
    expect(g.reqs.length).toBeGreaterThan(0);
    expect(g.reqs.every((q) => q.withGenres !== undefined && q.providerIds.join('|') === '15|1860')).toBe(true);
    const legacy = mockDiscover();
    await run(legacy.discover);
    expect(legacy.reqs.every((q) => q.providerIds.length === 1 && q.providerIds[0] === 8)).toBe(true);
  });

  it('rejects bases with empty or invalid provider IDs without calling discover', async () => {
    for (const providerIds of [{ movie: [], tv: [8] }, { movie: [8], tv: [0] }, { movie: [8, 8], tv: [8] }]) {
      const m = mockDiscover();
      const base = { ...baseCatalog(), providerIds } as Catalog;
      expect(await run(m.discover, { base })).toMatchObject({ kind: 'error', reason: 'invalid_base' });
      expect(m.reqs).toHaveLength(0);
    }
  });

  it('refuses expired catalogs, bad versions, and caps at MAX_ITEMS', async () => {
    const m = mockDiscover();
    expect(await run(m.discover, { now: T0 + 73 * 3600e3 })).toMatchObject({ kind: 'error', reason: 'expired' });
    expect(await run(m.discover, { base: baseCatalog(undefined, 'custom-1') })).toMatchObject({ kind: 'error', reason: 'invalid_base' });
    expect(m.reqs).toHaveLength(0);
    const full = Array.from({ length: MAX_ITEMS - 1 }, (_, i) => work(i + 1));
    const r = await run(m.discover, { base: baseCatalog(full) });
    expect(r.kind).toBe('catalog');
    if (r.kind === 'catalog') expect(r.catalog.items).toHaveLength(MAX_ITEMS);
  });
});

describe('refillCatalog: 任意の単社照会（Cron振替）', () => {
  it('maxDiscover=2でDiscoverは2回、新規の先頭1作品だけ照会して付与（既存は照会しない）', async () => {
    const m = mockDiscover();
    const seen: [Work, readonly number[]][] = [];
    const base = baseCatalog();
    const r = await run(m.discover, {
      base,
      maxDiscover: 2,
      lookupSole: async (w, ids) => {
        seen.push([w, ids]);
        return 'hulu';
      },
    });
    expect(m.reqs).toHaveLength(2);
    expect(r.kind).toBe('catalog');
    if (r.kind !== 'catalog') return;
    expect(seen).toHaveLength(1);
    expect(seen[0]![0].key).toBe(r.catalog.items[base.items.length]!.key);
    expect(seen[0]![1]).toEqual([8]);
    expect(r.catalog.items[base.items.length]!.soleJpService).toBe('hulu');
    expect(r.catalog.items.filter((w) => w.soleJpService !== undefined)).toHaveLength(1);
    expect(r.catalog.items.slice(0, base.items.length)).toEqual(base.items);
    expect(parseCatalogJson(r.body).ok).toBe(true);
  });

  it('maxDiscoverは1〜3に丸め、省略・不正は3', async () => {
    for (const [md, n] of [[undefined, 3], [0, 1], [9, 3], [1.5, 3]] as const) {
      const m = mockDiscover();
      await run(m.discover, md === undefined ? {} : { maxDiscover: md });
      expect(m.reqs).toHaveLength(n);
    }
  });

  it('照会がnull・例外・不正値なら通常補充のまま。Discover失敗・新規0件なら照会しない', async () => {
    for (const lookupSole of [async () => null, async () => { throw new Error('x'); }, async () => 'disney' as never]) {
      const r = await run(mockDiscover().discover, { maxDiscover: 2, lookupSole });
      expect(r.kind === 'catalog' && r.catalog.items.some((w) => w.soleJpService !== undefined)).toBe(false);
      expect(r.kind === 'catalog' && r.added).toBe(4);
    }
    let called = 0;
    const lookupSole = async () => {
      called++;
      return 'netflix' as const;
    };
    const failing = mockDiscover({ fail: (n) => (n === 2 ? { ok: false, reason: 'upstream' } : null) });
    expect((await run(failing.discover, { maxDiscover: 2, lookupSole })).kind).toBe('catalog');
    const empty = mockDiscover({ ids: () => [] });
    expect((await run(empty.discover, { maxDiscover: 2, lookupSole })).kind).toBe('exhausted');
    expect(called).toBe(0);
  });

  it('複合結果は単社と予告を独立に付与し、不正な欄だけ落とす', async () => {
    const base = baseCatalog();
    const cases = [
      [{ soleJpService: 'hulu', youtubeTrailerId: 'dQw4w9WgXcQ' }, { soleJpService: 'hulu', youtubeTrailerId: 'dQw4w9WgXcQ' }],
      [{ soleJpService: null, youtubeTrailerId: 'dQw4w9WgXcQ' }, { youtubeTrailerId: 'dQw4w9WgXcQ' }],
      [{ soleJpService: 'disney', youtubeTrailerId: 'dQw4w9WgXcQ' }, { youtubeTrailerId: 'dQw4w9WgXcQ' }],
      [{ soleJpService: 'netflix', youtubeTrailerId: null }, { soleJpService: 'netflix' }],
      [{ soleJpService: 'netflix', youtubeTrailerId: 'https://youtu.be/x' }, { soleJpService: 'netflix' }],
    ] as const;
    for (const [found, want] of cases) {
      const r = await run(mockDiscover().discover, { base, maxDiscover: 2, lookupSole: async () => found as never });
      expect(r.kind).toBe('catalog');
      if (r.kind !== 'catalog') continue;
      const w = r.catalog.items[base.items.length]!;
      expect({ soleJpService: w.soleJpService, youtubeTrailerId: w.youtubeTrailerId }).toEqual({ soleJpService: undefined, youtubeTrailerId: undefined, ...want });
      expect(r.catalog.items.filter((x) => x.youtubeTrailerId !== undefined).length).toBeLessThanOrEqual(1);
      expect(parseCatalogJson(r.body).ok).toBe(true);
    }
    const none = await run(mockDiscover().discover, { base, maxDiscover: 2, lookupSole: async () => ({ soleJpService: null, youtubeTrailerId: null }) });
    expect(none.kind === 'catalog' && none.catalog.items.some((w) => w.youtubeTrailerId !== undefined || w.soleJpService !== undefined)).toBe(false);
  });

  it('付与で1MiBを越えるなら付けずに通常補充（1MiB維持）', async () => {
    const filler = (id: number): Work => ({ ...work(id), overview: 'あ'.repeat(4000) });
    const fb = new TextEncoder().encode(JSON.stringify(filler(1))).length + 1;
    const k = Math.floor((MAX_CATALOG_BYTES - 15000) / fb);
    const make = (pad: number[]) => baseCatalog([
      ...Array.from({ length: k }, (_, i) => filler(10_000 + i)),
      ...pad.map((n, i) => ({ ...work(20_000 + i), overview: 'a'.repeat(n) })),
    ]);
    const zero = Array<number>(12).fill(0);
    const probe = await run(mockDiscover().discover, { base: make(zero), maxDiscover: 2 });
    expect(probe.kind).toBe('catalog');
    if (probe.kind !== 'catalog') return;
    let delta = MAX_CATALOG_BYTES - 10 - new TextEncoder().encode(probe.body).length;
    const pads = zero.map(() => {
      const n = Math.min(4000, Math.max(0, delta));
      delta -= n;
      return n;
    });
    expect(delta).toBe(0);
    const base = make(pads);
    const r = await run(mockDiscover().discover, { base, maxDiscover: 2, lookupSole: async () => 'netflix' });
    expect(r.kind).toBe('catalog');
    if (r.kind !== 'catalog') return;
    expect(new TextEncoder().encode(r.body).length).toBe(MAX_CATALOG_BYTES - 10);
    expect(r.catalog.items.some((w) => w.soleJpService !== undefined)).toBe(false);
    expect(r.added).toBe(probe.added);
  });
});

describe('refill genre（X-Catalog-Genre）', () => {
  it('ヘッダーは正の整数1個だけ、種類に合う実IDだけ', () => {
    expect(parseRefillGenre('28', 'movie')).toBe(28);
    expect(parseRefillGenre('10764', 'tv')).toBe(10764);
    expect(parseRefillGenre('10764', 'all')).toBe(10764);
    const bad: [string, Filter][] = [
      ['16', 'all'], ['16', 'anime'], ['10764', 'movie'], ['28', 'tv'], ['900000018', 'all'], ['1', 'all'],
      ['018', 'all'], ['+18', 'all'], ['18,35', 'all'], [' 18', 'all'], ['', 'all'], ['1234567', 'all'],
    ];
    for (const [v, f] of bad) expect(parseRefillGenre(v, f)).toBeNull();
    expect(parseRefillGenre(18, 'all')).toBeNull();
  });

  it('src/ui/genres.tsが送るIDはすべてサーバーでも有効（実IDのみ）', () => {
    const candidates = [...REFILL_MOVIE_GENRE_IDS, ...REFILL_TV_GENRE_IDS, 16, ...Object.values(DEMO_GENRE_IDS)];
    let sent = 0;
    for (const id of candidates) {
      const name = genreName(id);
      if (name === null) continue;
      for (const f of FILTERS) {
        const g = genreRefillId(name, f);
        if (g === null) continue;
        sent++;
        expect(parseRefillGenre(String(g), f)).toBe(g);
      }
    }
    expect(sent).toBeGreaterThan(20);
    for (const id of [...REFILL_MOVIE_GENRE_IDS, ...REFILL_TV_GENRE_IDS]) expect(genreName(id)).not.toBeNull();
  });

  it('枠と条件: 映画=movie、ドラマ=tv+18、アニメ=JPアニメ枠、all=対象媒体のみ', () => {
    expect(genreSlots('movie', 28)).toEqual([{ slot: 'movie', withGenres: [28] }]);
    expect(genreSlots('tv', 80)).toEqual([{ slot: 'tv', withGenres: [18, 80] }]);
    expect(genreSlots('tv', 18)).toEqual([{ slot: 'tv', withGenres: [18] }]);
    expect(genreSlots('anime', 35)).toEqual([{ slot: 'animeMovie', withGenres: [35] }, { slot: 'animeTv', withGenres: [35] }]);
    expect(genreSlots('anime', 10764)).toEqual([{ slot: 'animeTv', withGenres: [10764] }]);
    expect(genreSlots('all', 10764)).toEqual([{ slot: 'tv', withGenres: [10764] }]);
    expect(genreSlots('all', 28)).toEqual([{ slot: 'movie', withGenres: [28] }]);
    expect(genreSlots('movie', 10764)).toEqual([]);
    const c = initialGenreCursors('all', 10764);
    expect(c.tv).toEqual({ nextPage: 1, done: false });
    expect(c.movie.done && c.animeMovie.done && c.animeTv.done).toBe(true);
  });

  it('refillCatalogはジャンル指定時その枠だけをwithGenres付きで呼び、既存分を除いて追記', async () => {
    const m = mockDiscover({ ids: (r) => (r.page === 1 ? [5, 77] : [78]) });
    const r = await run(m.discover, { filter: 'tv', genreId: 80, cursors: initialGenreCursors('tv', 80) });
    expect(m.reqs).toHaveLength(MAX_DISCOVER_PER_REFILL);
    expect(m.reqs.map((q) => [q.slot, q.page, q.withGenres])).toEqual([['tv', 1, [18, 80]], ['tv', 2, [18, 80]], ['tv', 3, [18, 80]]]);
    expect(m.reqs.every((q) => q.japaneseAnime === undefined)).toBe(true);
    expect(r.kind).toBe('catalog');
    if (r.kind === 'catalog') {
      expect(r.catalog.items.map((w) => w.key)).toEqual(['movie:9', 'movie:3', 'tv:5', 'tv:77', 'tv:78']);
      expect(r.cursors.tv).toEqual({ nextPage: 4, done: false });
    }
    const a = mockDiscover();
    await run(a.discover, { filter: 'anime', genreId: 10764, cursors: initialGenreCursors('anime', 10764) });
    expect(a.reqs.every((q) => q.slot === 'animeTv' && q.japaneseAnime?.animationGenreId === 16 && q.withGenres?.[0] === 10764)).toBe(true);
    const bad = mockDiscover();
    expect(await run(bad.discover, { filter: 'movie', genreId: 10764 })).toMatchObject({ kind: 'error', reason: 'invalid_base', calls: 0 });
    expect(bad.reqs).toHaveLength(0);
  });
});
