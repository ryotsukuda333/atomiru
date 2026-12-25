// B映画のJP全提供元条件への移行パス（旧記録に作品がある環境だけ、実CronのDB専用枠で1ページ目から最大6ページ）。
// memory store・fake adapter・fake長期DB・偽の旧記録だけで試験し、実通信はしない。
import { describe, expect, it } from 'vitest';
import {
  B_MOVIE_STATE_KEY,
  B_MOVIE_UPGRADE_KEY,
  B_MOVIE_UPGRADE_PAGES,
  bMovieNextPage,
  isBMovieSlot,
  readBMovieKeys,
} from '../worker/b-movies';
import { CloudRefill } from '../worker/cloud-refill';
import { KEYS, createMemoryStore, type RefillSeed } from '../worker/coordinator';
import type { TmdbAdapter, TmdbRequest } from '../worker/tmdb-adapter';
import type { LibraryPort } from '../worker/library';
import type { Catalog } from '../src/domain/types';
import type { DiscoverPage } from '../worker/types';

const BASE = 'jp-2026-12-17-0123456789abcdef0123456789abcdef';
const T0 = Date.parse('2026-12-17T03:00:00Z');
const EXP = T0 + 72 * 3600e3;
const DAY = 24 * 3600e3;
const SLOT_MS = 300_000;
/** UTC 04:00（JST 13:00）。S0〜S0+6はB枠でもKV公開枠（分35）でもない。 */
const S0 = Math.floor((T0 + 3600e3) / SLOT_MS);
/** S0以降で最初の通常B枠（slot%48===46）。 */
const FIRST_B = S0 + ((46 - (S0 % 48) + 48) % 48);
const OLD = Array.from({ length: 12 }, (_, i) => ({ key: `movie:${9001 + i}`, fetchedMs: T0 - (i + 1) * DAY }));
const OLD_KEYS = OLD.map((e) => e.key);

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

function setup(opts: { readonly totalPages?: number; readonly fail?: (req: TmdbRequest) => unknown; readonly oldState?: unknown } = {}) {
  const store = createMemoryStore();
  store.transaction((tx) => {
    tx.put(KEYS.refillSeed, SEED);
    if (opts.oldState !== undefined) tx.put(B_MOVIE_STATE_KEY, opts.oldState);
  });
  const clock = { t: S0 * SLOT_MS };
  const calls: TmdbRequest[] = [];
  const adapter: TmdbAdapter = {
    execute: (async (req: TmdbRequest) => {
      calls.push(req);
      clock.t += 1500;
      const f = opts.fail?.(req);
      if (f) return f;
      if (req.kind !== 'discover') throw new Error('unexpected');
      const page: DiscoverPage = {
        mediaType: req.mediaType, page: req.page, totalPages: opts.totalPages ?? 100, totalResults: 2000, beyondLastPage: false,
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
    upsert: (entries: readonly unknown[]) => ({ inserted: entries.length, updated: 0 }),
    purge: () => 0,
    nextEnrich: () => [],
    applyEnrich: () => {},
    markChecked: () => {},
  } as unknown as LibraryPort;
  const make = () =>
    new CloudRefill({
      store,
      now: () => clock.t,
      gate: { enabled: true, verifyDate: null },
      createAdapter: () => adapter,
      readBase: async () => JSON.stringify(catalog()),
      kvGetMetadata: async () => null,
      kvPut: async () => {},
      sleep: async (ms) => {
        clock.t += ms;
      },
      probeKv: async () => 'valid',
      library,
    });
  let r = make();
  /** 実Cronの5分枠（scheduledTime付き）を1回。 */
  const at = async (slot: number) => {
    clock.t = slot * SLOT_MS + 1000;
    return r.scheduled(slot * SLOT_MS);
  };
  /** 直近の呼び出し以降のdiscover。 */
  let seen = 0;
  const fresh = () => {
    const out = calls.slice(seen);
    seen = calls.length;
    return out;
  };
  return {
    store, calls, at, fresh, clock,
    r: () => r,
    restart: () => {
      r = make();
    },
    upgrade: () => store.dump()[B_MOVIE_UPGRADE_KEY],
    nextPage: () => store.transaction((tx) => bMovieNextPage(tx)),
    keys: () => store.transaction((tx) => readBMovieKeys(tx, clock.t)),
  };
}

describe('B映画の移行パス（旧記録あり）', () => {
  it('前提: S0〜S0+6は通常B枠でも分35でもない', () => {
    for (let s = S0; s <= S0 + 6; s++) {
      expect(isBMovieSlot(s)).toBe(false);
      expect(new Date(s * SLOT_MS).getUTCMinutes()).not.toBe(35);
    }
    expect(FIRST_B).toBeGreaterThan(S0 + 7);
  });

  it('旧記録12件・nextPage1: 次の実CronのDB専用6枠で1〜6ページを1枠1回ずつ、7枠目から通常補充、旧IDは残る', async () => {
    const s = setup({ oldState: { nextPage: 1, items: OLD } });
    for (let i = 0; i < B_MOVIE_UPGRADE_PAGES; i++) {
      await s.at(S0 + i);
      const c = s.fresh();
      expect(c).toHaveLength(1);
      expect(c[0]).toMatchObject({ kind: 'discover', mediaType: 'movie', page: i + 1, bMovie: true });
    }
    expect(s.upgrade()).toEqual({ left: 0 });
    expect(s.nextPage()).toBe(7);
    const keys = s.keys();
    for (const k of OLD_KEYS) expect(keys).toContain(k);
    for (let p = 1; p <= 6; p++) expect(keys).toContain(`movie:${500 + p * 10}`);
    expect(keys).toHaveLength(24);
    // 通常カーソル・stateは移行パスで動かない。
    expect(s.store.dump()[KEYS.refillState]).toBeUndefined();

    await s.at(S0 + 6);
    const normal = s.fresh();
    expect(normal.length).toBeGreaterThan(0);
    expect(normal.every((c) => c.kind === 'discover' && c.bMovie === undefined)).toBe(true);
    expect(s.nextPage()).toBe(7);

    // 以後は通常の46/47枠だけで、続きのページから。
    await s.at(FIRST_B);
    expect(s.fresh()).toMatchObject([{ mediaType: 'movie', page: 7, bMovie: true }]);
    expect(s.upgrade()).toEqual({ left: 0 });
  });

  it('旧nextPageが1以外でも1ページ目から始める', async () => {
    const s = setup({ oldState: { nextPage: 5, items: OLD } });
    await s.at(S0);
    expect(s.fresh()).toMatchObject([{ page: 1, bMovie: true }]);
    expect(s.upgrade()).toEqual({ left: B_MOVIE_UPGRADE_PAGES - 1 });
  });

  it('終端ページ（totalPages=3）で移行パスを終え、次は1ページ目から通常枠で', async () => {
    const s = setup({ totalPages: 3, oldState: { nextPage: 1, items: OLD } });
    for (let i = 0; i < 3; i++) {
      await s.at(S0 + i);
      expect(s.fresh()).toMatchObject([{ page: i + 1, bMovie: true }]);
    }
    expect(s.upgrade()).toEqual({ left: 0 });
    expect(s.nextPage()).toBe(1);
    await s.at(S0 + 3);
    expect(s.fresh().every((c) => c.kind === 'discover' && c.bMovie === undefined)).toBe(true);
  });

  it('移行パス中もKV公開枠（UTC分35）はB映画にせず、進捗も変えない', async () => {
    const s = setup({ oldState: { nextPage: 1, items: OLD } });
    await s.at(S0);
    s.fresh();
    const kvSlot = S0 + 7;
    expect(new Date(kvSlot * SLOT_MS).getUTCMinutes()).toBe(35);
    await s.at(kvSlot);
    const c = s.fresh();
    expect(c.length).toBeGreaterThan(0);
    expect(c.every((x) => x.kind === 'discover' && x.bMovie === undefined)).toBe(true);
    expect(s.upgrade()).toEqual({ left: B_MOVIE_UPGRADE_PAGES - 1 });
    expect(s.nextPage()).toBe(2);
    // 次のDB専用枠で続き（2ページ目）。
    await s.at(kvSlot + 1);
    expect(s.fresh()).toMatchObject([{ page: 2, bMovie: true }]);
  });

  it('上流失敗（503）で移行パスを中止し、ページは飛ばさず、以後は通常枠・次の46/47枠で同じページを取り直す', async () => {
    let failOnce = true;
    const s = setup({
      oldState: { nextPage: 1, items: OLD },
      fail: (req) => {
        if (req.kind === 'discover' && req.bMovie === true && req.page === 3 && failOnce) {
          failOnce = false;
          return { ok: false, error: { kind: 'http', status: 503, message: 'x' } };
        }
        return undefined;
      },
    });
    await s.at(S0);
    await s.at(S0 + 1);
    s.fresh();
    const out = await s.at(S0 + 2);
    expect(out).toMatchObject({ kind: 'refill', reply: { status: 503 } });
    expect(s.fresh()).toMatchObject([{ page: 3, bMovie: true }]); // 再試行なし
    expect(s.upgrade()).toEqual({ left: 0 });
    expect(s.nextPage()).toBe(3);
    for (const slot of [S0 + 3, S0 + 4]) {
      await s.at(slot);
      expect(s.fresh().every((c) => c.kind === 'discover' && c.bMovie === undefined)).toBe(true);
    }
    expect(s.nextPage()).toBe(3);
    await s.at(FIRST_B);
    expect(s.fresh()).toMatchObject([{ page: 3, bMovie: true }]);
    expect(s.nextPage()).toBe(4);
    expect(s.upgrade()).toEqual({ left: 0 });
  });

  it('上流429は共有notBeforeを守り、移行パスを中止して待機後は通常枠へ', async () => {
    const retryAt = (S0 + 2) * SLOT_MS + 60_000;
    let failOnce = true;
    const s = setup({
      oldState: { nextPage: 1, items: OLD },
      fail: (req) => {
        if (req.kind === 'discover' && req.bMovie === true && req.page === 2 && failOnce) {
          failOnce = false;
          return { ok: false, error: { kind: 'rate_limited', status: 429, message: 'x', retryAt } };
        }
        return undefined;
      },
    });
    await s.at(S0);
    s.fresh();
    const out = await s.at(S0 + 1);
    expect(out).toMatchObject({ kind: 'refill', reply: { status: 429 } });
    expect(s.fresh()).toHaveLength(1);
    expect(s.store.dump()[KEYS.notBefore]).toBe(retryAt);
    expect(s.upgrade()).toEqual({ left: 0 });
    expect(s.nextPage()).toBe(2);
    // バックオフ中は上流0。
    expect(await s.at(S0 + 2)).toEqual({ kind: 'skip', reason: 'rate_limited' });
    expect(s.fresh()).toHaveLength(0);
    await s.at(S0 + 3);
    expect(s.fresh().every((c) => c.kind === 'discover' && c.bMovie === undefined)).toBe(true);
    await s.at(FIRST_B);
    expect(s.fresh()).toMatchObject([{ page: 2, bMovie: true }]);
  });

  it('再デプロイ（新しいインスタンス）でも最初からやり直さず続きから、完了後は再開しない', async () => {
    const s = setup({ oldState: { nextPage: 1, items: OLD } });
    await s.at(S0);
    await s.at(S0 + 1);
    s.fresh();
    s.restart();
    await s.at(S0 + 2);
    expect(s.fresh()).toMatchObject([{ page: 3, bMovie: true }]);
    for (let i = 3; i < B_MOVIE_UPGRADE_PAGES; i++) await s.at(S0 + i);
    s.fresh();
    expect(s.upgrade()).toEqual({ left: 0 });
    s.restart();
    await s.at(S0 + 6);
    expect(s.fresh().every((c) => c.kind === 'discover' && c.bMovie === undefined)).toBe(true);
    expect(s.upgrade()).toEqual({ left: 0 });
    expect(s.nextPage()).toBe(7);
  });

  it('送信前に断られた枠（日次上限）は進捗を変えず、上流0', async () => {
    const s = setup({ oldState: { nextPage: 1, items: OLD } });
    await s.at(S0);
    s.fresh();
    s.store.transaction((tx) => tx.put(KEYS.day('2026-12-17'), { date: '2026-12-17', total: 0, normal: 594, verify: 0 }));
    expect(await s.at(S0 + 1)).toEqual({ kind: 'skip', reason: 'budget' });
    expect(s.fresh()).toHaveLength(0);
    expect(s.upgrade()).toEqual({ left: B_MOVIE_UPGRADE_PAGES - 1 });
    expect(s.nextPage()).toBe(2);
  });
});

describe('B映画の移行パスを使わない場合', () => {
  it('記録なし・空の記録では加速せず進捗キーも書かない（従来どおり）', async () => {
    for (const oldState of [undefined, { nextPage: 1, items: [] }, { nextPage: 1, items: [{ key: 'movie:1', fetchedMs: T0 - 200 * DAY }] }]) {
      const s = setup(oldState === undefined ? {} : { oldState });
      await s.at(S0);
      expect(s.fresh().every((c) => c.kind === 'discover' && c.bMovie === undefined)).toBe(true);
      expect(s.upgrade()).toBeUndefined();
    }
  });

  it('新規導入（記録なし）で通常B枠が記録を作っても、後から移行パスは始まらない', async () => {
    const s = setup();
    await s.at(FIRST_B);
    expect(s.fresh()).toMatchObject([{ page: 1, bMovie: true }]);
    expect(s.keys().length).toBeGreaterThan(0);
    expect(s.upgrade()).toEqual({ left: 0 });
    await s.at(FIRST_B + 2);
    expect(s.fresh().every((c) => c.kind === 'discover' && c.bMovie === undefined)).toBe(true);
  });

  it('handle直接の合成枠（cronSlot指定）・手動・枠時刻なしのscheduledでは旧記録があっても加速しない', async () => {
    const s = setup({ oldState: { nextPage: 1, items: OLD } });
    s.clock.t = S0 * SLOT_MS + 1000;
    await s.r().handle(BASE, 'all', null, { cron: true, dbOnly: true, cronSlot: S0, maxDiscover: 1 });
    expect(s.fresh().every((c) => c.kind === 'discover' && c.bMovie === undefined)).toBe(true);
    expect(s.upgrade()).toBeUndefined();

    s.clock.t += 10 * 60_000;
    await s.r().handle(BASE, 'all');
    expect(s.fresh().every((c) => c.kind === 'discover' && c.bMovie === undefined)).toBe(true);
    expect(s.upgrade()).toBeUndefined();

    s.clock.t += 10 * 60_000;
    await s.r().scheduled();
    expect(s.fresh().every((c) => c.kind === 'discover' && c.bMovie === undefined)).toBe(true);
    expect(s.upgrade()).toBeUndefined();
    expect(s.nextPage()).toBe(1);
    expect(s.keys()).toEqual(OLD_KEYS);
  });
});
