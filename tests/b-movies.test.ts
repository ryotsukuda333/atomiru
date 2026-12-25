// 日本のB映画枠（keyword 11034。provider指定なし・JPのflatrate|free|ads|rent|buy）。memory store・fake adapter・fake長期DBだけで試験し、実通信はしない。
import { describe, expect, it } from 'vitest';
import {
  B_MOVIE_MAX,
  B_MOVIE_STATE_KEY,
  B_MOVIE_TTL_MS,
  bMovieNextPage,
  isBMovieSlot,
  readBMovieKeys,
  recordBMovies,
} from '../worker/b-movies';
import { CloudRefill, REFILL_LAST_SLOT_KEY, type RefillState } from '../worker/cloud-refill';
import { KEYS, createMemoryStore, type RefillSeed } from '../worker/coordinator';
import { TmdbRequestError, buildTmdbUrl, type TmdbAdapter, type TmdbRequest } from '../worker/tmdb-adapter';
import type { LibraryPort } from '../worker/library';
import type { Catalog, Work } from '../src/domain/types';
import type { DiscoverPage } from '../worker/types';

const BASE = 'jp-2026-12-17-0123456789abcdef0123456789abcdef';
const T0 = Date.parse('2026-12-17T03:00:00Z');
const EXP = T0 + 72 * 3600e3;
const DAY = 24 * 3600e3;

describe('tmdb-adapter bMovie', () => {
  it('映画のdiscoverのB映画だけwith_keywords=11034・provider指定なし・JPの全視聴形態', () => {
    const u = buildTmdbUrl({ kind: 'discover', mediaType: 'movie', providerIds: [8, 9], page: 3, bMovie: true });
    expect(u.pathname).toBe('/3/discover/movie');
    expect(u.searchParams.get('with_keywords')).toBe('11034');
    expect(u.searchParams.has('with_watch_providers')).toBe(false);
    expect(u.searchParams.get('watch_region')).toBe('JP');
    expect(u.searchParams.get('language')).toBe('ja-JP');
    expect(u.searchParams.get('include_adult')).toBe('false');
    expect(u.searchParams.get('with_watch_monetization_types')).toBe('flatrate|free|ads|rent|buy');
    expect(u.searchParams.get('page')).toBe('3');
    expect(u.searchParams.get('sort_by')).toBe('popularity.desc');
    expect(u.searchParams.has('with_genres')).toBe(false);
    expect(u.searchParams.has('with_origin_country')).toBe(false);
  });

  it('通常のdiscover（映画・TV・アニメ・ジャンル指定）は従来どおりJP定額+provider条件のまま', () => {
    const reqs: [TmdbRequest, string][] = [
      [{ kind: 'discover', mediaType: 'movie', providerIds: [8], page: 1 }, '8'],
      [{ kind: 'discover', mediaType: 'tv', providerIds: [8, 9], page: 2 }, '8|9'],
      [{ kind: 'discover', mediaType: 'movie', providerIds: [8, 9], page: 1, japaneseAnime: { animationGenreId: 16 } }, '8|9'],
      [{ kind: 'discover', mediaType: 'tv', providerIds: [8], page: 4, withGenres: [27] }, '8'],
    ];
    for (const [req, providers] of reqs) {
      const p = buildTmdbUrl(req).searchParams;
      expect(p.has('with_keywords')).toBe(false);
      expect(p.get('with_watch_monetization_types')).toBe('flatrate');
      expect(p.get('with_watch_providers')).toBe(providers);
      expect(p.get('watch_region')).toBe('JP');
      expect(p.get('language')).toBe('ja-JP');
      expect(p.get('include_adult')).toBe('false');
    }
  });

  it('TVや不正値のbMovieは送信前に拒否', () => {
    expect(() => buildTmdbUrl({ kind: 'discover', mediaType: 'tv', providerIds: [8], page: 1, bMovie: true })).toThrow(TmdbRequestError);
    expect(() =>
      buildTmdbUrl({ kind: 'discover', mediaType: 'movie', providerIds: [8], page: 1, bMovie: false as unknown as true }),
    ).toThrow(TmdbRequestError);
  });
});

describe('b-movies record', () => {
  it('movie:idだけ・150日以内・新しい順で返し、読取りでは延長も書込みもしない', () => {
    const store = createMemoryStore();
    const now = T0 + 200 * DAY;
    store.transaction((tx) =>
      tx.put(B_MOVIE_STATE_KEY, {
        nextPage: 7,
        items: [
          { key: 'movie:1', fetchedMs: now - 10 * DAY },
          { key: 'movie:2', fetchedMs: now - B_MOVIE_TTL_MS }, // 期限ちょうど=期限切れ
          { key: 'tv:3', fetchedMs: now - DAY },
          { key: 'movie:4', fetchedMs: now - DAY },
          { key: 'movie:5', fetchedMs: now + DAY }, // 未来は不正
          { key: 'movie:1', fetchedMs: now - 20 * DAY },
        ],
      }),
    );
    const before = JSON.stringify(store.dump());
    expect(store.transaction((tx) => readBMovieKeys(tx, now))).toEqual(['movie:4', 'movie:1']);
    expect(JSON.stringify(store.dump())).toBe(before);
    expect(store.transaction((tx) => bMovieNextPage(tx))).toBe(7);
  });

  it('記録は最大2000件、期限切れは復活させず、終端・上限越えで1ページ目へ戻る', () => {
    const store = createMemoryStore();
    const now = T0;
    const keys = Array.from({ length: B_MOVIE_MAX + 5 }, (_, i) => `movie:${i + 1}`);
    store.transaction((tx) => recordBMovies(tx, now, [...keys, 'tv:9', 'bad'], now - 1000, { nextPage: 2, done: false }));
    expect(store.transaction((tx) => readBMovieKeys(tx, now))).toHaveLength(B_MOVIE_MAX);
    expect(store.transaction((tx) => bMovieNextPage(tx))).toBe(2);
    store.transaction((tx) => recordBMovies(tx, now, [], now, { nextPage: 9, done: true }));
    expect(store.transaction((tx) => bMovieNextPage(tx))).toBe(1);
    store.transaction((tx) => recordBMovies(tx, now, [], now, { nextPage: 501, done: false }));
    expect(store.transaction((tx) => bMovieNextPage(tx))).toBe(1);
    // 150日後には全て消え、古い取得時刻での再記録でも延長しない。
    const later = now + B_MOVIE_TTL_MS;
    store.transaction((tx) => recordBMovies(tx, later, ['movie:1'], now - 1, { nextPage: 1, done: false }));
    expect(store.transaction((tx) => readBMovieKeys(tx, later))).toEqual([]);
  });

  it('枠はcronSlot%48が46・47だけ', () => {
    expect(isBMovieSlot(46)).toBe(true);
    expect(isBMovieSlot(47)).toBe(true);
    expect(isBMovieSlot(94)).toBe(true);
    expect(isBMovieSlot(95)).toBe(true);
    for (const s of [0, 2, 14, 45, 48, 93, 96]) expect(isBMovieSlot(s)).toBe(false);
    expect(isBMovieSlot(-2)).toBe(false);
    expect(isBMovieSlot(46.5)).toBe(false);
    expect(isBMovieSlot(undefined)).toBe(false);
  });

  it('1日（JST）の288枠でちょうど12枠・連続2枠×6組・JST 4の倍数時の50/55分・UTC分35なし', () => {
    for (const dayStart of [Date.parse('2026-12-16T15:00:00Z'), Date.parse('2027-03-01T15:00:00Z')]) {
      const first = dayStart / 300_000;
      expect(Number.isInteger(first)).toBe(true);
      const hits: number[] = [];
      for (let s = first; s < first + 288; s++) if (isBMovieSlot(s)) hits.push(s);
      expect(hits).toHaveLength(12);
      const groups: number[][] = [];
      for (const s of hits) {
        const g = groups[groups.length - 1];
        if (g !== undefined && g[g.length - 1] === s - 1) g.push(s);
        else groups.push([s]);
      }
      expect(groups).toHaveLength(6);
      for (const g of groups) expect(g).toHaveLength(2);
      const jst = hits.map((s) => new Date(s * 300_000 + 9 * 3600e3));
      expect(jst.map((d) => `${d.getUTCHours()}:${d.getUTCMinutes()}`)).toEqual(
        [0, 4, 8, 12, 16, 20].flatMap((h) => [`${h}:50`, `${h}:55`]),
      );
      expect(hits.some((s) => new Date(s * 300_000).getUTCMinutes() === 35)).toBe(false);
      // 組の間の通常枠数はすべて偶数（映画/TV交互の偶奇が組ごとに保たれる）。
      for (let i = 1; i < groups.length; i++) expect((groups[i]![0]! - groups[i - 1]![1]! - 1) % 2).toBe(0);
    }
  });
});

function catalog(): Catalog {
  return {
    schemaVersion: 1, version: BASE, jobDateJst: '2026-12-17', region: 'JP', language: 'ja-JP',
    providerIds: { movie: [8, 9], tv: [8] },
    sourceFetchedAt: new Date(T0).toISOString(), publishPreparedAt: new Date(T0 + 1000).toISOString(),
    freshUntil: new Date(T0 + DAY).toISOString(), expiresAt: new Date(EXP).toISOString(),
    imageConfig: null, items: [],
  };
}
const SEED: RefillSeed = {
  version: BASE, animationGenreId: 16, expiresAtMs: EXP,
  cursors: { movie: { nextPage: 4, done: false }, tv: { nextPage: 4, done: false }, animeMovie: { nextPage: 3, done: false }, animeTv: { nextPage: 3, done: false } },
};

function setup(fail?: (req: TmdbRequest) => unknown) {
  const store = createMemoryStore();
  store.transaction((tx) => tx.put(KEYS.refillSeed, SEED));
  let clock = T0 + 3600e3;
  const calls: TmdbRequest[] = [];
  const upserts: Work[][] = [];
  const adapter: TmdbAdapter = {
    execute: (async (req: TmdbRequest) => {
      calls.push(req);
      clock += 1500;
      const f = fail?.(req);
      if (f) return f;
      if (req.kind !== 'discover') throw new Error('unexpected');
      const page: DiscoverPage = {
        mediaType: req.mediaType, page: req.page, totalPages: req.page, totalResults: 2, beyondLastPage: false,
        results: [0, 1].map((i) => ({
          mediaType: req.mediaType, id: 500 + req.page * 10 + i, title: 'B', originalTitle: null, overview: 'x',
          posterPath: '/p.jpg', date: '1990-01-01', genreIds: [27], originCountries: ['JP'], adult: false, voteAverage: 6, voteCount: 20,
        })),
      };
      return { ok: true, value: page };
    }) as TmdbAdapter['execute'],
  };
  const library = {
    syncCatalog: () => {},
    upsert: (entries: readonly { work: Work }[]) => {
      upserts.push(entries.map((e) => e.work));
      return { inserted: entries.length, updated: 0 };
    },
    purge: () => 0,
    nextEnrich: () => [],
    applyEnrich: () => {},
    markChecked: () => {},
  } as unknown as LibraryPort;
  const r = new CloudRefill({
    store,
    now: () => clock,
    gate: { enabled: true, verifyDate: null },
    createAdapter: () => adapter,
    readBase: async () => JSON.stringify(catalog()),
    kvGetMetadata: async () => null,
    kvPut: async () => {
      throw new Error('kv must not be written');
    },
    sleep: async (ms) => {
      clock += ms;
    },
    library,
  });
  return { store, r, calls, upserts, now: () => clock };
}

describe('CloudRefill B映画枠', () => {
  it('DB専用のslot%48===46/47は映画1ページだけB条件で取り、通常カーソル・stateは動かさず記録だけ進める', async () => {
    const s = setup();
    s.store.transaction((tx) => tx.put(B_MOVIE_STATE_KEY, { nextPage: 3, items: [] }));
    const before = s.store.dump();
    const out = await s.r.handle(BASE, 'all', null, { cron: true, dbOnly: true, cronSlot: 94, maxDiscover: 2 });
    expect(out.status).toBe(204);
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]).toMatchObject({ kind: 'discover', mediaType: 'movie', providerIds: [8, 9], page: 3, bMovie: true });
    const d = s.store.dump();
    expect(d[KEYS.refillState]).toBe(before[KEYS.refillState]);
    for (const slot of ['movie', 'tv', 'animeMovie', 'animeTv'] as const) expect(d[KEYS.cursor(slot)]).toBeUndefined();
    expect(d[KEYS.day('2026-12-17')]).toMatchObject({ normal: 1, total: 1 });
    expect(s.upserts.flat().map((w) => w.key).sort()).toEqual(['movie:530', 'movie:531']);
    expect(s.store.transaction((tx) => readBMovieKeys(tx, s.now())).sort()).toEqual(['movie:530', 'movie:531']);
    // totalPages=3の終端なので次は1ページ目から。
    expect(s.store.transaction((tx) => bMovieNextPage(tx))).toBe(1);
  });

  it('他の枠・KV公開枠では従来どおりでB条件を付けない', async () => {
    const s = setup();
    // 旧方式の枠（slot%12===2）や組の直前・直後も通常補充。
    for (const cronSlot of [14, 45, 48]) {
      const s = setup();
      await s.r.handle(BASE, 'all', null, { cron: true, dbOnly: true, cronSlot, maxDiscover: 1 });
      expect(s.calls.length).toBeGreaterThan(0);
      expect(s.calls.every((c) => c.kind === 'discover' && c.bMovie === undefined)).toBe(true);
      expect(s.store.dump()[B_MOVIE_STATE_KEY]).toBeUndefined();
    }
    const k = setup();
    await k.r.handle(BASE, 'all', null, { cron: true, dbOnly: false, cronSlot: 46, maxDiscover: 1 });
    expect(k.calls.every((c) => c.kind === 'discover' && c.bMovie === undefined)).toBe(true);
    expect((k.store.dump()[KEYS.refillState] as RefillState | undefined)?.version).toBe(`${BASE}.r1`);
    expect(k.store.dump()[B_MOVIE_STATE_KEY]).toBeUndefined();
  });

  it('上流429は共有notBeforeへ、ページは進めず再試行しない', async () => {
    const retryAt = T0 + 10 * 3600e3;
    const s = setup(() => ({ ok: false, error: { kind: 'rate_limited', status: 429, message: 'x', retryAt } }));
    const out = await s.r.handle(BASE, 'all', null, { cron: true, dbOnly: true, cronSlot: 47 });
    expect(out.status).toBe(429);
    expect(s.calls).toHaveLength(1);
    expect(s.store.dump()[KEYS.notBefore]).toBe(retryAt);
    expect(s.store.transaction((tx) => bMovieNextPage(tx))).toBe(1);
    expect(s.store.transaction((tx) => readBMovieKeys(tx, s.now()))).toEqual([]);
  });

  it('scheduled経由でもslot%48===46/47のDB専用枠はB映画', async () => {
    // T0以降で最初の slot%48===46（UTC 07:50 = JST 16:50。分35ではない）を直接計算する（ループなし）。
    const start = Math.floor((T0 + 3600e3) / 300_000);
    const first = start + ((46 - (start % 48) + 48) % 48);
    for (const slot of [first, first + 1]) {
      expect(isBMovieSlot(slot)).toBe(true);
      expect(new Date(slot * 300_000).getUTCMinutes()).not.toBe(35);
      const s = setup();
      const r = new CloudRefill({
        ...(s.r as unknown as { deps: ConstructorParameters<typeof CloudRefill>[0] }).deps,
        probeKv: async () => 'valid',
        now: () => slot * 300_000 + 1000,
      });
      s.store.transaction((tx) => tx.delete(REFILL_LAST_SLOT_KEY));
      await r.scheduled(slot * 300_000);
      expect(s.calls).toHaveLength(1);
      expect(s.calls[0]).toMatchObject({ mediaType: 'movie', bMovie: true });
    }
  });
});
