import { describe, expect, it } from 'vitest';
import { ALLOWED_IMAGE_BASE_URL } from '../src/domain/types';
import {
  Coordinator,
  DAILY_LIMIT,
  KEYS,
  NORMAL_DAILY_LIMIT,
  NORMAL_JOB_LIMIT,
  VERIFY_BASE_LIMIT,
  VERIFY_JOB_LIMIT,
  createMemoryStore,
  type AlarmPlan,
  type CoordinatorStore,
  type DayRecord,
  type JobRecord,
  type KvWritePort,
  type PublishRecord,
  type StoreTx,
  type VerifySamplePlan,
  MAX_CURSOR_PAGE,
  MAX_LIVE_EXECUTION_MS,
  MAX_WORK_STATE_BYTES,
} from '../worker/coordinator';
import { readCatalog } from '../worker/read-catalog';
import { createTmdbAdapter, type TmdbRequest } from '../worker/tmdb-adapter';
import type { CatalogKvMetadata, KvReadPort } from '../worker/types';

const D1 = '2026-12-10';
const D2 = '2026-12-11';
const T0 = Date.parse(`${D1}T03:00:00+09:00`);
const DAY = 24 * 3600_000;

// ---- 上流モック（実送信はしない。呼出回数を数える） ----

type Handler = (url: URL, n: number) => Response | Promise<Response>;

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

interface Opts {
  movieGenre?: number;
  tvGenre?: number;
  providerName?: string;
  totalPages?: (slot: string) => number;
  override?: (url: URL, n: number) => Response | Promise<Response> | null;
}

function slotOf(url: URL): string {
  const mt = url.pathname.endsWith('/movie') ? 'movie' : 'tv';
  return url.searchParams.has('with_genres') ? (mt === 'movie' ? 'animeMovie' : 'animeTv') : mt;
}

function tmdbHandler(o: Opts = {}): Handler {
  return (url, n) => {
    const ov = o.override?.(url, n);
    if (ov) return ov;
    const p = url.pathname;
    if (p.startsWith('/3/watch/providers/')) {
      return json({ results: [{ provider_id: 8, provider_name: o.providerName ?? 'Netflix' }, { provider_id: 1796, provider_name: 'Netflix basic with Ads' }] });
    }
    if (p === '/3/genre/movie/list') return json({ genres: [{ id: o.movieGenre ?? 16, name: 'アニメーション' }, { id: 18, name: 'ドラマ' }] });
    if (p === '/3/genre/tv/list') return json({ genres: [{ id: o.tvGenre ?? 16, name: 'アニメーション' }, { id: 18, name: 'ドラマ' }] });
    if (p === '/3/configuration') return json({ images: { secure_base_url: ALLOWED_IMAGE_BASE_URL, poster_sizes: ['w185', 'w342'] } });
    if (p.startsWith('/3/discover/')) {
      const slot = slotOf(url);
      const page = Number(url.searchParams.get('page'));
      const total = o.totalPages?.(slot) ?? 5;
      const mt = p.endsWith('/movie') ? 'movie' : 'tv';
      const anime = slot.startsWith('anime');
      const results =
        page > total
          ? []
          : [1, 2].map((i) => {
              const id = (anime ? 50000 : 10000) + page * 100 + i;
              return mt === 'movie'
                ? { id, title: `映画${id}`, original_title: 'x', overview: 'o', poster_path: null, release_date: '2020-01-01', genre_ids: anime ? [16] : [18], adult: false }
                : { id, name: `番組${id}`, original_name: 'x', overview: 'o', poster_path: null, first_air_date: '2020-01-01', genre_ids: anime ? [16] : [18], origin_country: anime ? ['JP'] : ['US'], adult: false };
            });
      return json({ page, total_pages: total, total_results: total * 2, results });
    }
    return json({ status_message: 'unexpected' }, 404);
  };
}

function mockUpstream(handler: Handler) {
  const calls: URL[] = [];
  const fetch = async (input: string, _init: RequestInit): Promise<Response> => {
    const url = new URL(input);
    calls.push(url);
    return handler(url, calls.length);
  };
  return { fetch, calls };
}

// ---- KVモック ----

function memoryKv() {
  const data = new Map<string, { value: string; options: { expiration: number; metadata: CatalogKvMetadata } }>();
  const puts: string[] = [];
  let gate: ((key: string) => Promise<void>) | null = null;
  const writer: KvWritePort = {
    async put(key, value, options) {
      puts.push(key);
      if (gate) await gate(key);
      data.set(key, { value, options });
    },
  };
  const reader: KvReadPort = {
    async getWithMetadata(key) {
      const e = data.get(key);
      return e ? { value: new Response(e.value).body!, metadata: e.options.metadata } : { value: null, metadata: null };
    },
  };
  return {
    writer,
    reader,
    data,
    puts,
    setGate(g: ((key: string) => Promise<void>) | null) {
      gate = g;
    },
  };
}

// ---- 環境 ----

interface Env {
  store: CoordinatorStore & { dump(): Record<string, unknown> };
  clock: { t: number };
  up: ReturnType<typeof mockUpstream>;
  kv: ReturnType<typeof memoryKv>;
  logs: Record<string, unknown>[];
  /** trueを返したputで例外（transactionは巻き戻る）。 */
  fault: { put: ((key: string, value: unknown) => boolean) | null };
  make(opts?: { token?: string; enabled?: boolean; verifyDate?: string | null; verifyPlan?: VerifySamplePlan | null }): Coordinator;
}

function faultyStore(base: CoordinatorStore & { dump(): Record<string, unknown> }, fault: Env['fault']) {
  return {
    dump: () => base.dump(),
    transaction<T>(fn: (tx: StoreTx) => T): T {
      return base.transaction((tx) =>
        fn({
          ...tx,
          put: (k, v) => {
            if (fault.put?.(k, v)) throw new Error('injected storage failure');
            tx.put(k, v);
          },
        }),
      );
    },
  };
}

function setup(handler: Handler = tmdbHandler(), start = T0): Env {
  const fault: Env['fault'] = { put: null };
  const logs: Record<string, unknown>[] = [];
  const store = faultyStore(createMemoryStore(), fault);
  const clock = { t: start };
  const up = mockUpstream(handler);
  const kv = memoryKv();
  let seq = 0;
  let inst = 0;
  return {
    store,
    clock,
    up,
    kv,
    logs,
    fault,
    make(opts = {}) {
      inst++;
      return new Coordinator({
        store,
        instanceToken: opts.token ?? `inst-${inst}`,
        now: () => clock.t,
        random: () => 0.5,
        newId: () => `a${++seq}`,
        gate: { enabled: opts.enabled ?? true, verifyDate: opts.verifyDate ?? null },
        createAdapter: () => createTmdbAdapter({ fetch: up.fetch, apiToken: 'test-token', now: () => clock.t }),
        kv: kv.writer,
        log: (e) => logs.push({ ...e }),
        ...(opts.verifyPlan !== undefined ? { verifyPlan: opts.verifyPlan } : {}),
      });
    },
  };
}

/** alarmを順に発火させる（時計はalarm時刻へ進める）。 */
async function drain(env: Env, c: Coordinator, plan: AlarmPlan, max = 300): Promise<number> {
  let alarms = 0;
  let p = plan;
  while (p.kind === 'set' && alarms < max) {
    env.clock.t = Math.max(env.clock.t, p.at);
    p = await c.onAlarm();
    alarms++;
  }
  return alarms;
}

function job(env: Env, date: string, kind: 'normal' | 'verify'): JobRecord | undefined {
  return env.store.dump()[KEYS.job(date, kind)] as JobRecord | undefined;
}
function day(env: Env, date: string): DayRecord | undefined {
  return env.store.dump()[KEYS.day(date)] as DayRecord | undefined;
}
function cursors(env: Env): Record<string, number> {
  const d = env.store.dump();
  return Object.fromEntries(['movie', 'tv', 'animeMovie', 'animeTv'].map((s) => [s, (d[`cursor:${s}`] as { nextPage: number } | undefined)?.nextPage ?? 0]));
}
function discoverPages(env: Env, slot: string): number[] {
  return env.up.calls.filter((u) => u.pathname.startsWith('/3/discover/') && slotOf(u) === slot).map((u) => Number(u.searchParams.get('page')));
}
function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

// ---- 試験 ----

describe('既定安全', () => {
  it('ENABLE_UPSTREAM未指定/Secret不在(enabled=false)なら0呼出・KV0', async () => {
    const env = setup();
    const c = env.make({ enabled: false, verifyDate: D1 });
    const plan = c.register();
    await drain(env, c, plan);
    await c.onAlarm();
    expect(env.up.calls).toHaveLength(0);
    expect(env.kv.puts).toHaveLength(0);
    expect(job(env, D1, 'normal')?.status).toBe('skipped');
    expect(job(env, D1, 'normal')?.reason).toBe('upstream_disabled');
  });
});

describe('通常ジョブ', () => {
  it('provider2/genre2/config1/discover10=15回、KVへ日付キー1put、cursor前進、作品情報破棄', async () => {
    const env = setup();
    const c = env.make();
    await drain(env, c, c.register());
    expect(env.up.calls).toHaveLength(15);
    expect(env.up.calls.filter((u) => u.pathname.startsWith('/3/discover/'))).toHaveLength(10);
    // 確認したNetflix ID(8)だけを使い、広告付き(1796)は混ぜない
    for (const u of env.up.calls.filter((x) => x.pathname.startsWith('/3/discover/'))) {
      expect(u.searchParams.get('with_watch_providers')).toBe('8');
    }
    const anime = env.up.calls.filter((u) => u.searchParams.has('with_genres'));
    expect(anime).toHaveLength(4);
    expect(anime.every((u) => u.searchParams.get('with_genres') === '16' && u.searchParams.get('with_origin_country') === 'JP')).toBe(true);
    expect(env.kv.puts).toEqual([`catalog:jp:${D1}`]);
    const stored = env.kv.data.get(`catalog:jp:${D1}`)!;
    expect(new TextEncoder().encode(JSON.stringify(stored.options.metadata)).byteLength).toBeLessThanOrEqual(1024);
    expect(stored.options.expiration).toBe(Math.floor((T0 + 72 * 3600_000) / 1000)); // 絶対expiration
    expect(job(env, D1, 'normal')?.status).toBe('succeeded');
    expect((env.store.dump()[KEYS.publish(D1)] as PublishRecord).status).toBe('succeeded');
    expect(cursors(env)).toEqual({ movie: 4, tv: 4, animeMovie: 3, animeTv: 3 });
    expect(Object.keys(env.store.dump()).filter((k) => k.startsWith('work:'))).toEqual([]);
    expect(day(env, D1)).toMatchObject({ total: 15, normal: 15, verify: 0 });
  });

  it('送信間隔は最低1秒（早いalarmは送信せず再設定）', async () => {
    const env = setup();
    const c = env.make();
    c.register();
    await c.onAlarm();
    expect(env.up.calls).toHaveLength(1);
    env.clock.t += 500;
    const p = await c.onAlarm();
    expect(env.up.calls).toHaveLength(1);
    expect(p).toEqual({ kind: 'set', at: T0 + 1000 });
  });

  it('同日の再登録・手動再実行でも予算をリセットしない', async () => {
    const env = setup();
    const c = env.make();
    await drain(env, c, c.register());
    const c2 = env.make();
    await drain(env, c2, c2.register());
    await c2.onAlarm();
    expect(env.up.calls).toHaveLength(15);
    expect(env.kv.puts).toHaveLength(1);
  });

  it('movie/tvのAnimation IDが違えば当日停止し、discover0回', async () => {
    const env = setup(tmdbHandler({ tvGenre: 99 }));
    const c = env.make();
    await drain(env, c, c.register());
    expect(env.up.calls).toHaveLength(4);
    expect(job(env, D1, 'normal')).toMatchObject({ status: 'failed', reason: 'animation_genre_mismatch' });
    expect(env.kv.puts).toHaveLength(0);
  });

  it('許可リストの社名が1社も無ければ停止（全滅は閉じる）', async () => {
    const env = setup(tmdbHandler({ providerName: 'Netflix Japan' }));
    const c = env.make();
    await drain(env, c, c.register());
    expect(env.up.calls).toHaveLength(1);
    expect(job(env, D1, 'normal')?.reason).toBe('jp_provider_not_found_movie');
    expect(env.kv.puts).toHaveLength(0);
  });

  const multi = (url: URL) =>
    url.pathname.startsWith('/3/watch/providers/')
      ? json({
          results: [
            { provider_id: 9, provider_name: 'Amazon Prime Video' },
            { provider_id: 84, provider_name: 'U-NEXT' },
            { provider_id: 1796, provider_name: 'Netflix basic with Ads' },
            { provider_id: 15, provider_name: 'Hulu' },
            { provider_id: 1860, provider_name: 'ABEMA' },
            { provider_id: 8, provider_name: 'Netflix' },
            { provider_id: 2100, provider_name: 'Amazon Prime Video with Ads' },
          ],
        })
      : null;

  it('複数社を追加リクエストなしでOR指定し、catalog.providerIdsに全て格納', async () => {
    const base = tmdbHandler();
    const env = setup((u, n) => multi(u) ?? base(u, n));
    const c = env.make();
    await drain(env, c, c.register());
    expect(env.up.calls).toHaveLength(15);
    const disc = env.up.calls.filter((u) => u.pathname.startsWith('/3/discover/'));
    expect(disc).toHaveLength(10);
    for (const u of disc) {
      expect(u.searchParams.get('with_watch_providers')).toBe('8|9|84|15|1860');
      expect(u.searchParams.get('watch_region')).toBe('JP');
      expect(u.searchParams.get('with_watch_monetization_types')).toBe('flatrate');
      expect(u.searchParams.get('language')).toBe('ja-JP');
    }
    const cat = JSON.parse(env.kv.data.get(`catalog:jp:${D1}`)!.value) as { providerIds: unknown };
    expect(cat.providerIds).toEqual({ movie: [8, 9, 84, 15, 1860], tv: [8, 9, 84, 15, 1860] });
  });

  it('Netflixが無くても他社で継続', async () => {
    const base = tmdbHandler();
    const env = setup((u, n) =>
      u.pathname.startsWith('/3/watch/providers/') ? json({ results: [{ provider_id: 15, provider_name: 'Hulu' }] }) : base(u, n),
    );
    const c = env.make();
    await drain(env, c, c.register());
    expect(job(env, D1, 'normal')?.status).toBe('succeeded');
    const disc = env.up.calls.filter((u) => u.pathname.startsWith('/3/discover/'));
    expect(disc.every((u) => u.searchParams.get('with_watch_providers') === '15')).toBe(true);
  });

  it('旧形式（単一number）で保存された進行中jobもそのまま継続できる', async () => {
    const env = setup();
    const c = env.make();
    c.register();
    await c.onAlarm(); // providers:movie
    env.clock.t += 1000;
    await c.onAlarm(); // providers:tv
    env.store.transaction((tx) => {
      const w = tx.get(KEYS.work(D1, 'normal')) as { providers: unknown };
      tx.put(KEYS.work(D1, 'normal'), { ...w, providers: { movie: 8, tv: 8 } });
    });
    env.clock.t += 1000;
    await drain(env, c, { kind: 'set', at: env.clock.t });
    expect(job(env, D1, 'normal')?.status).toBe('succeeded');
    expect(env.up.calls.filter((u) => u.pathname.startsWith('/3/watch/providers/'))).toHaveLength(2);
    const cat = JSON.parse(env.kv.data.get(`catalog:jp:${D1}`)!.value) as { providerIds: unknown };
    expect(cat.providerIds).toEqual({ movie: [8], tv: [8] });
  });
});

describe('cursor', () => {
  it('max25循環・同日重複なし・前回0件でも翌日page1', async () => {
    const totals: Record<string, number> = { movie: 4, tv: 2, animeMovie: 0, animeTv: 30 };
    const env = setup(tmdbHandler({ totalPages: (s) => totals[s]! }));
    let c = env.make();
    await drain(env, c, c.register());
    expect(discoverPages(env, 'movie')).toEqual([1, 2, 3]);
    expect(discoverPages(env, 'tv')).toEqual([1, 2]); // 3ページ目は1に戻り重複になるので呼ばない
    expect(discoverPages(env, 'animeMovie')).toEqual([1]);
    expect(cursors(env)).toEqual({ movie: 4, tv: 1, animeMovie: 1, animeTv: 3 });

    env.up.calls.length = 0;
    env.clock.t = T0 + DAY;
    c = env.make();
    await drain(env, c, c.register());
    expect(discoverPages(env, 'movie')).toEqual([4, 1, 2]);
    expect(discoverPages(env, 'animeMovie')).toEqual([1]);
    expect(discoverPages(env, 'animeTv')).toEqual([3, 4]);
    expect(cursors(env)).toEqual({ movie: 3, tv: 1, animeMovie: 1, animeTv: 5 });
  });

  it('cursorは25で巻き戻さず、毎時補充で進んだ位置から初回ジョブが引き継ぐ', async () => {
    expect(MAX_CURSOR_PAGE).toBe(500);
    const env = setup(tmdbHandler({ totalPages: () => 100 }));
    env.store.transaction((tx) => tx.put(KEYS.cursor('movie'), { nextPage: 24 }));
    env.store.transaction((tx) => tx.put(KEYS.cursor('tv'), { nextPage: 120 })); // 旧上限25超・totalPages超
    const c = env.make();
    await drain(env, c, c.register());
    expect(discoverPages(env, 'movie')).toEqual([24, 25, 26]);
    expect(cursors(env).movie).toBe(27);
    expect(discoverPages(env, 'tv')[0]).toBe(120);
  });

  it('min(500, totalPages)の末尾の次はpage1へ循環する', async () => {
    const env = setup(tmdbHandler({ totalPages: (s) => (s === 'movie' ? 1000 : 60) }));
    env.store.transaction((tx) => {
      tx.put(KEYS.cursor('movie'), { nextPage: 499 });
      tx.put(KEYS.cursor('tv'), { nextPage: 59 });
      tx.put(KEYS.cursor('animeTv'), { nextPage: 501 }); // 上限超の不正値は1から
    });
    const c = env.make();
    await drain(env, c, c.register());
    expect(discoverPages(env, 'movie')).toEqual([499, 500, 1]);
    expect(discoverPages(env, 'tv')).toEqual([59, 60, 1]);
    expect(discoverPages(env, 'animeTv')).toEqual([1, 2]);
    expect(cursors(env)).toMatchObject({ movie: 2, tv: 2 });
  });

  it('正常200の範囲縮小は枠を終えて翌日cursor1、補充取得なしで公開', async () => {
    const env = setup(tmdbHandler({ totalPages: (s) => (s === 'movie' ? 3 : 5) }));
    env.store.transaction((tx) => tx.put(KEYS.cursor('movie'), { nextPage: 5 }));
    const c = env.make();
    await drain(env, c, c.register());
    expect(discoverPages(env, 'movie')).toEqual([5]);
    expect(cursors(env).movie).toBe(1);
    expect(env.kv.puts).toHaveLength(1);
  });

  it('不明4xxは当日失敗・公開なし・該当枠だけ翌日page1', async () => {
    const env = setup(
      tmdbHandler({
        override: (u) => (u.pathname === '/3/discover/tv' && !u.searchParams.has('with_genres') ? json({}, 422) : null),
      }),
    );
    env.store.transaction((tx) => {
      tx.put(KEYS.cursor('tv'), { nextPage: 4 });
      tx.put(KEYS.cursor('movie'), { nextPage: 2 });
    });
    const c = env.make();
    await drain(env, c, c.register());
    expect(job(env, D1, 'normal')).toMatchObject({ status: 'failed', reason: 'upstream_client' });
    expect(env.kv.puts).toHaveLength(0);
    expect(cursors(env)).toMatchObject({ tv: 1, movie: 2 }); // movieは進めない
    expect(env.up.calls).toHaveLength(9); // 5 + movie3 + tv1、以後0
  });
});

describe('再試行と429', () => {
  it('5xx/通信は同じ論理要求に1回だけ、2回失敗で終了（有限）', async () => {
    const env = setup(tmdbHandler({ override: (u) => (u.pathname === '/3/configuration' ? json({}, 503) : null) }));
    const c = env.make();
    await drain(env, c, c.register());
    expect(env.up.calls.filter((u) => u.pathname === '/3/configuration')).toHaveLength(2);
    expect(env.up.calls).toHaveLength(6);
    expect(job(env, D1, 'normal')).toMatchObject({ status: 'failed', reason: 'retry_exhausted_server' });
  });

  it('共有再試行は通常3回まで。4回目の失敗で終了し、合計<=18', async () => {
    const failedOnce = new Set<string>();
    const env = setup(
      tmdbHandler({
        override: (u) => {
          if (!u.pathname.startsWith('/3/discover/')) return null;
          const k = u.toString();
          if (failedOnce.has(k)) return null;
          failedOnce.add(k);
          if (failedOnce.size > 4) return null;
          return Promise.reject(new TypeError('network down'));
        },
      }),
    );
    const c = env.make();
    await drain(env, c, c.register());
    const j = job(env, D1, 'normal')!;
    expect(j).toMatchObject({ status: 'failed', reason: 'retry_exhausted_network', retriesUsed: 3 });
    expect(env.up.calls.length).toBeLessThanOrEqual(NORMAL_JOB_LIMIT);
    expect(env.kv.puts).toHaveLength(0);
  });

  it('再試行は2秒+jitter後のalarmだけで送る', async () => {
    let n = 0;
    const env = setup(tmdbHandler({ override: (u) => (u.pathname.startsWith('/3/watch') && ++n === 1 ? json({}, 500) : null) }));
    const c = env.make();
    c.register();
    const p = await c.onAlarm();
    expect(p).toEqual({ kind: 'set', at: T0 + 2500 });
    env.clock.t = T0 + 1500;
    await c.onAlarm();
    expect(env.up.calls).toHaveLength(1);
  });

  it('429は両ジョブ終了＋notBefore永続、翌日もnotBefore前なら0回', async () => {
    const env = setup(
      tmdbHandler({ override: (u) => (u.pathname === '/3/genre/movie/list' ? json({}, 429, { 'Retry-After': String(2 * 86400) }) : null) }),
    );
    const plan: VerifySamplePlan = { id: 't', requests: [{ kind: 'configuration' }] };
    const c = env.make({ verifyDate: D1, verifyPlan: plan });
    await drain(env, c, c.register());
    expect(env.up.calls).toHaveLength(3);
    expect(job(env, D1, 'normal')?.status).toBe('rate_limited');
    expect(job(env, D1, 'verify')?.status).toBe('rate_limited');
    expect(env.store.dump()[KEYS.notBefore]).toBe(T0 + 2000 + 2 * 86400_000);

    env.clock.t = T0 + DAY;
    const c2 = env.make(); // 再起動後も永続
    await drain(env, c2, c2.register());
    expect(env.up.calls).toHaveLength(3);
    expect(job(env, D2, 'normal')).toMatchObject({ status: 'skipped', reason: 'not_before' });
  });
});

describe('期限・日跨ぎ', () => {
  it('15分失効後は送信しない（予算返却なし）', async () => {
    const env = setup();
    const c = env.make();
    c.register();
    await c.onAlarm();
    env.clock.t = T0 + 15 * 60_000;
    await c.onAlarm();
    expect(env.up.calls).toHaveLength(1);
    expect(job(env, D1, 'normal')).toMatchObject({ status: 'expired', used: 1 });
  });

  it('JST日付を跨いだら送信しない', async () => {
    const start = Date.parse(`${D1}T23:59:58+09:00`);
    const env = setup(tmdbHandler(), start);
    const c = env.make();
    c.register();
    await c.onAlarm();
    env.clock.t = start + 3000;
    await c.onAlarm();
    expect(env.up.calls).toHaveLength(1);
    expect(job(env, D1, 'normal')?.status).toBe('expired');
  });

  it('送信中に失効したら結果を破棄する', async () => {
    const env = setup(
      tmdbHandler({
        override: () => {
          env.clock.t = T0 + 16 * 60_000;
          return null;
        },
      }),
    );
    const c = env.make();
    await drain(env, c, c.register());
    expect(env.up.calls).toHaveLength(1);
    expect(job(env, D1, 'normal')).toMatchObject({ status: 'expired', used: 1 });
  });
});

describe('重複通知と再起動', () => {
  it('実行中の重複alarm（同じinstance）は送信も変更もしない', async () => {
    const gate = deferred<Response>();
    let first = true;
    const env = setup(
      tmdbHandler({
        override: () => {
          if (!first) return null;
          first = false;
          return gate.promise;
        },
      }),
    );
    const c = env.make();
    c.register();
    const running = c.onAlarm();
    await Promise.resolve();
    env.clock.t += 5000;
    expect(await c.onAlarm()).toEqual({ kind: 'noop' });
    expect(await c.onAlarm()).toEqual({ kind: 'noop' });
    expect(env.up.calls).toHaveLength(1);
    gate.resolve(tmdbHandler()(new URL('https://api.themoviedb.org/3/watch/providers/movie'), 1) as Response);
    await running;
    expect(job(env, D1, 'normal')?.status).toBe('active');
    await drain(env, c, { kind: 'set', at: env.clock.t });
    expect(env.up.calls).toHaveLength(15);
  });

  it('consumedのまま再起動したらunknownで失敗終了し、再送・返却しない', async () => {
    const env = setup(tmdbHandler({ override: () => new Promise<Response>(() => {}) })); // 応答前に停止
    const c = env.make();
    c.register();
    void c.onAlarm();
    await Promise.resolve();
    expect(env.up.calls).toHaveLength(1);
    env.clock.t += 2000;
    const c2 = env.make(); // 新しいinstanceToken
    await drain(env, c2, await c2.onAlarm());
    expect(env.up.calls).toHaveLength(1);
    expect(job(env, D1, 'normal')).toMatchObject({ status: 'failed', reason: 'attempt_unknown_after_restart', used: 1 });
    const att = env.store.dump()[KEYS.attempt(D1, 'a1')] as { status: string };
    expect(att.status).toBe('unknown');
    expect(day(env, D1)?.total).toBe(1);
  });
});

describe('KV put前後の停止と順序', () => {
  it('put送信中に停止→再起動後もputしない（publishAttemptConsumed）', async () => {
    const env = setup();
    env.kv.setGate(() => new Promise(() => {})); // putが戻らない＝停止を模擬
    const c = env.make();
    const p = c.register();
    void drain(env, c, p);
    for (let i = 0; i < 200 && env.kv.puts.length === 0; i++) await new Promise((r) => setTimeout(r, 0));
    expect(env.kv.puts).toHaveLength(1);
    expect(cursors(env)).toEqual({ movie: 4, tv: 4, animeMovie: 3, animeTv: 3 }); // 同じtransactionで記録
    env.kv.setGate(null);
    const c2 = env.make();
    await drain(env, c2, await c2.onAlarm());
    expect(env.kv.puts).toHaveLength(1);
    expect((env.store.dump()[KEYS.publish(D1)] as PublishRecord).status).toBe('unknown');
    expect(job(env, D1, 'normal')?.reason).toBe('publish_unknown_after_restart');
    expect(env.up.calls).toHaveLength(15);
  });

  it('put前の失効は書込開始を拒否', async () => {
    const env = setup();
    const c = env.make();
    let p = c.register();
    while (env.up.calls.length < 15 && p.kind === 'set') {
      env.clock.t = Math.max(env.clock.t, p.at);
      p = await c.onAlarm();
    }
    expect(env.up.calls).toHaveLength(15);
    expect(job(env, D1, 'normal')?.status).toBe('active');
    env.clock.t = T0 + 15 * 60_000; // 公開alarmの前に失効
    await drain(env, c, { kind: 'set', at: env.clock.t });
    expect(env.kv.puts).toHaveLength(0);
    expect(env.store.dump()[KEYS.publish(D1)]).toBeUndefined();
    expect(job(env, D1, 'normal')?.status).toBe('expired');
  });

  it('日付逆順完了：遅れた旧日putは翌日の版を上書きしない', async () => {
    const env = setup();
    const hold = deferred();
    env.kv.setGate((key) => (key.endsWith(D1) ? hold.promise : Promise.resolve()));
    const c = env.make();
    const d1 = drain(env, c, c.register());
    for (let i = 0; i < 200 && env.kv.puts.length === 0; i++) await new Promise((r) => setTimeout(r, 0));
    expect(env.kv.puts).toEqual([`catalog:jp:${D1}`]);

    env.clock.t = T0 + DAY;
    await drain(env, c, c.register());
    expect(env.kv.data.has(`catalog:jp:${D2}`)).toBe(true);
    const d2Value = env.kv.data.get(`catalog:jp:${D2}`)!.value;
    hold.resolve();
    await d1;
    expect(env.kv.data.get(`catalog:jp:${D2}`)!.value).toBe(d2Value);
    // 1日保留されたputはMAX_LIVE_EXECUTION_MSを越えたため翌日のalarmで結果不明として終了済み。
    // 遅着した完了は状態へ反映しない（再putもしない）。
    expect(job(env, D1, 'normal')).toMatchObject({ status: 'failed', reason: 'publish_unknown_live_deadline' });
    expect((env.store.dump()[KEYS.publish(D1)] as PublishRecord).status).toBe('unknown');
    expect(env.kv.puts.filter((k) => k.endsWith(D1))).toHaveLength(1);
    // 読取りは新しい日付を返し、上流0
    const before = env.up.calls.length;
    const res = await readCatalog(new Request('https://x.test/api/catalog'), { kv: env.kv.reader, now: () => env.clock.t });
    expect(res.status).toBe(200);
    expect(JSON.parse(await res.text()).jobDateJst).toBe(D2);
    expect(env.up.calls.length).toBe(before);
  });
});

describe('検証ジョブ', () => {
  it('標本計画が未確定（本番既定）なら有効化を拒否し0回', async () => {
    const env = setup();
    const c = env.make({ verifyDate: D1 });
    await drain(env, c, c.register());
    expect(job(env, D1, 'verify')).toMatchObject({ status: 'refused', reason: 'verify_sample_plan_not_fixed', used: 0 });
    expect(day(env, D1)).toMatchObject({ verify: 0 });
  });

  it('VERIFY_DATEと違う日は登録しない', async () => {
    const env = setup();
    const c = env.make({ verifyDate: D2, verifyPlan: { id: 't', requests: [{ kind: 'configuration' }] } });
    await drain(env, c, c.register());
    expect(job(env, D1, 'verify')).toBeUndefined();
  });

  it('計画は基本74件まで', () => {
    const env = setup();
    const reqs: TmdbRequest[] = Array.from({ length: VERIFY_BASE_LIMIT + 1 }, () => ({ kind: 'configuration' }));
    expect(() => env.make({ verifyPlan: { id: 'x', requests: reqs } })).toThrow(RangeError);
  });

  it('初回ジョブは18試行以内・検証は別枠80。検証は公開しない。成功/検証済みとしない', async () => {
    // 通常: providers×2・genre movieを1回ずつ失敗させる
    let normalFails = 0;
    let verifyFails = 0;
    const failed = new Set<string>();
    const base = tmdbHandler();
    const env2 = setup((u, n) => {
      const k = u.toString();
      if (u.pathname !== '/3/configuration' && normalFails < 3 && !failed.has(k)) {
        failed.add(k);
        normalFails++;
        return json({}, 502);
      }
      if (u.pathname === '/3/configuration' && n > 20 && verifyFails < 6 && n % 2 === 0) {
        verifyFails++;
        return json({}, 503);
      }
      return base(u, n);
    });
    const plan: VerifySamplePlan = { id: 't', requests: Array.from({ length: VERIFY_BASE_LIMIT }, () => ({ kind: 'configuration' })) };
    const c = env2.make({ verifyDate: D1, verifyPlan: plan });
    await drain(env2, c, c.register(), 500);
    const d = day(env2, D1)!;
    expect(d.normal).toBe(NORMAL_JOB_LIMIT);
    expect(d.verify).toBe(VERIFY_JOB_LIMIT);
    expect(d.total).toBe(NORMAL_JOB_LIMIT + VERIFY_JOB_LIMIT);
    expect(env2.up.calls).toHaveLength(NORMAL_JOB_LIMIT + VERIFY_JOB_LIMIT);
    expect(env2.kv.puts).toEqual([`catalog:jp:${D1}`]); // 通常の1putだけ
    expect(job(env2, D1, 'verify')).toMatchObject({ status: 'ran_unverified', reason: 'sample_output_not_implemented' });
    // 何度alarm/再登録しても増えない
    const c2 = env2.make({ verifyDate: D1, verifyPlan: plan });
    await drain(env2, c2, c2.register());
    await c2.onAlarm();
    expect(env2.up.calls).toHaveLength(NORMAL_JOB_LIMIT + VERIFY_JOB_LIMIT);
  });

  it('通常の日次共通枠は600（Cron 288×2+初回18+手動6）、合計は600+検証80', () => {
    expect(NORMAL_DAILY_LIMIT).toBe(600);
    expect(DAILY_LIMIT).toBe(NORMAL_DAILY_LIMIT + VERIFY_JOB_LIMIT);
  });

  it('初回ジョブは同日の補充で旧18を超えていても通常枠90の残りで走る（旧sole記録も互換）', async () => {
    const env = setup();
    env.store.transaction((tx) => tx.put(KEYS.day(D1), { date: D1, total: 72, normal: 72, verify: 0, sole: 3 }));
    const c = env.make();
    await drain(env, c, c.register());
    expect(job(env, D1, 'normal')?.status).toBe('succeeded');
    const d = day(env, D1)!;
    expect(d.normal).toBe(72 + env.up.calls.length);
    expect(d.normal).toBeLessThanOrEqual(NORMAL_DAILY_LIMIT);
    expect((d as { sole?: number }).sole).toBe(3);
  });

  it('通常の日次共通枠90の残りが無ければ送信しない（検証枠は別）', async () => {
    const env = setup();
    env.store.transaction((tx) => tx.put(KEYS.day(D1), { date: D1, total: NORMAL_DAILY_LIMIT - 1, normal: NORMAL_DAILY_LIMIT - 1, verify: 0 }));
    const c = env.make();
    await drain(env, c, c.register());
    expect(env.up.calls).toHaveLength(1);
    expect(job(env, D1, 'normal')?.reason).toBe('daily_budget_exhausted');
  });

  it('日次合計の残りが無ければ送信しない', async () => {
    const env = setup();
    env.store.transaction((tx) => tx.put(KEYS.day(D1), { date: D1, total: DAILY_LIMIT - 1, normal: 0, verify: 0 }));
    const c = env.make();
    await drain(env, c, c.register());
    expect(env.up.calls).toHaveLength(1);
    expect(job(env, D1, 'normal')?.reason).toBe('daily_budget_exhausted');
  });
});

describe('清掃', () => {
  it('72h超の途中状態と7日超の履歴を上流0で消し、cursor/notBefore/現日は残す', async () => {
    const env = setup();
    const old = '2026-12-01';
    env.store.transaction((tx) => {
      tx.put(KEYS.job(old, 'normal'), { kind: 'normal', date: old, status: 'failed' });
      tx.put(KEYS.attempt(old, 'z'), { id: 'z' });
      tx.put(KEYS.day(old), { date: old, total: 15 });
      tx.put(KEYS.work('2026-12-06', 'normal'), { kind: 'normal', createdAt: T0 - 4 * DAY, slots: { movie: { pages: [{ results: [{ title: 'x' }] }] } } });
      tx.put(KEYS.job('2026-12-06', 'normal'), { kind: 'normal', date: '2026-12-06', status: 'active', expiresAt: 0, inflight: null });
      tx.put(KEYS.cursor('movie'), { nextPage: 7 });
      tx.put(KEYS.notBefore, T0 + DAY);
    });
    const c = env.make();
    await drain(env, c, c.register());
    const keys = Object.keys(env.store.dump());
    expect(keys.filter((k) => k.includes(old))).toEqual([]);
    expect(keys.filter((k) => k.startsWith('work:'))).toEqual([]);
    expect(keys).toContain(KEYS.cursor('movie'));
    expect(keys).toContain(KEYS.notBefore);
    expect(keys).toContain(KEYS.job(D1, 'normal'));
    expect(env.up.calls).toHaveLength(0);
  });

  it('完了後は途中状態も清掃alarmも残さない', async () => {
    const env = setup();
    const c = env.make();
    await drain(env, c, c.register());
    expect(await c.onAlarm()).toEqual({ kind: 'clear' });
    expect(Object.keys(env.store.dump()).filter((k) => k.startsWith('work:'))).toEqual([]);
  });
});

function workKeys(env: Env): string[] {
  return Object.keys(env.store.dump()).filter((k) => k.startsWith('work:'));
}
function attStatus(env: Env, id: string): string | undefined {
  return (env.store.dump()[KEYS.attempt(D1, id)] as { status: string } | undefined)?.status;
}
/** 最初の上流呼出だけholdで止める。 */
function holdFirst(hold: Promise<Response>): Handler {
  let first = true;
  return tmdbHandler({
    override: () => {
      if (!first) return null;
      first = false;
      return hold;
    },
  });
}
const PROVIDERS_URL = new URL('https://api.themoviedb.org/3/watch/providers/movie');

describe('T05B-fix1: 遅着429', () => {
  it('待ち中にJST日跨ぎ→翌日Cron登録→旧日429でも共有notBeforeを延長し、両日停止・追加上流0', async () => {
    const start = Date.parse(`${D1}T23:59:59+09:00`);
    const hold = deferred<Response>();
    const env = setup(holdFirst(hold.promise), start);
    const c = env.make();
    c.register();
    const running = c.onAlarm();
    await Promise.resolve();
    expect(env.up.calls).toHaveLength(1);

    // 翌日00:00:05、翌日Cronが重なって登録。旧日HTTPが生きている間は送らない。
    env.clock.t = Date.parse(`${D2}T00:00:05+09:00`);
    c.register();
    expect(job(env, D2, 'normal')?.status).toBe('active');
    expect(await c.onAlarm()).toEqual({ kind: 'noop' });
    expect(env.up.calls).toHaveLength(1);

    // 翌日になってから旧日attemptの429を受信。
    const recvAt = env.clock.t + 1000;
    env.clock.t = recvAt;
    hold.resolve(json({}, 429, { 'Retry-After': String(2 * 86400) }));
    const plan = await running;
    expect(env.store.dump()[KEYS.notBefore]).toBe(recvAt + 2 * 86400_000);
    expect(job(env, D1, 'normal')).toMatchObject({ status: 'rate_limited', reason: 'upstream_429' });
    expect(job(env, D2, 'normal')).toMatchObject({ status: 'rate_limited', reason: 'upstream_429' });
    expect(attStatus(env, 'a1')).toBe('failed');
    await drain(env, c, plan);
    await c.onAlarm();
    expect(env.up.calls).toHaveLength(1);

    // 翌々日もnotBefore以内なら0。
    env.clock.t = recvAt + DAY;
    const c2 = env.make();
    await drain(env, c2, c2.register());
    expect(job(env, '2026-12-12', 'normal')).toMatchObject({ status: 'skipped', reason: 'not_before' });
    expect(env.up.calls).toHaveLength(1);
  });

  it('旧日jobが既に終了していても429のRetry-Afterを捨てない', async () => {
    const hold = deferred<Response>();
    const env = setup(holdFirst(hold.promise));
    const c = env.make();
    c.register();
    const running = c.onAlarm();
    await Promise.resolve();
    env.store.transaction((tx) => {
      const j = tx.get(KEYS.job(D1, 'normal')) as JobRecord;
      tx.put(KEYS.job(D1, 'normal'), { ...j, status: 'expired', inflight: null });
    });
    env.clock.t += 3000;
    hold.resolve(json({}, 429, { 'Retry-After': '3600' }));
    await running;
    expect(env.store.dump()[KEYS.notBefore]).toBe(T0 + 3000 + 3600_000);
  });
});

describe('T05B-fix1: 生きた実行の追跡', () => {
  it('応答直後のstate書込例外→同instanceの次alarmでunknown終了、再送0', async () => {
    const env = setup();
    const c = env.make();
    c.register();
    env.fault.put = (k, v) => k.startsWith('attempt:') && (v as { status?: string }).status !== 'consumed';
    await expect(c.onAlarm()).rejects.toThrow('injected storage failure');
    expect(env.up.calls).toHaveLength(1);
    expect(attStatus(env, 'a1')).toBe('consumed');
    env.fault.put = null;
    env.clock.t += 2000;
    const plan = await c.onAlarm();
    expect(plan).not.toEqual({ kind: 'noop' });
    expect(job(env, D1, 'normal')).toMatchObject({ status: 'failed', reason: 'attempt_unknown_no_live_execution', used: 1 });
    expect(attStatus(env, 'a1')).toBe('unknown');
    await drain(env, c, plan);
    await c.onAlarm();
    expect(env.up.calls).toHaveLength(1);
    expect(day(env, D1)?.total).toBe(1);
  });

  it('publish結果記録の例外→同instanceの次alarmでunknown終了、再put0', async () => {
    const env = setup();
    const c = env.make();
    env.fault.put = (k, v) => k.startsWith('publish:') && (v as { status?: string }).status !== 'consumed';
    await expect(drain(env, c, c.register())).rejects.toThrow('injected storage failure');
    expect(env.kv.puts).toHaveLength(1);
    expect(job(env, D1, 'normal')?.status).toBe('publishing');
    env.fault.put = null;
    env.clock.t += 2000;
    await drain(env, c, await c.onAlarm());
    await c.onAlarm();
    expect(env.kv.puts).toHaveLength(1);
    expect((env.store.dump()[KEYS.publish(D1)] as PublishRecord).status).toBe('unknown');
    expect(job(env, D1, 'normal')).toMatchObject({ status: 'failed', reason: 'publish_unknown_no_live_execution' });
    expect(env.up.calls).toHaveLength(15);
  });

  it('生きたHTTPでも期限超過のconsumedは永久busyにせずunknown終了し、遅着結果も反映しない', async () => {
    const hold = deferred<Response>();
    const env = setup(holdFirst(hold.promise));
    const c = env.make();
    c.register();
    const running = c.onAlarm();
    await Promise.resolve();
    env.clock.t = T0 + MAX_LIVE_EXECUTION_MS - 1;
    expect(await c.onAlarm()).toEqual({ kind: 'noop' }); // 期限内の重複は従来どおり触らない
    env.clock.t = T0 + MAX_LIVE_EXECUTION_MS;
    expect(await c.onAlarm()).not.toEqual({ kind: 'noop' });
    expect(job(env, D1, 'normal')).toMatchObject({ status: 'failed', reason: 'attempt_unknown_live_deadline' });
    hold.resolve(tmdbHandler()(PROVIDERS_URL, 1) as Response);
    await drain(env, c, await running);
    expect(attStatus(env, 'a1')).toBe('unknown');
    expect(job(env, D1, 'normal')?.reason).toBe('attempt_unknown_live_deadline');
    expect(env.up.calls).toHaveLength(1);
  });

  it('公開中の同じtokenでも生きたputが期限を越えればunknown終了し再put0', async () => {
    const env = setup();
    env.kv.setGate(() => new Promise(() => {}));
    const c = env.make();
    void drain(env, c, c.register());
    for (let i = 0; i < 200 && env.kv.puts.length === 0; i++) await new Promise((r) => setTimeout(r, 0));
    expect(env.kv.puts).toHaveLength(1);
    const consumedAt = (env.store.dump()[KEYS.publish(D1)] as PublishRecord).consumedAt;
    env.clock.t = consumedAt + 1000;
    await c.onAlarm();
    expect(job(env, D1, 'normal')?.status).toBe('publishing'); // 生きている間は触らない
    env.clock.t = consumedAt + MAX_LIVE_EXECUTION_MS;
    await c.onAlarm();
    expect(job(env, D1, 'normal')).toMatchObject({ status: 'failed', reason: 'publish_unknown_live_deadline' });
    expect(env.kv.puts).toHaveLength(1);
  });
});

describe('T05B-fix1: 途中状態サイズ上限', () => {
  it('UTF-8で4MiB超なら当日失敗・作業データ削除・予算返却なし・consumed残なし・本文をログしない', async () => {
    const big = 'あ'.repeat(3000); // 9000 bytes（UTF-16では3000単位）
    const env = setup(
      tmdbHandler({
        override: (u) => {
          if (!u.pathname.startsWith('/3/discover/')) return null;
          const page = Number(u.searchParams.get('page'));
          const mt = u.pathname.endsWith('/movie') ? 'movie' : 'tv';
          const results = Array.from({ length: 100 }, (_, i) => {
            const id = page * 1000 + i + 1;
            return mt === 'movie'
              ? { id, title: 't', original_title: 't', overview: big, poster_path: null, release_date: '2020-01-01', genre_ids: [18], adult: false }
              : { id, name: 'n', original_name: 'n', overview: big, poster_path: null, first_air_date: '2020-01-01', genre_ids: [18], origin_country: ['US'], adult: false };
          });
          return json({ page, total_pages: 5, total_results: 500, results });
        },
      }),
    );
    const c = env.make();
    await drain(env, c, c.register());
    // 1ページ約0.9MB（上流1MiB以内）。movie3ページ+tv2ページ目で累積が4MiBを越える。
    expect(env.up.calls).toHaveLength(10);
    expect(job(env, D1, 'normal')).toMatchObject({ status: 'failed', reason: 'work_state_too_large', used: 10 });
    expect(day(env, D1)).toMatchObject({ total: 10, normal: 10 });
    expect(workKeys(env)).toEqual([]);
    const consumed = Object.entries(env.store.dump()).filter(
      ([k, v]) => k.startsWith('attempt:') && (v as { status: string }).status === 'consumed',
    );
    expect(consumed).toEqual([]);
    expect(env.kv.puts).toHaveLength(0);
    expect(await c.onAlarm()).toEqual({ kind: 'clear' });
    expect(env.up.calls).toHaveLength(10);
    const ev = env.logs.find((e) => e['event'] === 'work_state_too_large')!;
    expect(ev['limit']).toBe(MAX_WORK_STATE_BYTES);
    expect(ev['bytes'] as number).toBeGreaterThan(MAX_WORK_STATE_BYTES);
    const logged = JSON.stringify(env.logs);
    expect(logged).not.toContain('あ');
    expect(logged.length).toBeLessThan(2000);
  });
});

describe('T05B-fix1: 上流無効化後の清掃', () => {
  it('disabled/Secret不在に変えても登録・alarm・清掃は動き、上流0', async () => {
    const env = setup();
    env.make().register(); // 有効時に作られたjob+work（未実行）
    expect(workKeys(env)).toHaveLength(1);
    env.clock.t += 5 * 60_000;
    const c = env.make({ enabled: false });
    const plan = c.register();
    expect(plan.kind).toBe('set');
    await drain(env, c, plan);
    expect(job(env, D1, 'normal')).toMatchObject({ status: 'skipped', reason: 'upstream_disabled' });
    expect(workKeys(env)).toEqual([]);
    expect(await c.onAlarm()).toEqual({ kind: 'clear' });
    expect(env.up.calls).toHaveLength(0);
  });

  it('disabledでも再起動で残ったconsumedと途中状態をalarmで後始末し、上流0', async () => {
    const env = setup(tmdbHandler({ override: () => new Promise<Response>(() => {}) }));
    const c1 = env.make();
    c1.register();
    void c1.onAlarm(); // 応答前に停止
    await Promise.resolve();
    env.clock.t += 10 * 60_000;
    const c2 = env.make({ enabled: false });
    const plan = c2.register();
    expect(plan.kind).toBe('set');
    await drain(env, c2, plan);
    expect(job(env, D1, 'normal')).toMatchObject({ status: 'failed', reason: 'attempt_unknown_after_restart' });
    expect(workKeys(env)).toEqual([]);
    expect(env.up.calls).toHaveLength(1);
  });

  it('disabledでも72h失効alarmを計画し、期限で途中状態を上流0で消す', () => {
    const env = setup();
    const createdAt = T0 - 10 * 3600_000;
    const old = '2026-12-09';
    env.store.transaction((tx) => {
      // 次の段階が遠いactiveジョブの途中状態。planの最小値が72h期限になることを確認する。
      tx.put(KEYS.work(old, 'normal'), { kind: 'normal', createdAt });
      tx.put(KEYS.job(old, 'normal'), { kind: 'normal', date: old, status: 'active', expiresAt: 0, inflight: null, nextStepAt: T0 + 100 * DAY });
    });
    const c = env.make({ enabled: false });
    expect(c.register()).toEqual({ kind: 'set', at: createdAt + 72 * 3600_000 });
    env.clock.t = createdAt + 72 * 3600_000;
    c.register();
    expect(workKeys(env)).toEqual([]);
    expect(env.up.calls).toHaveLength(0);
  });
});
