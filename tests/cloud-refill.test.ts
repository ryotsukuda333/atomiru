// Cloudflare版refill（DO内ロジック）。memory store・fake adapter・fake KVだけで試験し、実通信はしない。
import { describe, expect, it } from 'vitest';
import { CloudRefill, purgeExpiredRefill, type RefillState } from '../worker/cloud-refill';
import { KEYS, NORMAL_JOB_LIMIT, createMemoryStore, type RefillSeed } from '../worker/coordinator';
import type { TmdbAdapter, TmdbRequest } from '../worker/tmdb-adapter';
import type { Catalog, Work } from '../src/domain/types';
import type { DiscoverPage } from '../worker/types';

const BASE = 'jp-2026-12-17-0123456789abcdef0123456789abcdef';
const T0 = Date.parse('2026-12-17T03:00:00Z');
const EXP = T0 + 72 * 3600e3;

function work(id: number): Work {
  return {
    key: `movie:${id}`, id, mediaType: 'movie', title: `作品${id}`, overview: '', posterPath: null,
    year: 2020, genreIds: [18], isJapaneseAnime: false, voteAverage: 7.5, voteCount: 10,
  };
}
function catalog(version = BASE): Catalog {
  return {
    schemaVersion: 1, version, jobDateJst: '2026-12-17', region: 'JP', language: 'ja-JP',
    providerIds: { movie: [8], tv: [8] },
    sourceFetchedAt: new Date(T0).toISOString(), publishPreparedAt: new Date(T0 + 1000).toISOString(),
    freshUntil: new Date(T0 + 24 * 3600e3).toISOString(), expiresAt: new Date(EXP).toISOString(),
    imageConfig: null, items: [work(1), work(2)],
  };
}
const SEED: RefillSeed = {
  version: BASE, animationGenreId: 16, expiresAtMs: EXP,
  cursors: { movie: { nextPage: 4, done: false }, tv: { nextPage: 4, done: false }, animeMovie: { nextPage: 3, done: false }, animeTv: { nextPage: 3, done: false } },
};

function setup(opts: { enabled?: boolean; now?: number; fail?: (n: number) => unknown; kvBody?: string | null } = {}) {
  const store = createMemoryStore();
  store.transaction((tx) => tx.put(KEYS.refillSeed, SEED));
  let clock = opts.now ?? T0 + 3600e3;
  const calls: TmdbRequest[] = [];
  const adapter: TmdbAdapter = {
    execute: (async (req: TmdbRequest) => {
      calls.push(req);
      clock += 1500;
      const f = opts.fail?.(calls.length);
      if (f) return f;
      if (req.kind !== 'discover') throw new Error('unexpected');
      const page: DiscoverPage = {
        mediaType: req.mediaType, page: req.page, totalPages: 50, totalResults: 100, beyondLastPage: false,
        results: [0, 1].map((i) => ({
          mediaType: req.mediaType, id: 1000 * calls.length + req.page * 10 + i, title: 't', originalTitle: null, overview: 'x',
          posterPath: '/p.jpg', date: '2020-01-01', genreIds: req.japaneseAnime ? [16] : [18],
          originCountries: req.japaneseAnime ? ['JP'] : ['US'], adult: false, voteAverage: 8, voteCount: 50,
        })),
      };
      return { ok: true, value: page };
    }) as TmdbAdapter['execute'],
  };
  const kvBody = opts.kvBody === undefined ? JSON.stringify(catalog()) : opts.kvBody;
  const kvMeta = { schemaVersion: 1, version: BASE, jobDateJst: '2026-12-17', region: 'JP', sourceFetchedAt: catalog().sourceFetchedAt, freshUntil: catalog().freshUntil, expiresAt: catalog().expiresAt, byteLength: 10 };
  const puts: { key: string; value: string; options: { expiration: number; metadata: { version: string } } }[] = [];
  let readBases = 0;
  const r = new CloudRefill({
    store,
    now: () => clock,
    gate: { enabled: opts.enabled ?? true, verifyDate: null },
    createAdapter: () => adapter,
    readBase: async () => {
      readBases++;
      return kvBody;
    },
    kvGetMetadata: async () => (puts.length ? puts[puts.length - 1]!.options.metadata : kvMeta),
    kvPut: async (key, value, options) => {
      puts.push({ key, value, options });
    },
    sleep: async (ms) => {
      clock += ms;
    },
  });
  return { store, r, calls, puts, setClock: (t: number) => (clock = t), reads: () => readBases };
}

describe('CloudRefill', () => {
  it('予約してから最大3 Discover、累積版を保存しKVにも同じ期限で反映、cursor:*を進める', async () => {
    const s = setup();
    const out = await s.r.handle(BASE, 'all');
    expect(out.status).toBe(200);
    expect(s.calls).toHaveLength(3);
    expect(s.calls.every((c) => c.kind === 'discover')).toBe(true);
    const cat = JSON.parse(out.body!) as Catalog;
    expect(cat.version).toBe(`${BASE}.r1`);
    expect(cat.expiresAt).toBe(catalog().expiresAt);
    const d = s.store.dump();
    expect(d[KEYS.day('2026-12-17')]).toMatchObject({ normal: 3, total: 3 });
    expect((d[KEYS.refillState] as RefillState).version).toBe(`${BASE}.r1`);
    expect(d[KEYS.cursor('movie')]).toEqual({ nextPage: 5 });
    expect(s.puts).toHaveLength(1);
    expect(s.puts[0]!.options.expiration).toBe(Math.floor(EXP / 1000));
    expect(s.puts[0]!.options.metadata.version).toBe(`${BASE}.r1`);
  });

  it('同一versionの同時要求は1回に合流し、behind要求は上流なしで最新を返す', async () => {
    const s = setup();
    const [a, b, c] = await Promise.all([s.r.handle(BASE, 'all'), s.r.handle(BASE, 'movie'), s.r.handle(BASE, 'all')]);
    expect(a).toBe(b);
    expect(a).toBe(c);
    expect(s.calls).toHaveLength(3);
    const again = await s.r.handle(BASE, 'all'); // 他ユーザーの古い版
    expect(again.status).toBe(200);
    expect(JSON.parse(again.body!).version).toBe(`${BASE}.r1`);
    expect(s.calls).toHaveLength(3);
    const next = await s.r.handle(`${BASE}.r1`, 'all');
    expect(JSON.parse(next.body!).version).toBe(`${BASE}.r2`);
    expect(s.calls).toHaveLength(6);
  });

  it('異なる系列・先のrevisionは409', async () => {
    const s = setup();
    expect((await s.r.handle(`${BASE}.r5`, 'all')).status).toBe(409);
    expect((await s.r.handle('jp-2026-12-16-0123456789abcdef0123456789abcdef', 'all')).status).toBe(409);
    expect(s.calls).toHaveLength(0);
  });

  it('不正なversion/filterは400、上流無効は503で0回', async () => {
    const s = setup();
    expect((await s.r.handle('x', 'all')).status).toBe(400);
    expect((await s.r.handle(BASE, 'bogus' as never)).status).toBe(400);
    const d = setup({ enabled: false });
    expect((await d.r.handle(BASE, 'all')).status).toBe(503);
    expect(d.calls).toHaveLength(0);
  });

  it('日次上限18はbootstrapと共有、上限で0回・429', async () => {
    const s = setup();
    s.store.transaction((tx) => tx.put(KEYS.day('2026-12-17'), { date: '2026-12-17', total: NORMAL_JOB_LIMIT - 1, normal: NORMAL_JOB_LIMIT - 1, verify: 0 }));
    const out = await s.r.handle(BASE, 'all');
    expect(s.calls).toHaveLength(1);
    expect(out.status).toBe(200);
    expect(s.store.dump()[KEYS.day('2026-12-17')]).toMatchObject({ normal: NORMAL_JOB_LIMIT });
    const out2 = await s.r.handle(`${BASE}.r1`, 'all');
    expect(out2.status).toBe(429);
    expect(s.calls).toHaveLength(1);
  });

  it('429は共有notBeforeを設定し再試行しない', async () => {
    const s = setup({ fail: () => ({ ok: false, error: { kind: 'rate_limited', retryAt: T0 + 7200e3 } }) });
    const out = await s.r.handle(BASE, 'all');
    expect(out.status).toBe(429);
    expect(out.retryAfterSec).toBeGreaterThan(0);
    expect(s.calls).toHaveLength(1);
    expect(s.store.dump()[KEYS.notBefore]).toBe(T0 + 7200e3);
    expect((await s.r.handle(BASE, 'all')).status).toBe(429);
    expect(s.calls).toHaveLength(1);
  });

  it('上流失敗は再試行せず503。予約は返さない', async () => {
    const s = setup({ fail: () => ({ ok: false, error: { kind: 'server' } }) });
    const out = await s.r.handle(BASE, 'all');
    expect(out.status).toBe(503);
    expect(s.calls).toHaveLength(1);
    expect(s.store.dump()[KEYS.day('2026-12-17')]).toMatchObject({ normal: 1, total: 1 });
  });

  it('通常ジョブ実行中はrefillしない（cursor競合回避）', async () => {
    const s = setup();
    s.store.transaction((tx) => tx.put(KEYS.job('2026-12-17', 'normal'), { status: 'active' }));
    const out = await s.r.handle(BASE, 'all');
    expect(out.status).toBe(503);
    expect(s.calls).toHaveLength(0);
  });

  it('KVに有効版が無ければ503 preparing、seedが無ければ旧ID推測なしで503', async () => {
    const a = setup({ kvBody: null });
    expect(await a.r.handle(BASE, 'all')).toMatchObject({ status: 503, error: 'catalog_preparing' });
    const b = setup();
    b.store.transaction((tx) => tx.delete(KEYS.refillSeed));
    expect((await b.r.handle(BASE, 'all')).status).toBe(503);
    expect(a.calls.length + b.calls.length).toBe(0);
  });

  it('期限を越えた種・累積版は消える', async () => {
    const s = setup();
    await s.r.handle(BASE, 'all');
    s.store.transaction((tx) => purgeExpiredRefill(tx, EXP));
    const d = s.store.dump();
    expect(d[KEYS.refillSeed]).toBeUndefined();
    expect(d[KEYS.refillState]).toBeUndefined();
  });
});
