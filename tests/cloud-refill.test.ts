// Cloudflare版refill（DO内ロジック）。memory store・fake adapter・fake KVだけで試験し、実通信はしない。
import { describe, expect, it } from 'vitest';
import {
  CloudRefill,
  GENRE_CURSOR_PREFIX,
  INITIAL_JOB_RESERVE_NORMAL,
  CRON_DISCOVER_PER_SLOT,
  MANUAL_DAILY_LIMIT,
  MANUAL_RESERVE_NORMAL,
  REFILL_LAST_SLOT_KEY,
  genreCursorKey,
  manualDayKey,
  jstHour,
  nextRefillExpiry,
  probeCatalogKv,
  purgeExpiredRefill,
  scheduledReserve,
  type GenreCursorRecord,
  type KvProbe,
  type RefillState,
} from '../worker/cloud-refill';
import { KEYS, NORMAL_DAILY_LIMIT, NORMAL_JOB_LIMIT, createMemoryStore, type RefillSeed } from '../worker/coordinator';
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
function catalog(version = BASE, providerIds: Catalog['providerIds'] = { movie: [8], tv: [8] }): Catalog {
  return {
    schemaVersion: 1, version, jobDateJst: '2026-12-17', region: 'JP', language: 'ja-JP',
    providerIds,
    sourceFetchedAt: new Date(T0).toISOString(), publishPreparedAt: new Date(T0 + 1000).toISOString(),
    freshUntil: new Date(T0 + 24 * 3600e3).toISOString(), expiresAt: new Date(EXP).toISOString(),
    imageConfig: null, items: [work(1), work(2)],
  };
}
const SEED: RefillSeed = {
  version: BASE, animationGenreId: 16, expiresAtMs: EXP,
  cursors: { movie: { nextPage: 4, done: false }, tv: { nextPage: 4, done: false }, animeMovie: { nextPage: 3, done: false }, animeTv: { nextPage: 3, done: false } },
};

type WpEntries = readonly { readonly id: number; readonly name: string | null }[];
/** 複合照会（watch/providers+videos）の擬似応答（既定はNetflixだけ・予告なし）。 */
function wpOk(
  req: Extract<TmdbRequest, { kind: 'providersAndTrailer' }>,
  entries: WpEntries | null = [{ id: 8, name: 'Netflix' }],
  youtubeTrailerId: string | null = null,
) {
  const watchProviders =
    entries === null ? null : { mediaType: req.mediaType, id: req.id, jpFlatrateProviderIds: entries.map((e) => e.id), jpFlatrateProviders: entries };
  return { ok: true, value: { mediaType: req.mediaType, id: req.id, watchProviders, youtubeTrailerId } };
}

function setup(
  opts: {
    enabled?: boolean;
    now?: number;
    fail?: (n: number) => unknown;
    kvBody?: string | null;
    probe?: KvProbe | 'throw';
    wp?: (req: Extract<TmdbRequest, { kind: 'providersAndTrailer' }>) => unknown;
  } = {},
) {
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
      if (req.kind === 'providersAndTrailer') return opts.wp ? opts.wp(req) : wpOk(req);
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
    probeKv: async () => {
      const p = opts.probe ?? 'valid';
      if (p === 'throw') throw new Error('kv down');
      return p;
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

  it('複数社カタログは格納済みprovider全てをDiscoverにOR指定（旧単一IDはその1つ）', async () => {
    const s = setup({ kvBody: JSON.stringify(catalog(BASE, { movie: [8, 9, 84], tv: [15, 1860] })) });
    const out = await s.r.handle(BASE, 'all');
    expect(out.status).toBe(200);
    const disc = s.calls.filter((c): c is Extract<TmdbRequest, { kind: 'discover' }> => c.kind === 'discover');
    expect(disc.map((c) => [c.mediaType, c.providerIds])).toEqual([
      ['movie', [8, 9, 84]],
      ['tv', [15, 1860]],
      ['movie', [8, 9, 84]],
    ]);
    expect(JSON.parse(out.body!).providerIds).toEqual({ movie: [8, 9, 84], tv: [15, 1860] });
    const legacy = setup();
    await legacy.r.handle(BASE, 'all');
    expect(legacy.calls.every((c) => c.kind === 'discover' && c.providerIds?.join('|') === '8')).toBe(true);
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

  it('通常枠は全ユーザー共通で600/JST日（Cron 288×2+初回18+手動6）、上限で0回・429', async () => {
    expect(NORMAL_DAILY_LIMIT).toBe(600);
    expect(NORMAL_DAILY_LIMIT).toBe(288 * CRON_DISCOVER_PER_SLOT + NORMAL_JOB_LIMIT + MANUAL_DAILY_LIMIT);
    expect(NORMAL_JOB_LIMIT).toBe(18);
    const s = setup();
    s.store.transaction((tx) => tx.put(KEYS.day('2026-12-17'), { date: '2026-12-17', total: NORMAL_DAILY_LIMIT - 1, normal: NORMAL_DAILY_LIMIT - 1, verify: 0 }));
    const out = await s.r.handle(BASE, 'all');
    expect(s.calls).toHaveLength(1);
    expect(out.status).toBe(200);
    expect(s.store.dump()[KEYS.day('2026-12-17')]).toMatchObject({ normal: NORMAL_DAILY_LIMIT });
    const out2 = await s.r.handle(`${BASE}.r1`, 'all');
    expect(out2).toMatchObject({ status: 429, error: 'daily_limit' });
    expect(s.calls).toHaveLength(1);
  });

  it('旧18枠を超えても90までは補充でき、旧sole記録はnormalに含めたまま数える', async () => {
    const s = setup();
    s.store.transaction((tx) => tx.put(KEYS.day('2026-12-17'), { date: '2026-12-17', total: 30, normal: 30, verify: 0, sole: 3 }));
    expect((await s.r.handle(BASE, 'all')).status).toBe(200);
    expect(s.calls).toHaveLength(3);
    expect(s.store.dump()[KEYS.day('2026-12-17')]).toEqual({ date: '2026-12-17', total: 33, normal: 33, verify: 0, sole: 3 });
  });

  it('カタログ満杯なら上流・予算を使わず204', async () => {
    const full = { ...catalog(), items: Array.from({ length: 1000 }, (_, i) => work(i + 1)) };
    const s = setup({ kvBody: JSON.stringify(full) });
    expect(await s.r.handle(BASE, 'all')).toEqual({ status: 204 });
    expect(await s.r.scheduled()).toEqual({ kind: 'skip', reason: 'catalog_full' });
    expect(s.calls).toHaveLength(0);
    expect(s.store.dump()[KEYS.day('2026-12-17')]).toBeUndefined();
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

  it('ジャンル指定: 通常カーソルを動かさず版系列+種類+genre別カーソルで続け、共通の累積版に追記', async () => {
    const s = setup();
    const a = await s.r.handle(BASE, 'tv', 80);
    expect(a.status).toBe(200);
    expect(s.calls.map((c) => c.kind === 'discover' && [c.mediaType, c.page, c.withGenres, c.japaneseAnime])).toEqual([
      ['tv', 1, [18, 80], undefined], ['tv', 2, [18, 80], undefined], ['tv', 3, [18, 80], undefined],
    ]);
    let d = s.store.dump();
    expect((d[KEYS.refillState] as RefillState).version).toBe(`${BASE}.r1`);
    expect((d[KEYS.refillState] as RefillState).cursors).toEqual(SEED.cursors);
    expect(d[KEYS.cursor('tv')]).toBeUndefined();
    const g = d[genreCursorKey(BASE, 'tv', 80)] as GenreCursorRecord;
    expect(g).toMatchObject({ base: BASE, filter: 'tv', genreId: 80, expiresAtMs: EXP });
    expect(g.cursors.tv).toEqual({ nextPage: 4, done: false });
    expect(d[KEYS.day('2026-12-17')]).toMatchObject({ normal: 3, total: 3 });
    expect(s.puts.at(-1)!.options.metadata.version).toBe(`${BASE}.r1`);

    // 同じジャンルは続きから、通常要求は通常カーソル（seed）から、どちらも同じ系列に追記。
    const b = await s.r.handle(`${BASE}.r1`, 'tv', 80);
    expect(JSON.parse(b.body!).version).toBe(`${BASE}.r2`);
    expect(s.calls.slice(3).map((c) => c.kind === 'discover' && c.page)).toEqual([4, 5, 6]);
    // 手動は全ユーザー合計6回/JST日まで（Cron分を食い尽くさない）。
    expect(await s.r.handle(`${BASE}.r2`, 'tv')).toMatchObject({ status: 429, error: 'daily_limit' });
    expect(s.calls).toHaveLength(6);
    s.store.transaction((tx) => tx.delete(manualDayKey('2026-12-17')));
    const c = await s.r.handle(`${BASE}.r2`, 'tv');
    const cat = JSON.parse(c.body!) as Catalog;
    expect(cat.version).toBe(`${BASE}.r3`);
    expect(cat.items.slice(0, 2).map((w) => w.key)).toEqual(['movie:1', 'movie:2']);
    expect(new Set(cat.items.map((w) => w.key)).size).toBe(cat.items.length);
    const normal = s.calls.slice(6).map((c2) => c2.kind === 'discover' && [c2.mediaType, c2.page, c2.withGenres, !!c2.japaneseAnime]);
    expect(normal).toEqual([['tv', 4, undefined, false], ['tv', 3, undefined, true], ['tv', 5, undefined, false]]);
    d = s.store.dump();
    expect(d[KEYS.cursor('tv')]).toEqual({ nextPage: 6 });
    expect((d[genreCursorKey(BASE, 'tv', 80)] as GenreCursorRecord).cursors.tv.nextPage).toBe(7);
  });

  it('ジャンル指定: 対象媒体だけ（allの10764はtvのみ、アニメはJPアニメ枠+16）', async () => {
    const s = setup();
    await s.r.handle(BASE, 'all', 10764);
    expect(s.calls.every((c) => c.kind === 'discover' && c.mediaType === 'tv' && !c.japaneseAnime && c.withGenres?.join() === '10764')).toBe(true);
    const a = setup();
    await a.r.handle(BASE, 'anime', 35);
    const got = a.calls.map((c) => c.kind === 'discover' && [c.mediaType, c.page, c.japaneseAnime?.animationGenreId, c.withGenres]);
    expect(got).toEqual([['movie', 1, 16, [35]], ['tv', 1, 16, [35]], ['movie', 2, 16, [35]]]);
  });

  it('ジャンル指定: 不正IDは400で0回、behind要求は上流なしで最新、同一版は合流', async () => {
    const s = setup();
    for (const [f, g] of [['movie', 10764], ['all', 16], ['all', 900000018], ['tv', 28], ['all', 1.5]] as const) {
      expect(await s.r.handle(BASE, f, g)).toMatchObject({ status: 400, error: 'invalid_genre' });
    }
    expect(s.calls).toHaveLength(0);
    const [x, y] = await Promise.all([s.r.handle(BASE, 'movie', 28), s.r.handle(BASE, 'movie', 35)]);
    expect(x).toBe(y);
    expect(s.calls).toHaveLength(3);
    const late = await s.r.handle(BASE, 'all', 18);
    expect(JSON.parse(late.body!).version).toBe(`${BASE}.r1`);
    expect(s.calls).toHaveLength(3);
    expect(s.store.dump()[genreCursorKey(BASE, 'all', 18)]).toBeUndefined();
  });

  it('ジャンル指定でも日次上限・429は共有', async () => {
    const s = setup();
    s.store.transaction((tx) => tx.put(KEYS.day('2026-12-17'), { date: '2026-12-17', total: NORMAL_DAILY_LIMIT, normal: NORMAL_DAILY_LIMIT, verify: 0 }));
    expect((await s.r.handle(BASE, 'movie', 28)).status).toBe(429);
    const r = setup({ fail: () => ({ ok: false, error: { kind: 'rate_limited', retryAt: T0 + 7200e3 } }) });
    expect((await r.r.handle(BASE, 'movie', 28)).status).toBe(429);
    expect((await r.r.handle(BASE, 'all')).status).toBe(429);
    expect(s.calls.length + r.calls.length).toBe(1);
  });

  it('ジャンル別カーソルは期限・別系列で消え、alarm期限に含まれる', async () => {
    const s = setup();
    await s.r.handle(BASE, 'movie', 28);
    const key = genreCursorKey(BASE, 'movie', 28);
    s.store.transaction((tx) => tx.put(key.replace(BASE, 'jp-2026-12-16-0123456789abcdef0123456789abcdef'), { base: 'old', expiresAtMs: EXP + 1 }));
    expect(nextRefillExpiry(s.store)).toBe(EXP);
    s.store.transaction((tx) => purgeExpiredRefill(tx, T0 + 7200e3));
    expect(s.store.dump()[key]).toBeDefined();
    expect(Object.keys(s.store.dump()).filter((k) => k.startsWith(GENRE_CURSOR_PREFIX))).toEqual([key]);
    s.store.transaction((tx) => purgeExpiredRefill(tx, EXP));
    expect(Object.keys(s.store.dump()).filter((k) => k.startsWith(GENRE_CURSOR_PREFIX))).toEqual([]);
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

describe('CloudRefill Cron（scheduled）', () => {
  const DAY = '2026-12-17';
  const JST = (hhmm: string) => Date.parse(`${DAY}T${hhmm}:00+09:00`);
  const setDay = (s: ReturnType<typeof setup>, normal: number) =>
    s.store.transaction((tx) => tx.put(KEYS.day(DAY), { date: DAY, total: normal, normal, verify: 0 }));
  const day = (s: ReturnType<typeof setup>) => s.store.dump()[KEYS.day(DAY)] as { normal: number; total: number } | undefined;

  it('JST時刻と取り置き: 日中は手動分6回、22/23時は0', () => {
    expect(jstHour(JST('21:35'))).toBe(21);
    expect(scheduledReserve(JST('00:35'))).toBe(MANUAL_RESERVE_NORMAL);
    expect(scheduledReserve(JST('21:35'))).toBe(6);
    expect(scheduledReserve(JST('22:35'))).toBe(0);
    expect(scheduledReserve(JST('23:35'))).toBe(0);
  });

  it('上流無効は何もしない（上流0・状態不変）', async () => {
    const s = setup({ enabled: false });
    const before = JSON.stringify(s.store.dump());
    expect(await s.r.scheduled()).toEqual({ kind: 'skip', reason: 'upstream_disabled' });
    expect(s.calls).toHaveLength(0);
    expect(s.reads()).toBe(0);
    expect(JSON.stringify(s.store.dump())).toBe(before);
  });

  it('日中・枠に余り: handle(latest, all)を1回だけ実行し共通カタログへ追記', async () => {
    const s = setup({ now: JST('13:35') });
    const out = await s.r.scheduled();
    expect(out.kind).toBe('refill');
    if (out.kind !== 'refill') return;
    expect(out.reply.status).toBe(200);
    expect(JSON.parse(out.reply.body!).version).toBe(`${BASE}.r1`);
    // 旧Cronの作品別照会は廃止。Discoverのみ最大2回（movie/tv優先）、soleは数えない。
    expect(s.calls.map((c) => c.kind === 'discover' && c.mediaType)).toEqual(['movie', 'tv']);
    expect(s.calls.some((c) => c.kind === 'discover' && c.japaneseAnime !== undefined)).toBe(false);
    expect(day(s)).toEqual({ date: DAY, normal: 2, total: 2, verify: 0 });
    expect(s.puts).toHaveLength(1);
  });

  it('DO状態がKVより新しければDOの最新版に続けて追記する', async () => {
    const s = setup({ now: JST('13:35') });
    await s.r.handle(BASE, 'all'); // KVはBASEのまま（readBase固定）、DOはr1
    const out = await s.r.scheduled();
    expect(out.kind === 'refill' && JSON.parse(out.reply.body!).version).toBe(`${BASE}.r2`);
    expect(s.calls).toHaveLength(5);
  });

  it('日中は残り6回を手動用に残す（残り7なら1回だけ使い、手動はその後1回最大3・合計6回使える）', async () => {
    const s = setup({ now: JST('13:35') });
    setDay(s, NORMAL_DAILY_LIMIT - 7);
    const out = await s.r.scheduled();
    expect(out.kind === 'refill' && out.reply.status).toBe(200); // 1回分の部分追記
    expect(s.calls.map((c) => c.kind)).toEqual(['discover']);
    expect(day(s)!.normal).toBe(NORMAL_DAILY_LIMIT - MANUAL_RESERVE_NORMAL);
    expect((await s.r.handle(`${BASE}.r1`, 'all')).status).toBe(200);
    expect((await s.r.handle(`${BASE}.r2`, 'all')).status).toBe(200);
    expect(s.calls).toHaveLength(7);
    expect(s.calls.every((c) => c.kind === 'discover')).toBe(true);
    expect(day(s)!.normal).toBe(NORMAL_DAILY_LIMIT);
    expect(s.store.dump()[manualDayKey(DAY)]).toBe(MANUAL_DAILY_LIMIT);
  });

  it('手動は全ユーザー合計6回/JST日まで。Cron分（通常枠の余り）があっても7回目は上流0で429', async () => {
    const s = setup({ now: JST('13:35') });
    expect((await s.r.handle(BASE, 'all')).status).toBe(200);
    expect((await s.r.handle(`${BASE}.r1`, 'all')).status).toBe(200);
    expect(await s.r.handle(`${BASE}.r2`, 'all')).toMatchObject({ status: 429, error: 'daily_limit' });
    expect(s.calls).toHaveLength(MANUAL_DAILY_LIMIT);
    // Cronは手動の上限と無関係に続けられる。
    const out = await s.r.scheduled();
    expect(out.kind === 'refill' && out.reply.status).toBe(200);
    expect(s.calls).toHaveLength(MANUAL_DAILY_LIMIT + CRON_DISCOVER_PER_SLOT);
    // 翌JST日は手動の数え直し（前日分は掃除）。
    s.setClock(Date.parse('2026-12-18T09:00:00+09:00'));
    expect((await s.r.handle(`${BASE}.r3`, 'all')).status).toBe(200);
    expect(s.store.dump()[manualDayKey(DAY)]).toBeUndefined();
    expect(s.store.dump()[manualDayKey('2026-12-18')]).toBe(3);
  });

  it('枠時刻付きCron: 同じ5分枠（以前の枠も）の重複は上流0で永続的にskip、次の枠は動く', async () => {
    const st = Date.parse('2026-12-17T04:35:00Z');
    const s = setup({ now: st + 1000 });
    const a = await s.r.scheduled(st);
    expect(a.kind === 'refill' && a.reply.status).toBe(200);
    expect(s.calls).toHaveLength(2);
    expect(s.store.dump()[REFILL_LAST_SLOT_KEY]).toBe(Math.floor(st / 300_000));
    expect(await s.r.scheduled(st)).toEqual({ kind: 'skip', reason: 'duplicate' });
    expect(await s.r.scheduled(st - 300_000)).toEqual({ kind: 'skip', reason: 'duplicate' });
    expect(s.calls).toHaveLength(2);
    expect(await s.r.scheduled(st + 300_000 * 1000)).toEqual({ kind: 'skip', reason: 'clock' });
    // UTC分35以外の枠: 長期DBが無ければKVへ書かずに上流0でskip（KV書込みは毎時に抑える）。
    expect(await s.r.scheduled(st + 300_000)).toEqual({ kind: 'skip', reason: 'kv_slot' });
    expect(s.calls).toHaveLength(2);
    expect(s.puts).toHaveLength(1);
  });

  it('日中で残り6回以下なら上流0でskip', async () => {
    const s = setup({ now: JST('21:35') });
    setDay(s, NORMAL_DAILY_LIMIT - 6);
    expect(await s.r.scheduled()).toEqual({ kind: 'skip', reason: 'budget' });
    expect(s.calls).toHaveLength(0);
  });

  it('JST22/23時は余り（1〜2回でも）を使い切り、上限90を越えない', async () => {
    const s = setup({ now: JST('22:35') });
    setDay(s, NORMAL_DAILY_LIMIT - 2);
    const a = await s.r.scheduled();
    expect(a.kind === 'refill' && a.reply.status).toBe(200);
    expect(s.calls).toHaveLength(2);
    expect(day(s)!.normal).toBe(NORMAL_DAILY_LIMIT);
    s.setClock(JST('23:35'));
    expect(await s.r.scheduled()).toEqual({ kind: 'skip', reason: 'budget' });
    const t = setup({ now: JST('23:35') });
    setDay(t, NORMAL_DAILY_LIMIT - 1);
    const b = await t.r.scheduled();
    expect(b.kind === 'refill' && b.reply.status).toBe(200);
    expect(t.calls).toHaveLength(1);
    expect(day(t)!.normal).toBe(NORMAL_DAILY_LIMIT);
  });

  it('初回18+Cron 2×288+手動6で600: 1日288回のCronで576回まで使い、手動分も含め600を越えない', async () => {
    // 初回ジョブ18回＋287枠×2回を消化済み（カタログ満杯で試験が止まらないよう日次記録で再現）。
    const s = setup({ now: JST('13:55') });
    setDay(s, NORMAL_JOB_LIMIT + 287 * CRON_DISCOVER_PER_SLOT);
    const last = await s.r.scheduled(); // 288枠目
    expect(last.kind === 'refill' && last.reply.status).toBe(200);
    expect(s.calls).toHaveLength(CRON_DISCOVER_PER_SLOT);
    expect(day(s)!.normal).toBe(NORMAL_DAILY_LIMIT - MANUAL_DAILY_LIMIT);
    expect(await s.r.scheduled()).toEqual({ kind: 'skip', reason: 'budget' });
    // 手動6回（1回最大3）は残っている（Cronに食い尽くされない）。
    expect((await s.r.handle(`${BASE}.r1`, 'all')).status).toBe(200);
    expect((await s.r.handle(`${BASE}.r2`, 'all')).status).toBe(200);
    expect(day(s)!.normal).toBe(NORMAL_DAILY_LIMIT);
    expect(await s.r.handle(`${BASE}.r3`, 'all')).toMatchObject({ status: 429, error: 'daily_limit' });
    expect(s.calls).toHaveLength(CRON_DISCOVER_PER_SLOT + MANUAL_DAILY_LIMIT);
  });

  it('通常ジョブ中・notBefore（429）中・KV不明は上流0でskip', async () => {
    const a = setup();
    a.store.transaction((tx) => tx.put(KEYS.job(DAY, 'normal'), { status: 'active' }));
    expect(await a.r.scheduled()).toEqual({ kind: 'skip', reason: 'busy' });
    const b = setup();
    b.store.transaction((tx) => tx.put(KEYS.notBefore, T0 + 7200e3));
    expect(await b.r.scheduled()).toEqual({ kind: 'skip', reason: 'rate_limited' });
    for (const probe of ['unknown', 'throw'] as const) {
      const c = setup({ probe });
      expect(await c.r.scheduled()).toEqual({ kind: 'skip', reason: 'kv_unknown' });
      expect(c.calls).toHaveLength(0);
    }
    expect(a.calls.length + b.calls.length).toBe(0);
  });

  it('上流429はnotBeforeを守り、次のCronは上流0', async () => {
    const s = setup({ fail: () => ({ ok: false, error: { kind: 'rate_limited', retryAt: T0 + 7200e3 } }) });
    const out = await s.r.scheduled();
    expect(out.kind === 'refill' && out.reply.status).toBe(429);
    expect(s.calls).toHaveLength(1);
    expect(await s.r.scheduled()).toEqual({ kind: 'skip', reason: 'rate_limited' });
    expect(s.calls).toHaveLength(1);
  });

  it('KV未作成/期限切れが確認できた時だけregister指示。期限内のseedがあればリセットしない', async () => {
    const live = setup({ probe: 'missing' });
    expect(await live.r.scheduled()).toEqual({ kind: 'skip', reason: 'seed_live' });
    const gone = setup({ probe: 'missing' });
    gone.store.transaction((tx) => tx.delete(KEYS.refillSeed));
    expect(await gone.r.scheduled()).toEqual({ kind: 'register' });
    const expired = setup({ probe: 'missing', now: EXP + 1 });
    expect(await expired.r.scheduled()).toEqual({ kind: 'register' });
    expect(live.calls.length + gone.calls.length + expired.calls.length).toBe(0);
  });

  // EXP = JST 2026-12-20 12:00。期限当日=12-20、前日=12-19。
  const at = (d: string, hms: string) => Date.parse(`${d}T${hms}+09:00`);
  const dayOf = (s: ReturnType<typeof setup>, d: string) => s.store.dump()[KEYS.day(d)] as { normal: number } | undefined;
  const setDayOf = (s: ReturnType<typeof setup>, d: string, normal: number) =>
    s.store.transaction((tx) => tx.put(KEYS.day(d), { date: d, total: normal, normal, verify: 0 }));

  it('期限当日のCron: 全停止せず、初回用の未使用18回だけ残して補充する', async () => {
    expect(INITIAL_JOB_RESERVE_NORMAL).toBe(NORMAL_JOB_LIMIT);
    const s = setup({ now: at('2026-12-20', '09:35:00') });
    const out = await s.r.scheduled();
    expect(out.kind === 'refill' && out.reply.status).toBe(200);
    expect(s.calls).toHaveLength(2);
    // 日中: 手動6+初回18を残す → 600-24=576で止まる。
    const t = setup({ now: at('2026-12-20', '09:35:00') });
    setDayOf(t, '2026-12-20', NORMAL_DAILY_LIMIT - MANUAL_RESERVE_NORMAL - INITIAL_JOB_RESERVE_NORMAL - 2);
    const b = await t.r.scheduled();
    expect(b.kind === 'refill' && b.reply.status).toBe(200);
    expect(t.calls).toHaveLength(2);
    expect(dayOf(t, '2026-12-20')!.normal).toBe(NORMAL_DAILY_LIMIT - MANUAL_RESERVE_NORMAL - INITIAL_JOB_RESERVE_NORMAL);
    expect(await t.r.scheduled()).toEqual({ kind: 'skip', reason: 'expiring_reserve' });
    expect(t.calls).toHaveLength(2);
    // 手動分の取り置きが0（22時以降のCron相当）でも初回用18は残す。
    const u = setup({ now: at('2026-12-20', '09:35:00') });
    setDayOf(u, '2026-12-20', NORMAL_DAILY_LIMIT - INITIAL_JOB_RESERVE_NORMAL - 1);
    const c = await u.r.handle(BASE, 'all', null, { reserveNormal: 0, cron: true });
    expect(c.status).toBe(200);
    expect(u.calls).toHaveLength(1);
    expect(dayOf(u, '2026-12-20')!.normal).toBe(NORMAL_DAILY_LIMIT - INITIAL_JOB_RESERVE_NORMAL);
    expect(await u.r.handle(`${BASE}.r1`, 'all', null, { reserveNormal: 0, cron: true })).toMatchObject({ status: 429, error: 'catalog_expiring' });
    expect(u.calls).toHaveLength(1);
  });

  it('期限当日の手動・ジャンル: 初回用18回を残すまでは補充し、以降は上流0で429（Retry-Afterは期限まで）', async () => {
    const now = at('2026-12-20', '00:00:00');
    const s = setup({ now });
    expect((await s.r.handle(BASE, 'all')).status).toBe(200);
    expect(s.calls).toHaveLength(3);
    expect(dayOf(s, '2026-12-20')).toMatchObject({ normal: 3 });
    // 残り19回: 1回だけ使って18回を温存。
    setDayOf(s, '2026-12-20', NORMAL_DAILY_LIMIT - INITIAL_JOB_RESERVE_NORMAL - 1);
    expect((await s.r.handle(`${BASE}.r1`, 'all')).status).toBe(200);
    expect(s.calls).toHaveLength(4);
    expect(dayOf(s, '2026-12-20')!.normal).toBe(NORMAL_DAILY_LIMIT - INITIAL_JOB_RESERVE_NORMAL);
    const t = at('2026-12-20', '00:00:30');
    s.setClock(t);
    for (const out of [await s.r.handle(`${BASE}.r2`, 'all'), await s.r.handle(`${BASE}.r2`, 'tv', 80)]) {
      expect(out).toEqual({ status: 429, error: 'catalog_expiring', retryAfterSec: Math.ceil((EXP - t) / 1000) });
    }
    expect(s.calls).toHaveLength(4);
    expect(dayOf(s, '2026-12-20')!.normal).toBe(NORMAL_DAILY_LIMIT - INITIAL_JOB_RESERVE_NORMAL);
    expect(s.store.dump()[KEYS.refillSeed]).toEqual(SEED); // 既存版は期限まで閲覧可
  });

  it('前日（JST 23:59台）は通常どおり追加できる', async () => {
    const s = setup({ now: at('2026-12-19', '23:59:00') });
    const out = await s.r.handle(BASE, 'all');
    expect(out.status).toBe(200);
    expect(s.calls).toHaveLength(3);
    expect(dayOf(s, '2026-12-19')).toMatchObject({ normal: 3 });
  });

  it('期限当日でも遅れたクライアント（behind）には上流なしで最新版を返す', async () => {
    const s = setup({ now: at('2026-12-19', '20:00:00') });
    await s.r.handle(BASE, 'all');
    s.setClock(at('2026-12-20', '09:00:00'));
    setDayOf(s, '2026-12-20', NORMAL_DAILY_LIMIT - INITIAL_JOB_RESERVE_NORMAL);
    const behind = await s.r.handle(BASE, 'all');
    expect(behind.status).toBe(200);
    expect(JSON.parse(behind.body!).version).toBe(`${BASE}.r1`);
    expect((await s.r.handle(`${BASE}.r1`, 'all')).status).toBe(429);
    expect(s.calls).toHaveLength(3);
    expect(dayOf(s, '2026-12-20')!.normal).toBe(NORMAL_DAILY_LIMIT - INITIAL_JOB_RESERVE_NORMAL);
  });

  it('処理中にJST日付を跨いだら予約時点で期限当日の取り置きを判定し、初回用18回を使わない', async () => {
    // 1回目の予約は前日、2回目は当日になる（上流応答で+1.5秒）。当日は既に72回消化済み。
    const a = setup({ now: at('2026-12-19', '23:59:59') });
    setDayOf(a, '2026-12-20', NORMAL_DAILY_LIMIT - INITIAL_JOB_RESERVE_NORMAL);
    const out = await a.r.handle(BASE, 'all');
    expect(out.status).toBe(200); // 前日分の1ページだけで部分追記
    expect(a.calls).toHaveLength(1);
    expect(dayOf(a, '2026-12-19')).toMatchObject({ normal: 1 });
    expect(dayOf(a, '2026-12-20')!.normal).toBe(NORMAL_DAILY_LIMIT - INITIAL_JOB_RESERVE_NORMAL);
    // 送信間隔待ちで最初の予約が当日になる場合は上流0で429。
    const startB = at('2026-12-19', '23:59:59.500');
    const b = setup({ now: startB });
    setDayOf(b, '2026-12-20', NORMAL_DAILY_LIMIT - INITIAL_JOB_RESERVE_NORMAL);
    b.store.transaction((tx) => tx.put(KEYS.lastSendAt, startB));
    const outB = await b.r.handle(BASE, 'all');
    expect(outB).toMatchObject({ status: 429, error: 'catalog_expiring' });
    expect(outB.retryAfterSec).toBeGreaterThan(11 * 3600);
    expect(b.calls).toHaveLength(0);
    // 当日に余りがあれば、日付を跨いでも続けて補充する（全停止しない）。
    const c = setup({ now: at('2026-12-19', '23:59:59') });
    expect((await c.r.handle(BASE, 'all')).status).toBe(200);
    expect(c.calls).toHaveLength(3);
    expect(dayOf(c, '2026-12-19')).toMatchObject({ normal: 1 });
    expect(dayOf(c, '2026-12-20')).toMatchObject({ normal: 2 });
  });

  it('取り置き付きの処理に手動要求は合流しない（手動は直列化後に最新版を受け取る）', async () => {
    const s = setup();
    setDay(s, NORMAL_DAILY_LIMIT - 4);
    const [cron, manual] = await Promise.all([s.r.handle(BASE, 'all', null, { reserveNormal: 3 }), s.r.handle(BASE, 'all')]);
    expect(cron).not.toBe(manual);
    expect(JSON.parse(cron.body!).version).toBe(`${BASE}.r1`);
    expect(manual.status).toBe(200); // behind → 最新版（上流なし）
    expect(JSON.parse(manual.body!).version).toBe(`${BASE}.r1`);
    expect(s.calls).toHaveLength(1);
    expect(day(s)!.normal).toBe(NORMAL_DAILY_LIMIT - 3);
  });
});

describe('CloudRefill: 旧Cronの作品別照会（単社+予告）は廃止、照会ロジックは保持', () => {
  const DAY = '2026-12-17';
  const JST = (hhmm: string) => Date.parse(`${DAY}T${hhmm}:00+09:00`);
  const day = (s: ReturnType<typeof setup>) => s.store.dump()[KEYS.day(DAY)] as { normal: number; total: number; sole?: number } | undefined;
  const kinds = (s: ReturnType<typeof setup>) => s.calls.map((c) => c.kind);
  const bodyOf = (out: Awaited<ReturnType<CloudRefill['scheduled']>>) => {
    expect(out.kind).toBe('refill');
    if (out.kind !== 'refill') throw new Error('not refill');
    expect(out.reply.status).toBe(200);
    return JSON.parse(out.reply.body!) as Catalog;
  };

  it('Cronは日中・22時以降ともDiscover最大2回のみ。照会せずsoleも数えない', async () => {
    for (const hhmm of ['09:35', '13:35', '22:35']) {
      const s = setup({ now: JST(hhmm), wp: (req) => wpOk(req, [{ id: 8, name: 'Netflix' }], 'dQw4w9WgXcQ') });
      const cat = bodyOf(await s.r.scheduled());
      expect(kinds(s)).toEqual(['discover', 'discover']);
      expect(cat.items.some((w) => w.soleJpService !== undefined || w.youtubeTrailerId !== undefined)).toBe(false);
      expect(day(s)).toEqual({ date: DAY, normal: 2, total: 2, verify: 0 });
    }
  });

  it('旧DayRecord.sole（照会済み・未満とも）を保持し、Cronは照会を再開しない', async () => {
    for (const sole of [1, 3]) {
      const s = setup({ now: JST('13:35') });
      s.store.transaction((tx) => tx.put(KEYS.day(DAY), { date: DAY, total: 3 * sole, normal: 3 * sole, verify: 0, sole }));
      bodyOf(await s.r.scheduled());
      bodyOf(await s.r.scheduled());
      expect(kinds(s)).toEqual(Array(4).fill('discover'));
      expect(day(s)).toEqual({ date: DAY, total: 3 * sole + 4, normal: 3 * sole + 4, verify: 0, sole });
    }
  });

  it('手動・ジャンル指定（閲覧）も照会ゼロでDiscover3回', async () => {
    const s = setup({ now: JST('13:35') });
    expect((await s.r.handle(BASE, 'all')).status).toBe(200);
    expect((await s.r.handle(`${BASE}.r1`, 'movie', 28)).status).toBe(200);
    expect(kinds(s)).toEqual(Array(6).fill('discover'));
    expect(day(s)!.sole).toBeUndefined();
  });

  // 保持した照会ロジック（次の別処理用）を直接試す。
  const lookupWith = (wp: (req: Extract<TmdbRequest, { kind: 'providersAndTrailer' }>) => unknown, reserveOk = true) => {
    const s = setup({ wp });
    const calls: TmdbRequest[] = [];
    let backoffAt: number | undefined;
    const fn = s.r.createSoleLookup({
      pace: async () => {},
      reserve: () => (reserveOk ? null : { ok: false, reason: 'budget' }),
      adapter: () => ({
        execute: (async (req: TmdbRequest) => {
          calls.push(req);
          if (req.kind !== 'providersAndTrailer') throw new Error('unexpected');
          return wp(req);
        }) as TmdbAdapter['execute'],
      }),
      backoff: (at) => (backoffAt = at ?? 0),
    });
    return { fn, calls, backoff: () => backoffAt };
  };
  const W = { mediaType: 'movie' as const, id: 42 };

  it('照会ロジック: 複合照会1回で単社と公式予告を独立に得る', async () => {
    const a = lookupWith((req) => wpOk(req, [{ id: 8, name: 'Netflix' }], 'dQw4w9WgXcQ'));
    expect(await a.fn(W, [8])).toEqual({ soleJpService: 'netflix', jpServices: ['netflix'], youtubeTrailerId: 'dQw4w9WgXcQ', trailerChecked: true, details: null });
    expect(a.calls).toEqual([{ kind: 'providersAndTrailer', mediaType: 'movie', id: 42 }]);
    // 定額欄が無い（watchProviders=null）は未確認としてjpServices=null。
    const b = lookupWith((req) => wpOk(req, null, 'abc_DEF-123'));
    expect(await b.fn(W, [8])).toEqual({ soleJpService: null, jpServices: null, youtubeTrailerId: 'abc_DEF-123', trailerChecked: true, details: null });
    const c = lookupWith((req) => {
      const r = wpOk(req, [{ id: 8, name: 'Netflix' }], null);
      return { ok: true, value: { ...r.value, watchProviders: { ...r.value.watchProviders!, id: req.id + 1 } } };
    });
    // 提供元応答のidが作品と食い違えば単社もjpServicesも未確認（null）。
    expect(await c.fn(W, [8])).toEqual({ soleJpService: null, jpServices: null, youtubeTrailerId: null, trailerChecked: true, details: null });
    // videos部が無効なら予告は未確認（trailerChecked=false）として返す。
    const d = lookupWith((req) => {
      const r = wpOk(req, [{ id: 8, name: 'Netflix' }], null);
      return { ok: true, value: { ...r.value, trailerChecked: false } };
    });
    expect(await d.fn(W, [8])).toEqual({ soleJpService: 'netflix', jpServices: ['netflix'], youtubeTrailerId: null, trailerChecked: false, details: null });
  });

  it('照会ロジック: 予約不可は送らず、429は共有バックオフ、失敗・例外はnull', async () => {
    const no = lookupWith((req) => wpOk(req), false);
    expect(await no.fn(W, [8])).toBeNull();
    expect(no.calls).toHaveLength(0);
    const rl = lookupWith(() => ({ ok: false, error: { kind: 'rate_limited', retryAt: JST('15:00') } }));
    expect(await rl.fn(W, [8])).toBeNull();
    expect(rl.backoff()).toBe(JST('15:00'));
    const boom = lookupWith(() => {
      throw new Error('boom');
    });
    expect(await boom.fn(W, [8])).toBeNull();
  });
});

describe('CloudRefill Cron: 合流・共有待機', () => {
  const JST = (hhmm: string) => Date.parse(`2026-12-17T${hhmm}:00+09:00`);

  it('Cron処理に手動要求は合流しない（22時以降の取り置き0でも）', async () => {
    const s = setup({ now: JST('22:35') });
    const [cron, manual] = await Promise.all([s.r.handle(BASE, 'all', null, { reserveNormal: 0, cron: true }), s.r.handle(BASE, 'all')]);
    expect(cron).not.toBe(manual);
    expect(cron.status).toBe(200);
    expect(manual.status).toBe(200); // behind → 最新版（上流なし）
    expect(s.calls.map((c) => c.kind)).toEqual(['discover', 'discover', 'discover']);
  });

  it('Discover途中で共有notBeforeが立てば以降は送らない', async () => {
    const t = setup({
      now: JST('13:35'),
      fail: (n) => {
        if (n === 2) t.store.transaction((tx) => tx.put(KEYS.notBefore, JST('14:00')));
        return undefined;
      },
    });
    const out = await t.r.scheduled();
    expect(out.kind === 'refill' && out.reply.status).toBe(200);
    expect(t.calls).toHaveLength(2);
    expect(await t.r.scheduled()).toEqual({ kind: 'skip', reason: 'rate_limited' });
  });
});

describe('probeCatalogKv', () => {
  const now = T0 + 3600e3;
  const meta = {
    schemaVersion: 1, version: BASE, jobDateJst: '2026-12-17', region: 'JP', sourceFetchedAt: catalog().sourceFetchedAt,
    freshUntil: catalog().freshUntil, expiresAt: catalog().expiresAt, byteLength: 10,
  };
  const stream = () => new ReadableStream<Uint8Array>();
  const kv = (f: (key: string) => { value: ReadableStream<Uint8Array> | null; metadata: unknown }) => ({
    getWithMetadata: async (key: string) => f(key),
  });

  it('有効版ありはvalid、全キー空/期限切れはmissing、読取り失敗・時刻不正はunknown', async () => {
    const todayOnly = kv((k) => (k.endsWith('2026-12-17') ? { value: stream(), metadata: meta } : { value: null, metadata: null }));
    expect(await probeCatalogKv(todayOnly, now)).toBe('valid');
    expect(await probeCatalogKv(kv(() => ({ value: null, metadata: null })), now)).toBe('missing');
    expect(await probeCatalogKv(kv(() => ({ value: stream(), metadata: meta })), EXP)).toBe('missing');
    const failing = {
      getWithMetadata: async (): Promise<never> => {
        throw new Error('kv');
      },
    };
    expect(await probeCatalogKv(failing, now)).toBe('unknown');
    expect(await probeCatalogKv(kv(() => ({ value: null, metadata: null })), Number.NaN)).toBe('unknown');
  });
});
