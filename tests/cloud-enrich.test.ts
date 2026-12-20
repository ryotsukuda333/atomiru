// T95: 毎5分Cronの予告/単社付与（DO内ロジック）。memory store・fake adapter・fake KVだけで試験し、実通信はしない。
import { describe, expect, it } from 'vitest';
import {
  CloudRefill,
  ENRICH_DAILY_LIMIT,
  ENRICH_LAST_SLOT_KEY,
  ENRICH_PER_RUN,
  ENRICH_PROGRESS_KEY,
  enrichDayKey,
  nextRefillExpiry,
  type EnrichProgress,
  type RefillState,
} from '../worker/cloud-refill';
import { KEYS, createMemoryStore, type JobRecord, type RefillSeed } from '../worker/coordinator';
import type { TmdbAdapter, TmdbRequest } from '../worker/tmdb-adapter';
import type { Catalog, Work } from '../src/domain/types';

const BASE = 'jp-2026-12-17-0123456789abcdef0123456789abcdef';
const T0 = Date.parse('2026-12-17T03:00:00Z');
const EXP = T0 + 72 * 3600e3;
/** UTC分40（予告付与の枠）。 */
const ST = Date.parse('2026-12-17T04:40:00Z');
const SLOT = 300_000;
const TRAILER = 'abcdefghijk';
const DATE = '2026-12-17';

function work(id: number, extra: Partial<Work> = {}): Work {
  return {
    key: `movie:${id}`, id, mediaType: 'movie', title: `作品${id}`, overview: '', posterPath: null,
    year: 2020, genreIds: [18], isJapaneseAnime: false, voteAverage: 7.5, voteCount: 10, ...extra,
  };
}
function catalog(items: Work[], version = BASE): Catalog {
  return {
    schemaVersion: 1, version, jobDateJst: DATE, region: 'JP', language: 'ja-JP',
    providerIds: { movie: [8], tv: [8] },
    sourceFetchedAt: new Date(T0).toISOString(), publishPreparedAt: new Date(T0 + 1000).toISOString(),
    freshUntil: new Date(T0 + 24 * 3600e3).toISOString(), expiresAt: new Date(EXP).toISOString(),
    imageConfig: null, items,
  };
}
const SEED: RefillSeed = {
  version: BASE, animationGenreId: 16, expiresAtMs: EXP,
  cursors: { movie: { nextPage: 4, done: false }, tv: { nextPage: 4, done: false }, animeMovie: { nextPage: 3, done: false }, animeTv: { nextPage: 3, done: false } },
};

type Wp = Extract<TmdbRequest, { kind: 'providersAndTrailer' }>;
function wpOk(req: Wp, sole = true, trailer: string | null = TRAILER) {
  const entries = sole ? [{ id: 8, name: 'Netflix' }] : [{ id: 8, name: 'Netflix' }, { id: 9, name: 'Amazon Prime Video' }];
  return {
    ok: true,
    value: {
      mediaType: req.mediaType, id: req.id, youtubeTrailerId: trailer,
      watchProviders: { mediaType: req.mediaType, id: req.id, jpFlatrateProviderIds: entries.map((e) => e.id), jpFlatrateProviders: entries },
    },
  };
}

function setup(opts: { items?: Work[]; enabled?: boolean; now?: number; wp?: (req: Wp, n: number) => unknown } = {}) {
  const store = createMemoryStore();
  store.transaction((tx) => tx.put(KEYS.refillSeed, SEED));
  let clock = opts.now ?? ST + 1000;
  const calls: TmdbRequest[] = [];
  const sendTimes: number[] = [];
  const adapter: TmdbAdapter = {
    execute: (async (req: TmdbRequest) => {
      calls.push(req);
      sendTimes.push(clock);
      clock += 300;
      if (req.kind !== 'providersAndTrailer') throw new Error('unexpected');
      return opts.wp ? opts.wp(req, calls.length) : wpOk(req);
    }) as TmdbAdapter['execute'],
  };
  const items = opts.items ?? Array.from({ length: 10 }, (_, i) => work(i + 1));
  let kvBody = JSON.stringify(catalog(items));
  const kvMeta = { schemaVersion: 1, version: BASE, jobDateJst: DATE, region: 'JP', sourceFetchedAt: catalog([]).sourceFetchedAt, freshUntil: catalog([]).freshUntil, expiresAt: catalog([]).expiresAt, byteLength: 10 };
  const puts: { key: string; value: string; options: { expiration: number; metadata: { version: string } } }[] = [];
  const r = new CloudRefill({
    store,
    now: () => clock,
    gate: { enabled: opts.enabled ?? true, verifyDate: null },
    createAdapter: () => adapter,
    readBase: async () => kvBody,
    kvGetMetadata: async () => (puts.length ? puts[puts.length - 1]!.options.metadata : kvMeta),
    kvPut: async (key, value, options) => {
      puts.push({ key, value, options });
      kvBody = value;
    },
    sleep: async (ms) => {
      clock += ms;
    },
  });
  const state = () => store.dump()[KEYS.refillState] as RefillState | undefined;
  const latestItems = () => (JSON.parse(state()!.body) as Catalog).items;
  const progress = () => store.dump()[ENRICH_PROGRESS_KEY] as EnrichProgress | undefined;
  return { store, r, calls, puts, sendTimes, state, latestItems, progress, setClock: (t: number) => (clock = t), now: () => clock };
}

describe('CloudRefill.enrich（毎5分の予告/単社付与）', () => {
  it('先頭から最大4件を複合照会し、1バッチで1回だけr更新・保存・KV反映（期限維持・通常枠は不変）', async () => {
    const s = setup();
    const out = await s.r.enrich(ST);
    expect(out).toEqual({ kind: 'enriched', checked: ENRICH_PER_RUN, changed: 4, stopped: null });
    expect(s.calls).toHaveLength(4);
    expect(s.calls.map((c) => (c as Wp).id)).toEqual([1, 2, 3, 4]);
    expect(s.calls.every((c) => c.kind === 'providersAndTrailer')).toBe(true);
    expect(s.state()!.version).toBe(`${BASE}.r1`);
    const items = s.latestItems();
    expect(items.slice(0, 4).every((w) => w.youtubeTrailerId === TRAILER && w.soleJpService === 'netflix')).toBe(true);
    expect(items[4]!.youtubeTrailerId).toBeUndefined();
    expect(s.puts).toHaveLength(1);
    expect(s.puts[0]!.options.expiration).toBe(Math.floor(EXP / 1000));
    expect(s.puts[0]!.options.metadata.version).toBe(`${BASE}.r1`);
    const cat = JSON.parse(s.puts[0]!.value) as Catalog;
    expect(cat.expiresAt).toBe(catalog([]).expiresAt);
    expect(cat.sourceFetchedAt).toBe(catalog([]).sourceFetchedAt);
    const d = s.store.dump();
    expect(d[enrichDayKey(DATE)]).toBe(4);
    expect(d[KEYS.day(DATE)]).toBeUndefined(); // 通常90・検証80・day.soleは動かさない
    // 共有1秒間隔
    for (let i = 1; i < s.sendTimes.length; i++) expect(s.sendTimes[i]! - s.sendTimes[i - 1]!).toBeGreaterThanOrEqual(1000);
  });

  it('同じ5分枠・過去枠の重複Cronは永続的に抑止（同時到着・DO状態に記録）', async () => {
    const s = setup();
    const [a, b] = await Promise.all([s.r.enrich(ST), s.r.enrich(ST)]);
    expect(a.kind).toBe('enriched');
    expect(b).toEqual({ kind: 'skip', reason: 'duplicate' });
    expect(await s.r.enrich(ST)).toEqual({ kind: 'skip', reason: 'duplicate' });
    expect(await s.r.enrich(ST - 2 * SLOT)).toEqual({ kind: 'skip', reason: 'duplicate' });
    expect(s.calls).toHaveLength(4);
    expect(s.store.dump()[ENRICH_LAST_SLOT_KEY]).toBe(Math.floor(ST / SLOT));
    const out = await s.r.enrich(ST + SLOT);
    expect(out.kind).toBe('enriched');
    expect(s.calls.map((c) => (c as Wp).id).slice(4)).toEqual([5, 6, 7, 8]);
  });

  it('UTC分35の枠では予告付与しない・上流無効は上流0', async () => {
    const s = setup();
    expect(await s.r.enrich(Date.parse('2026-12-17T04:35:00Z'))).toEqual({ kind: 'skip', reason: 'hourly_slot' });
    const d = setup({ enabled: false });
    expect(await d.r.enrich(ST)).toEqual({ kind: 'skip', reason: 'upstream_disabled' });
    expect(s.calls).toHaveLength(0);
    expect(d.calls).toHaveLength(0);
  });

  it('確認済み（両方なし含む）は同じ系列内で再取得せず、全件済なら上流0', async () => {
    const s = setup({ items: [work(1), work(2), work(3), work(4), work(5), work(6)], wp: (req) => wpOk(req, false, null) });
    const a = await s.r.enrich(ST);
    expect(a).toEqual({ kind: 'enriched', checked: 4, changed: 0, stopped: null });
    expect(s.state()).toBeUndefined(); // 変更なし: r更新・KV反映なし
    expect(s.puts).toHaveLength(0);
    await s.r.enrich(ST + SLOT);
    expect(s.calls.map((c) => (c as Wp).id)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(await s.r.enrich(ST + 2 * SLOT)).toEqual({ kind: 'skip', reason: 'all_checked' });
    expect(s.calls).toHaveLength(6);
  });

  it('前版に片方ある作品も確認し、照会で得られない欄の既存有効値は維持', async () => {
    const s = setup({
      items: [work(1, { youtubeTrailerId: 'zzzzzzzzzzz' }), work(2, { soleJpService: 'hulu' })],
      wp: (req) => (req.id === 1 ? wpOk(req, true, null) : wpOk(req, false, TRAILER)),
    });
    await s.r.enrich(ST);
    expect(s.calls).toHaveLength(2);
    const [w1, w2] = s.latestItems();
    expect(w1).toMatchObject({ youtubeTrailerId: 'zzzzzzzzzzz', soleJpService: 'netflix' });
    expect(w2).toMatchObject({ soleJpService: 'hulu', youtubeTrailerId: TRAILER });
  });

  it('全ユーザー合計1000送信予約/JST日（旧day.soleも合算）。上限なら上流0、翌JST日は再開', async () => {
    const s = setup();
    s.store.transaction((tx) => {
      tx.put(enrichDayKey(DATE), ENRICH_DAILY_LIMIT - 3);
      tx.put(KEYS.day(DATE), { date: DATE, total: 5, normal: 5, verify: 0, sole: 2 });
    });
    const out = await s.r.enrich(ST);
    expect(out).toEqual({ kind: 'enriched', checked: 1, changed: 1, stopped: 'budget' });
    expect(s.calls).toHaveLength(1);
    expect(s.store.dump()[enrichDayKey(DATE)]).toBe(ENRICH_DAILY_LIMIT - 2);
    expect(s.store.dump()[KEYS.day(DATE)]).toEqual({ date: DATE, total: 5, normal: 5, verify: 0, sole: 2 });
    expect(await s.r.enrich(ST + SLOT)).toEqual({ kind: 'skip', reason: 'budget' });
    expect(s.calls).toHaveLength(1);
    // JST翌日（日跨ぎ）は新しい日の枠。前日のカウンターは掃除される。
    const next = Date.parse('2026-12-17T15:05:00Z');
    s.setClock(next + 1000);
    const b = await s.r.enrich(next);
    expect(b.kind).toBe('enriched');
    expect(s.store.dump()[enrichDayKey('2026-12-18')]).toBe(4);
    expect(s.store.dump()[enrichDayKey(DATE)]).toBeUndefined();
  });

  it('上流429は共有notBeforeを延長して即停止（その作品は未確認のまま）。待機中は上流0', async () => {
    const retryAt = ST + 600_000;
    const s = setup({ wp: (req, n) => (n === 2 ? { ok: false, error: { kind: 'rate_limited', retryAt } } : wpOk(req)) });
    const out = await s.r.enrich(ST);
    expect(out).toEqual({ kind: 'enriched', checked: 2, changed: 1, stopped: 'rate_limited' });
    expect(s.calls).toHaveLength(2);
    expect(s.store.dump()[KEYS.notBefore]).toBe(retryAt);
    expect(s.progress()!.done).toEqual(['movie:1']);
    expect(await s.r.enrich(ST + SLOT)).toEqual({ kind: 'skip', reason: 'rate_limited' });
    expect(s.calls).toHaveLength(2);
    s.setClock(retryAt + 1);
    await s.r.enrich(ST + 3 * SLOT);
    expect((s.calls[2] as Wp).id).toBe(2); // 429の作品から再開
  });

  it('失敗作品は上限回数で確認済み扱いにし、後続が永久停止しない', async () => {
    const s = setup({ items: [work(1), work(2)], wp: (req) => (req.id === 1 ? { ok: false, error: { kind: 'server' } } : wpOk(req)) });
    await s.r.enrich(ST);
    expect(s.progress()!.failed).toEqual({ 'movie:1': 1 });
    await s.r.enrich(ST + SLOT);
    expect(s.progress()!.done).toEqual(['movie:2', 'movie:1']);
    expect(await s.r.enrich(ST + 2 * SLOT)).toEqual({ kind: 'skip', reason: 'all_checked' });
    expect(s.calls.map((c) => (c as Wp).id)).toEqual([1, 2, 1]);
  });

  it('r番号が変わっても進捗はリセットせず、通常補充で末尾に増えた作品へ続く', async () => {
    const s = setup({ items: [work(1), work(2), work(3), work(4)] });
    await s.r.enrich(ST);
    // 通常補充がr2で末尾に追加した状態（DO状態がKVより新しい）。
    const st = s.state()!;
    const cat = JSON.parse(st.body) as Catalog;
    const r2 = { ...cat, version: `${BASE}.r2`, items: [...cat.items, work(5), work(6)] };
    s.store.transaction((tx) => tx.put(KEYS.refillState, { ...st, version: r2.version, body: JSON.stringify(r2) }));
    await s.r.enrich(ST + SLOT);
    expect(s.calls.map((c) => (c as Wp).id)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(s.state()!.version).toBe(`${BASE}.r3`);
    expect(s.latestItems().map((w) => w.id)).toEqual([1, 2, 3, 4, 5, 6]); // 巻き戻さない
  });

  it('期限切れは上流0で進捗を掃除。進捗の期限はalarm対象', async () => {
    const s = setup();
    await s.r.enrich(ST);
    expect(nextRefillExpiry(s.store)).toBe(EXP);
    const late = EXP + SLOT;
    s.setClock(late + 1000);
    const out = await s.r.enrich(late);
    expect(out.kind).toBe('skip');
    expect(s.calls).toHaveLength(4);
    expect(s.progress()).toBeUndefined();
    expect(s.state()).toBeUndefined();
  });

  it('通常ジョブ実行中（jobRunning）は上流0', async () => {
    const s = setup();
    const job: JobRecord = { kind: 'normal', date: DATE, createdAt: ST, expiresAt: ST + 900e3, status: 'active', reason: null, used: 0, retriesUsed: 0, inflight: null, nextStepAt: ST, endedAt: null };
    s.store.transaction((tx) => tx.put(KEYS.job(DATE, 'normal'), job));
    expect(await s.r.enrich(ST)).toEqual({ kind: 'skip', reason: 'busy' });
    expect(s.calls).toHaveLength(0);
  });

  it('同時の補充と直列化され、付与の後に補充が最新版へ追記する（巻き戻しなし）', async () => {
    const s = setup({ items: [work(1), work(2)] });
    const a = s.r.enrich(ST);
    const b = s.r.enrich(ST + SLOT);
    await Promise.all([a, b]);
    expect(s.state()!.version).toBe(`${BASE}.r1`);
    expect(s.latestItems().every((w) => w.youtubeTrailerId === TRAILER)).toBe(true);
  });
});
