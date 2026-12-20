// Cloudflare版refill（DO内ロジック）。memory store・fake adapter・fake KVだけで試験し、実通信はしない。
import { describe, expect, it } from 'vitest';
import {
  CloudRefill,
  GENRE_CURSOR_PREFIX,
  MANUAL_RESERVE_NORMAL,
  genreCursorKey,
  jstHour,
  nextRefillExpiry,
  probeCatalogKv,
  purgeExpiredRefill,
  scheduledReserve,
  type GenreCursorRecord,
  type KvProbe,
  type RefillState,
} from '../worker/cloud-refill';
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
    s.store.transaction((tx) => tx.put(KEYS.day('2026-12-17'), { date: '2026-12-17', total: NORMAL_JOB_LIMIT, normal: NORMAL_JOB_LIMIT, verify: 0 }));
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

  it('JST時刻と取り置き: 日中は手動分3回、22/23時は0', () => {
    expect(jstHour(JST('21:35'))).toBe(21);
    expect(scheduledReserve(JST('00:35'))).toBe(MANUAL_RESERVE_NORMAL);
    expect(scheduledReserve(JST('21:35'))).toBe(3);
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
    // 振替枠が残る間はDiscover2回+作品別watchProviders1回（合計は従来どおり3回）。
    expect(s.calls.map((c) => c.kind)).toEqual(['discover', 'discover', 'providersAndTrailer']);
    expect(day(s)).toMatchObject({ normal: 3, total: 3, sole: 1 });
    expect(s.puts).toHaveLength(1);
  });

  it('DO状態がKVより新しければDOの最新版に続けて追記する', async () => {
    const s = setup({ now: JST('13:35') });
    await s.r.handle(BASE, 'all'); // KVはBASEのまま（readBase固定）、DOはr1
    const out = await s.r.scheduled();
    expect(out.kind === 'refill' && JSON.parse(out.reply.body!).version).toBe(`${BASE}.r2`);
    expect(s.calls).toHaveLength(6);
  });

  it('日中は残り3回を手動用に残す（残り5なら2回だけ使い、手動はその後3回使える）', async () => {
    const s = setup({ now: JST('13:35') });
    setDay(s, NORMAL_JOB_LIMIT - 5);
    const out = await s.r.scheduled();
    expect(out.kind === 'refill' && out.reply.status).toBe(200); // 2回分の部分追記
    expect(s.calls.map((c) => c.kind)).toEqual(['discover', 'discover']); // 3枠目の照会は予約できず省略
    expect(day(s)!.normal).toBe(NORMAL_JOB_LIMIT - MANUAL_RESERVE_NORMAL);
    const manual = await s.r.handle(`${BASE}.r1`, 'all');
    expect(manual.status).toBe(200);
    expect(s.calls).toHaveLength(5);
    expect(s.calls.slice(2).every((c) => c.kind === 'discover')).toBe(true); // 手動は照会ゼロ
    expect(day(s)!.normal).toBe(NORMAL_JOB_LIMIT);
  });

  it('日中で残り3回以下なら上流0でskip', async () => {
    const s = setup({ now: JST('21:35') });
    setDay(s, NORMAL_JOB_LIMIT - 3);
    expect(await s.r.scheduled()).toEqual({ kind: 'skip', reason: 'budget' });
    expect(s.calls).toHaveLength(0);
  });

  it('JST22/23時は余り（1〜2回でも）を使い切り、上限18を越えない', async () => {
    const s = setup({ now: JST('22:35') });
    setDay(s, NORMAL_JOB_LIMIT - 2);
    const a = await s.r.scheduled();
    expect(a.kind === 'refill' && a.reply.status).toBe(200);
    expect(s.calls).toHaveLength(2);
    expect(day(s)!.normal).toBe(NORMAL_JOB_LIMIT);
    s.setClock(JST('23:35'));
    expect(await s.r.scheduled()).toEqual({ kind: 'skip', reason: 'budget' });
    const t = setup({ now: JST('23:35') });
    setDay(t, NORMAL_JOB_LIMIT - 1);
    const b = await t.r.scheduled();
    expect(b.kind === 'refill' && b.reply.status).toBe(200);
    expect(t.calls).toHaveLength(1);
    expect(day(t)!.normal).toBe(NORMAL_JOB_LIMIT);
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

  it('今日中に期限が来る版では通常枠を次の初回バッチ用に残す', async () => {
    const s = setup({ now: EXP - 2 * 3600e3 });
    expect(await s.r.scheduled()).toEqual({ kind: 'skip', reason: 'expiring_today' });
    expect(s.calls).toHaveLength(0);
  });

  // EXP = JST 2026-12-20 12:00。期限当日=12-20、前日=12-19。
  const at = (d: string, hms: string) => Date.parse(`${d}T${hms}+09:00`);
  const dayOf = (s: ReturnType<typeof setup>, d: string) => s.store.dump()[KEYS.day(d)] as { normal: number } | undefined;

  it('期限当日: 通常・ジャンルの追加は上流0で429（Retry-Afterは期限まで）、当日18回を温存', async () => {
    const now = at('2026-12-20', '00:00:00');
    const s = setup({ now });
    for (const out of [await s.r.handle(BASE, 'all'), await s.r.handle(BASE, 'tv', 80)]) {
      expect(out).toEqual({ status: 429, error: 'catalog_expiring', retryAfterSec: Math.ceil((EXP - now) / 1000) });
    }
    expect(s.calls).toHaveLength(0);
    expect(dayOf(s, '2026-12-20')).toBeUndefined();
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
    const behind = await s.r.handle(BASE, 'all');
    expect(behind.status).toBe(200);
    expect(JSON.parse(behind.body!).version).toBe(`${BASE}.r1`);
    expect((await s.r.handle(`${BASE}.r1`, 'all')).status).toBe(429);
    expect(s.calls).toHaveLength(3);
    expect(dayOf(s, '2026-12-20')).toBeUndefined();
  });

  it('処理中にJST日付を跨いだら予約時点で止め、期限当日の枠を使わない', async () => {
    // 1回目の予約は前日、2回目は当日になる（上流応答で+1.5秒）。
    const a = setup({ now: at('2026-12-19', '23:59:59') });
    const out = await a.r.handle(BASE, 'all');
    expect(out.status).toBe(200); // 前日分の1ページだけで部分追記
    expect(a.calls).toHaveLength(1);
    expect(dayOf(a, '2026-12-19')).toMatchObject({ normal: 1 });
    expect(dayOf(a, '2026-12-20')).toBeUndefined();
    // 送信間隔待ちで最初の予約が当日になる場合は上流0で429。
    const startB = at('2026-12-19', '23:59:59.500');
    const b = setup({ now: startB });
    b.store.transaction((tx) => tx.put(KEYS.lastSendAt, startB));
    const outB = await b.r.handle(BASE, 'all');
    expect(outB).toMatchObject({ status: 429, error: 'catalog_expiring' });
    expect(outB.retryAfterSec).toBeGreaterThan(11 * 3600);
    expect(b.calls).toHaveLength(0);
    expect(dayOf(b, '2026-12-20')).toBeUndefined();
  });

  it('取り置き付きの処理に手動要求は合流しない（手動は直列化後に最新版を受け取る）', async () => {
    const s = setup();
    setDay(s, NORMAL_JOB_LIMIT - 4);
    const [cron, manual] = await Promise.all([s.r.handle(BASE, 'all', null, { reserveNormal: 3 }), s.r.handle(BASE, 'all')]);
    expect(cron).not.toBe(manual);
    expect(JSON.parse(cron.body!).version).toBe(`${BASE}.r1`);
    expect(manual.status).toBe(200); // behind → 最新版（上流なし）
    expect(JSON.parse(manual.body!).version).toBe(`${BASE}.r1`);
    expect(s.calls).toHaveLength(1);
    expect(day(s)!.normal).toBe(NORMAL_JOB_LIMIT - 3);
  });
});

describe('CloudRefill Cron: 作品別watchProvidersへの振替（単社判定）', () => {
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

  it('成功: 新規の先頭1作品だけにsoleJpServiceを付け、既存作品は判定し直さない', async () => {
    const s = setup({ now: JST('13:35') });
    const cat = bodyOf(await s.r.scheduled());
    expect(kinds(s)).toEqual(['discover', 'discover', 'providersAndTrailer']);
    const first = cat.items[2]!;
    const wp = s.calls[2] as Extract<TmdbRequest, { kind: 'providersAndTrailer' }>;
    expect([wp.mediaType, wp.id]).toEqual([first.mediaType, first.id]);
    expect(first.soleJpService).toBe('netflix');
    expect(cat.items.filter((w) => w.soleJpService !== undefined)).toHaveLength(1);
    expect(cat.items.slice(0, 2)).toEqual([work(1), work(2)]);
    expect(day(s)).toMatchObject({ normal: 3, total: 3, sole: 1 });
    expect(JSON.parse(s.puts[0]!.value).items[2].soleJpService).toBe('netflix');
    // 次のCronでも前回の作品は照会しない（新規の先頭だけ）。
    const next = bodyOf(await s.r.scheduled());
    const wp2 = s.calls[5] as Extract<TmdbRequest, { kind: 'providersAndTrailer' }>;
    expect(wp2.id).toBe(next.items[cat.items.length]!.id);
    expect(next.items.slice(0, cat.items.length)).toEqual(cat.items);
  });

  it('JST22時以降（取り置き0）のCronも識別して振替える', async () => {
    const s = setup({ now: JST('22:35') });
    bodyOf(await s.r.scheduled());
    expect(kinds(s)).toEqual(['discover', 'discover', 'providersAndTrailer']);
  });

  it('手動・ジャンル指定（閲覧）は照会ゼロでDiscover3回', async () => {
    const s = setup({ now: JST('13:35') });
    expect((await s.r.handle(BASE, 'all')).status).toBe(200);
    expect((await s.r.handle(`${BASE}.r1`, 'movie', 28)).status).toBe(200);
    expect(kinds(s)).toEqual(Array(6).fill('discover'));
    expect(day(s)!.sole).toBeUndefined();
  });

  it('他社/不明/複数/名称不一致/元種別に無いID/空は省略（照会は消化）', async () => {
    const cases: WpEntries[] = [
      [{ id: 8, name: 'Netflix' }, { id: 9, name: 'Amazon Prime Video' }],
      [{ id: 8, name: 'Netflix' }, { id: 999, name: 'Some Other' }],
      [{ id: 8, name: 'Netflix' }, { id: 1796, name: null }],
      [{ id: 8, name: null }],
      [{ id: 8, name: 'Netflix basic with Ads' }],
      [{ id: 8, name: 'netflix' }],
      [{ id: 8, name: 'Netflix' }, { id: 8, name: 'Hulu' }],
      [{ id: 77, name: 'Netflix' }],
      [],
    ];
    for (const entries of cases) {
      const s = setup({ now: JST('13:35'), wp: (req) => wpOk(req, entries) });
      const cat = bodyOf(await s.r.scheduled());
      expect(cat.items.some((w) => w.soleJpService !== undefined)).toBe(false);
      expect(cat.items).toHaveLength(2 + 4);
      expect(day(s)).toMatchObject({ normal: 3, sole: 1 });
    }
  });

  it('複合照会1回で単社と公式予告を独立に付与（片方なし・不正でも他方は保持）', async () => {
    const both = setup({ now: JST('13:35'), wp: (req) => wpOk(req, [{ id: 8, name: 'Netflix' }], 'dQw4w9WgXcQ') });
    const c1 = bodyOf(await both.r.scheduled());
    expect(c1.items[2]).toMatchObject({ soleJpService: 'netflix', youtubeTrailerId: 'dQw4w9WgXcQ' });
    expect(c1.items.filter((w) => w.youtubeTrailerId !== undefined)).toHaveLength(1);
    expect(kinds(both)).toEqual(['discover', 'discover', 'providersAndTrailer']);
    expect(day(both)).toMatchObject({ normal: 3, total: 3, sole: 1 });

    // watch/providers部が欠落・不正（null）や複数社でも予告は付ける。
    for (const entries of [null, [{ id: 8, name: 'Netflix' }, { id: 9, name: 'Amazon Prime Video' }]] as const) {
      const s = setup({ now: JST('13:35'), wp: (req) => wpOk(req, entries, 'abc_DEF-123') });
      const it2 = bodyOf(await s.r.scheduled()).items[2]!;
      expect(it2.youtubeTrailerId).toBe('abc_DEF-123');
      expect(it2.soleJpService).toBeUndefined();
    }
    // 予告なし・不正キーでも単社は付ける（不正キーは付けない）。
    for (const key of [null, 'https://youtu.be/dQw4w9WgXcQ', 'short', 'dQw4w9WgXc!']) {
      const s = setup({ now: JST('13:35'), wp: (req) => wpOk(req, [{ id: 8, name: 'Netflix' }], key) });
      const it3 = bodyOf(await s.r.scheduled()).items[2]!;
      expect(it3.soleJpService).toBe('netflix');
      expect(Object.prototype.hasOwnProperty.call(it3, 'youtubeTrailerId')).toBe(false);
    }
    // サブのwatchProvidersが別作品を指すなら単社は付けない。
    const mism = setup({
      now: JST('13:35'),
      wp: (req) => {
        const r = wpOk(req, [{ id: 8, name: 'Netflix' }], 'dQw4w9WgXcQ');
        return { ok: true, value: { ...r.value, watchProviders: { ...r.value.watchProviders!, id: req.id + 1 } } };
      },
    });
    const it4 = bodyOf(await mism.r.scheduled()).items[2]!;
    expect(it4.soleJpService).toBeUndefined();
    expect(it4.youtubeTrailerId).toBe('dQw4w9WgXcQ');
  });

  it('手動・ジャンル指定では予告も取得しない（スワイプ由来の追加ゼロ）', async () => {
    const s = setup({ now: JST('13:35'), wp: (req) => wpOk(req, [{ id: 8, name: 'Netflix' }], 'dQw4w9WgXcQ') });
    const r = await s.r.handle(BASE, 'all');
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body!).items.some((w: Work) => w.youtubeTrailerId !== undefined)).toBe(false);
    expect(kinds(s)).toEqual(Array(3).fill('discover'));
  });

  it('日次上限3: 3回消化後のCronはDiscover3回に戻り、照会しない（旧記録はsole省略=0）', async () => {
    const s = setup({ now: JST('09:35') });
    for (let i = 0; i < 3; i++) bodyOf(await s.r.scheduled());
    expect(day(s)).toMatchObject({ normal: 9, sole: 3 });
    expect(kinds(s).filter((k) => k === 'providersAndTrailer')).toHaveLength(3);
    const before = s.calls.length;
    bodyOf(await s.r.scheduled());
    expect(s.calls.slice(before).map((c) => c.kind)).toEqual(['discover', 'discover', 'discover']);
    expect(day(s)).toMatchObject({ normal: 12, sole: 3 });
    // 翌日（JST）は改めて3回まで。
    s.setClock(Date.parse('2026-12-18T09:35:00+09:00'));
    const n = s.calls.length;
    bodyOf(await s.r.scheduled());
    expect(s.calls.slice(n).map((c) => c.kind)).toEqual(['discover', 'discover', 'providersAndTrailer']);
    expect(s.store.dump()[KEYS.day('2026-12-18')]).toMatchObject({ normal: 3, sole: 1 });
  });

  it('照会の429: 補充分は保存・KV反映し、共有notBeforeで次のCronは上流0', async () => {
    const s = setup({ now: JST('13:35'), wp: () => ({ ok: false, error: { kind: 'rate_limited', retryAt: JST('15:00') } }) });
    const cat = bodyOf(await s.r.scheduled());
    expect(cat.items).toHaveLength(6);
    expect(cat.items.some((w) => w.soleJpService !== undefined)).toBe(false);
    expect((s.store.dump()[KEYS.refillState] as RefillState).version).toBe(`${BASE}.r1`);
    expect(s.puts).toHaveLength(1);
    expect(s.store.dump()[KEYS.notBefore]).toBe(JST('15:00'));
    expect(day(s)).toMatchObject({ normal: 3, sole: 1 });
    expect(await s.r.scheduled()).toEqual({ kind: 'skip', reason: 'rate_limited' });
    expect((await s.r.handle(`${BASE}.r1`, 'all')).status).toBe(429);
    expect(s.calls).toHaveLength(3);
  });

  it('照会の失敗・例外も補充はそのまま保存（再試行しない）', async () => {
    for (const wp of [() => ({ ok: false, error: { kind: 'server', status: 500 } }), () => { throw new Error('boom'); }]) {
      const s = setup({ now: JST('13:35'), wp });
      const cat = bodyOf(await s.r.scheduled());
      expect(cat.items).toHaveLength(6);
      expect(kinds(s)).toEqual(['discover', 'discover', 'providersAndTrailer']);
      expect(day(s)).toMatchObject({ normal: 3, sole: 1 });
    }
  });

  it('Discoverが失敗・新規0件なら照会しない', async () => {
    const s = setup({ now: JST('13:35'), fail: (n) => (n === 2 ? { ok: false, error: { kind: 'server', status: 500 } } : undefined) });
    bodyOf(await s.r.scheduled()); // 1ページ目だけで部分追記
    expect(kinds(s)).toEqual(['discover', 'discover']);
    expect(day(s)!.sole).toBeUndefined();
  });

  it('照会も共有notBefore・上流有効を守る（予約不可なら送らない）', async () => {
    // 2回目のDiscover応答の間に共有notBeforeが立った場合、照会は送らない。
    const t = setup({
      now: JST('13:35'),
      fail: (n) => {
        if (n === 2) t.store.transaction((tx) => tx.put(KEYS.notBefore, JST('14:00')));
        return undefined;
      },
    });
    bodyOf(await t.r.scheduled());
    expect(kinds(t)).toEqual(['discover', 'discover']);
    expect(day(t)!.sole).toBeUndefined();
    expect(day(t)!.normal).toBe(2);
  });

  it('Cron処理に手動要求は合流しない（22時以降の取り置き0でも）', async () => {
    const s = setup({ now: JST('22:35') });
    const [cron, manual] = await Promise.all([s.r.handle(BASE, 'all', null, { reserveNormal: 0, cron: true }), s.r.handle(BASE, 'all')]);
    expect(cron).not.toBe(manual);
    expect(JSON.parse(cron.body!).items[2].soleJpService).toBe('netflix');
    expect(manual.status).toBe(200); // behind → 最新版（上流なし）
    expect(kinds(s)).toEqual(['discover', 'discover', 'providersAndTrailer']);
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
