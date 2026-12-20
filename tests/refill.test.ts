import { describe, expect, it } from 'vitest';
import {
  INITIAL_REFILL_CURSORS,
  MAX_DISCOVER_PER_REFILL,
  compareRequestedVersion,
  nextRefillVersion,
  parseRefillVersion,
  refillCatalog,
  type RefillDiscoverOutcome,
  type RefillDiscoverRequest,
} from '../worker/refill';
import type { Catalog, Work } from '../src/domain/types';
import { MAX_ITEMS, parseCatalogJson } from '../src/domain/validate';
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
