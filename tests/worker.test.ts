import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

// worker/index.tsはCloudflare型（tsconfig.worker.json）で型検査する。ブラウザー側tsconfigで
// Cloudflareのグローバル型を要求しないよう、試験では型を持たない動的importで読み込む。
interface WorkerModule {
  handleFetch(request: Request, env: unknown): Promise<Response>;
  handleScheduled(env: unknown): Promise<void>;
  default: {
    fetch(request: Request, env: unknown, ctx: unknown): Promise<Response>;
    scheduled(controller: unknown, env: unknown, ctx: { waitUntil(p: Promise<unknown>): void }): void;
  };
  CatalogCoordinatorObject: unknown;
}
const WORKER_ENTRY = '../worker/index.ts';
const load = async (): Promise<WorkerModule> => (await import(/* @vite-ignore */ WORKER_ENTRY)) as WorkerModule;

function makeEnv() {
  const assets = vi.fn(async (_req: Request) => new Response('asset', { status: 200 }));
  const kvGet = vi.fn(async () => ({ value: null, metadata: null }));
  const stubFetch = vi.fn(async (_input: string, _init: RequestInit) => new Response(null, { status: 204 }));
  const idFromName = vi.fn((name: string) => ({ name }));
  const get = vi.fn((_id: unknown) => ({ fetch: stubFetch }));
  return {
    env: {
      ASSETS: { fetch: assets },
      CATALOG_KV: { getWithMetadata: kvGet },
      CATALOG_COORDINATOR: { idFromName, get },
    },
    assets,
    kvGet,
    stubFetch,
    idFromName,
  };
}

const upstream = vi.fn(async () => new Response('should not be called'));
vi.stubGlobal('fetch', upstream);
afterEach(() => upstream.mockClear());

describe('Worker fetch', () => {
  it('/api/catalogはread経路（KVのみ・上流0）', async () => {
    const w = await load();
    const m = makeEnv();
    const res = await w.default.fetch(new Request('https://x.test/api/catalog?page=9'), m.env, {});
    expect(res.status).toBe(503);
    expect(m.kvGet).toHaveBeenCalledTimes(4);
    expect(m.assets).not.toHaveBeenCalled();
    expect(m.stubFetch).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it('GET以外のcatalogは405', async () => {
    const w = await load();
    const m = makeEnv();
    const res = await w.handleFetch(new Request('https://x.test/api/catalog', { method: 'POST' }), m.env);
    expect(res.status).toBe(405);
    expect(m.kvGet).not.toHaveBeenCalled();
  });

  it('未知の/api/*は404。更新/verify/proxyルートは無い', async () => {
    const w = await load();
    const m = makeEnv();
    for (const p of ['/api/update', '/api/verify', '/api/register', '/api/proxy?u=https://api.themoviedb.org/3', '/api/catalog/x', '/api']) {
      for (const method of ['GET', 'POST']) {
        const res = await w.handleFetch(new Request(`https://x.test${p}`, { method }), m.env);
        expect(res.status, `${method} ${p}`).toBe(404);
      }
    }
    expect(m.assets).not.toHaveBeenCalled();
    expect(m.stubFetch).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it('/share/*はWorkerで共有ページ（KV readのみ・DO/ASSETS/上流0）、GET/HEAD以外は405', async () => {
    const w = await load();
    for (const path of ['/share/movie/123', '/share/tv/123']) {
      for (const method of ['GET', 'HEAD']) {
        const m = makeEnv();
        const res = await w.default.fetch(new Request(`https://atomiru.example.com${path}`, { method }), m.env, {});
        expect(res.status, `${method} ${path}`).toBe(200);
        expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
        expect(res.headers.get('Cache-Control')).toBe('no-store');
        if (method === 'GET') expect(await res.text()).toContain('https://atomiru.example.com/brand/atomiru-share.png');
        expect(m.kvGet).toHaveBeenCalledTimes(4);
        expect(m.assets).not.toHaveBeenCalled();
        expect(m.stubFetch).not.toHaveBeenCalled();
        expect(m.idFromName).not.toHaveBeenCalled();
      }
    }
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const m = makeEnv();
      const res = await w.handleFetch(new Request('https://atomiru.example.com/share/movie/1', { method }), m.env);
      expect(res.status).toBe(405);
      expect(m.kvGet).not.toHaveBeenCalled();
    }
    const m = makeEnv();
    expect((await w.handleFetch(new Request('https://atomiru.example.com/share/movie/01'), m.env)).status).toBe(404);
    expect(m.assets).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it('それ以外はASSETSへ（旧ローカル構成でASSETSがある場合）', async () => {
    const w = await load();
    const m = makeEnv();
    const res = await w.handleFetch(new Request('https://x.test/index.html'), m.env);
    expect(await res.text()).toBe('asset');
    expect(m.assets).toHaveBeenCalledTimes(1);
  });

  it('ASSETSが無い（Pages構成）ときは/shareや対象外のパスを500にせず404', async () => {
    const w = await load();
    const m = makeEnv();
    const { ASSETS: _omit, ...env } = m.env;
    for (const p of ['/share', '/', '/index.html', '/brand/atomiru-share.png', '/sharex/movie/1']) {
      for (const method of ['GET', 'HEAD', 'POST']) {
        const res = await w.default.fetch(new Request(`https://x.test${p}`, { method }), env, {});
        expect(res.status, `${method} ${p}`).toBe(404);
        expect(res.headers.get('Cache-Control')).toBe('no-store');
      }
    }
    // 既存ルートはASSETS無しでも従来通り動く。
    expect((await w.handleFetch(new Request('https://x.test/share/movie/123'), env)).status).toBe(200);
    expect((await w.handleFetch(new Request('https://x.test/api/nope'), env)).status).toBe(404);
    expect(m.assets).not.toHaveBeenCalled();
    expect(m.stubFetch).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });
});

describe('Worker T19 routes', () => {
  const V = 'jp-2026-12-17-0123456789abcdef0123456789abcdef';
  const enabled = (m: ReturnType<typeof makeEnv>) => ({ ...m.env, ENABLE_UPSTREAM: 'true', TMDB_API_TOKEN: 'k' });
  const post = (headers: Record<string, string>, url = 'https://x.test/api/refill', body?: string) =>
    new Request(url, { method: 'POST', headers, ...(body !== undefined ? { body } : {}) });
  const ok = { Origin: 'https://x.test', 'X-Catalog-Version': V, 'X-Catalog-Filter': 'anime' };

  it('GET /api/catalogで有効版なし＋有効時だけ遅延registerを1回、503+Retry-After', async () => {
    const w = (await load()) as WorkerModule & { resetLazyKickForTest(): void };
    w.resetLazyKickForTest();
    const m = makeEnv();
    const r1 = await w.handleFetch(new Request('https://x.test/api/catalog'), m.env);
    expect(r1.status).toBe(503);
    expect(r1.headers.get('Retry-After')).toBe('60');
    expect(m.stubFetch).not.toHaveBeenCalled(); // 無効時は起動しない
    const e = enabled(m);
    await w.handleFetch(new Request('https://x.test/api/catalog'), e);
    await w.handleFetch(new Request('https://x.test/api/catalog'), e);
    expect(m.stubFetch).toHaveBeenCalledTimes(1);
    expect(new URL(m.stubFetch.mock.calls[0]![0]).pathname).toBe('/internal/register-lazy');
    expect(upstream).not.toHaveBeenCalled();
  });

  it('遅延registerの抑止はJST日付単位：翌日は手動resetなしで再依頼、200/304は依頼しない、失敗は再試行、古い失敗は新しい日付を解除しない', async () => {
    const w = (await load()) as WorkerModule & { resetLazyKickForTest(): void };
    w.resetLazyKickForTest();
    const m = makeEnv();
    const e = enabled(m);
    const clock = vi.spyOn(Date, 'now');
    const at = (iso: string) => clock.mockReturnValue(Date.parse(iso));
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
    const get = (headers: Record<string, string> = {}) => w.default.fetch(new Request('https://x.test/api/catalog', { headers }), e, ctx);
    const settle = async () => {
      await Promise.all(pending.splice(0));
    };
    try {
      // Day1 (JST 2026-12-17): 同時2件でも1回、成功後の同日も抑止。
      at('2026-12-17T03:00:00Z');
      const [a, b] = await Promise.all([get(), get()]);
      expect([a.status, b.status]).toEqual([503, 503]);
      expect(m.stubFetch).toHaveBeenCalledTimes(1);
      await settle();
      expect((await get()).status).toBe(503);
      await settle();
      expect(m.stubFetch).toHaveBeenCalledTimes(1);

      // 同日に有効版がある場合（200/304）は依頼しない。
      const src = Date.parse('2026-12-17T02:00:00Z');
      const meta = {
        schemaVersion: 1,
        version: 'v1',
        jobDateJst: '2026-12-17',
        region: 'JP',
        sourceFetchedAt: new Date(src).toISOString(),
        freshUntil: new Date(src + 24 * 3600_000).toISOString(),
        expiresAt: new Date(src + 72 * 3600_000).toISOString(),
        byteLength: 2,
      };
      const fresh = async (key: string) =>
        key === 'catalog:jp:2026-12-17'
          ? { value: new Response('[]').body, metadata: meta }
          : { value: null, metadata: null };
      m.kvGet.mockImplementation(fresh as never);
      at('2026-12-17T20:00:00Z'); // JST 12-18 05:00：今日キー無し→前日版がまだ有効
      expect((await get()).status).toBe(200);
      expect((await get({ 'If-None-Match': '"v1"' })).status).toBe(304);
      await settle();
      expect(m.stubFetch).toHaveBeenCalledTimes(1);

      // 翌JST日付で有効版が期限切れ → resetなしで再依頼（1回だけ）。
      at('2026-12-20T03:00:00Z'); // JST 12-20、前版は72h超で期限切れ
      expect((await get()).status).toBe(503);
      expect((await get()).status).toBe(503);
      await settle();
      expect(m.stubFetch).toHaveBeenCalledTimes(2);
      m.kvGet.mockImplementation(async () => ({ value: null, metadata: null }));

      // 失敗（reject / 非204）は同日中でも再試行を抑止しない。
      at('2026-12-21T03:00:00Z');
      m.stubFetch.mockRejectedValueOnce(new Error('do down'));
      await get();
      await settle();
      m.stubFetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
      await get();
      await settle();
      await get();
      await settle();
      await get();
      await settle();
      expect(m.stubFetch).toHaveBeenCalledTimes(5);

      // 古い日付の試行が後から失敗しても、新しい日付の抑止は解除しない。
      let rejectOld!: (err: Error) => void;
      m.stubFetch.mockImplementationOnce(() => new Promise<Response>((_, rej) => (rejectOld = rej)));
      at('2026-12-22T14:59:00Z'); // JST 12-22 23:59
      await get();
      at('2026-12-22T15:00:00Z'); // JST 12-23 00:00
      await get();
      expect(m.stubFetch).toHaveBeenCalledTimes(7);
      rejectOld(new Error('late failure'));
      await settle();
      await get();
      await settle();
      expect(m.stubFetch).toHaveBeenCalledTimes(7);
      for (const [url] of m.stubFetch.mock.calls) expect(new URL(url).pathname).toBe('/internal/register-lazy');
      expect(upstream).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
      w.resetLazyKickForTest();
    }
  });

  it('POST /api/refillの検証（Origin・body・query・header・gate）', async () => {
    const w = await load();
    const m = makeEnv();
    const e = enabled(m);
    const cases: [Request, number][] = [
      [new Request('https://x.test/api/refill'), 405],
      [post({ ...ok, Origin: 'https://evil.test' }), 403],
      [post({ 'X-Catalog-Version': V, 'X-Catalog-Filter': 'all' }), 403],
      [post(ok, 'https://x.test/api/refill?page=50'), 400],
      [post(ok, undefined, '{}'), 400],
      [post({ ...ok, 'X-Catalog-Version': 'x'.repeat(65) }), 400],
      [post({ ...ok, 'X-Catalog-Version': 'https://evil' }), 400],
      [post({ ...ok, 'X-Catalog-Filter': 'x' }), 400],
    ];
    for (const [req, status] of cases) expect((await w.handleFetch(req, e)).status).toBe(status);
    expect((await w.handleFetch(post(ok), m.env)).status).toBe(503); // 上流無効
    expect(m.stubFetch).not.toHaveBeenCalled();
    const res = await w.handleFetch(post({ ...ok, Cookie: 'a=b', 'X-Other': '1' }), e);
    expect(res.status).toBe(204);
    expect(m.stubFetch).toHaveBeenCalledTimes(1);
    const [url, init] = m.stubFetch.mock.calls[0]!;
    expect(new URL(url).pathname).toBe('/internal/refill');
    expect(init.headers).toEqual({ 'X-Catalog-Version': V, 'X-Catalog-Filter': 'anime' });
    expect(init.body).toBeUndefined();
    expect(upstream).not.toHaveBeenCalled();
  });

  it('POST /api/refillの任意X-Catalog-Genre: 種類に合う実ID 1個だけ転送、それ以外は400でDOへ送らない', async () => {
    const w = await load();
    const m = makeEnv();
    const e = enabled(m);
    const g = (filter: string, genre: string) => post({ ...ok, 'X-Catalog-Filter': filter, 'X-Catalog-Genre': genre });
    const bad: Request[] = [
      g('all', '16'), g('anime', '16'), g('all', '900000018'), g('all', '1'), g('all', '0'), g('all', '018'),
      g('all', '-18'), g('all', '18,35'), g('all', '18 35'), g('all', ''), g('all', 'https://evil'), g('all', '1e1'),
      g('movie', '10764'), g('movie', '10759'), g('tv', '28'), g('tv', '878'),
    ];
    for (const req of bad) {
      const res = await w.handleFetch(req, e);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid_genre' });
    }
    expect(m.stubFetch).not.toHaveBeenCalled();
    const good: [string, string][] = [['movie', '28'], ['tv', '10764'], ['tv', '18'], ['anime', '35'], ['all', '10764']];
    for (const [filter, genre] of good) expect((await w.handleFetch(g(filter, genre), e)).status).toBe(204);
    expect(m.stubFetch).toHaveBeenCalledTimes(good.length);
    const [, init] = m.stubFetch.mock.calls[0]!;
    expect(init.headers).toEqual({ 'X-Catalog-Version': V, 'X-Catalog-Filter': 'movie', 'X-Catalog-Genre': '28' });
  });
});

const AT35 = Date.parse('2026-12-20T03:35:00Z');
const AT40 = Date.parse('2026-12-20T03:40:00Z');

describe('Worker scheduled', () => {
  it('上流無効（ENABLE_UPSTREAM未設定/false/Secret無し）では何もしない（DO 0回・上流0）', async () => {
    const w = await load();
    for (const extra of [{}, { ENABLE_UPSTREAM: 'false', TMDB_API_TOKEN: 'k' }, { ENABLE_UPSTREAM: 'true' }]) {
      const m = makeEnv();
      const waits: Promise<unknown>[] = [];
      for (const scheduledTime of [AT35, AT40]) {
        w.default.scheduled({ scheduledTime }, { ...m.env, ...extra }, { waitUntil: (p) => waits.push(p) });
      }
      await Promise.all(waits);
      expect(m.stubFetch).not.toHaveBeenCalled();
      expect(m.kvGet).not.toHaveBeenCalled();
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it('UTC分35は固定DOの内部専用Cronルートへ1回だけPOST（予告付与・検証用registerは呼ばない・上流0）', async () => {
    const w = await load();
    const m = makeEnv();
    const waits: Promise<unknown>[] = [];
    w.default.scheduled({ scheduledTime: AT35 }, { ...m.env, ENABLE_UPSTREAM: 'true', TMDB_API_TOKEN: 'k', VERIFY_DATE: '2026-12-20' }, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    expect(m.idFromName).toHaveBeenCalledWith('jp-netflix-catalog');
    expect(m.stubFetch).toHaveBeenCalledTimes(1);
    const [url, init] = m.stubFetch.mock.calls[0]!;
    expect(new URL(url).pathname).toBe('/internal/cron-refill');
    expect(init.method).toBe('POST');
    expect(init.headers).toBeUndefined();
    expect(upstream).not.toHaveBeenCalled();
  });

  it('UTC分35以外は予告付与の内部専用ルートへscheduledTime付きで1回だけPOST（1日264回）', async () => {
    const w = await load();
    const m = makeEnv();
    const waits: Promise<unknown>[] = [];
    w.default.scheduled({ scheduledTime: AT40 }, { ...m.env, ENABLE_UPSTREAM: 'true', TMDB_API_TOKEN: 'k' }, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    expect(m.stubFetch).toHaveBeenCalledTimes(1);
    const [url, init] = m.stubFetch.mock.calls[0]!;
    expect(new URL(url).pathname).toBe('/internal/cron-enrich');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'X-Scheduled-Time': String(AT40) });
    expect(upstream).not.toHaveBeenCalled();
    // 1日のうち分35以外の5分枠は264。
    const { cronRouteFor } = await import('../worker/cloud-refill');
    const day0 = Date.parse('2026-12-20T00:00:00Z');
    const routes = Array.from({ length: 288 }, (_, i) => cronRouteFor(day0 + i * 300_000));
    expect(routes.filter((r) => r === 'enrich')).toHaveLength(264);
    expect(routes.filter((r) => r === 'refill')).toHaveLength(24);
  });

  it('scheduledTimeが無い/不正なら何もしない', async () => {
    const w = await load();
    const m = makeEnv();
    const waits: Promise<unknown>[] = [];
    for (const c of [{}, { scheduledTime: NaN }, { scheduledTime: -1 }, { scheduledTime: 1.5 }]) {
      w.default.scheduled(c, { ...m.env, ENABLE_UPSTREAM: 'true', TMDB_API_TOKEN: 'k' }, { waitUntil: (p) => waits.push(p) });
    }
    await Promise.all(waits);
    expect(m.stubFetch).not.toHaveBeenCalled();
  });

  it('Cron用の内部ルートは公開経路から到達できない', async () => {
    const w = await load();
    const m = makeEnv();
    const e = { ...m.env, ASSETS: undefined, ENABLE_UPSTREAM: 'true', TMDB_API_TOKEN: 'k' }; // Pages構成（ASSETS無し）
    for (const p of ['/internal/cron-refill', '/internal/cron-enrich', '/api/cron-enrich', '/api/cron-refill', '/api/internal/cron-refill', '/api/cron', '/api/scheduled']) {
      for (const method of ['GET', 'POST']) {
        const res = await w.handleFetch(new Request(`https://x.test${p}`, { method, headers: { Origin: 'https://x.test' } }), e);
        expect(res.status, `${method} ${p}`).toBe(404);
      }
    }
    expect(m.stubFetch).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it('DOクラスをexportする', async () => {
    const w = await load();
    expect(typeof w.CatalogCoordinatorObject).toBe('function');
  });
});

describe('gate', () => {
  it('ENABLE_UPSTREAM==="true"かつSecretありの時だけ有効（既定安全）', async () => {
    const doEntry = '../worker/durable-object.ts';
    const { readGate } = (await import(/* @vite-ignore */ doEntry)) as {
      readGate(env: Record<string, string | undefined>): { enabled: boolean; verifyDate: string | null };
    };
    expect(readGate({}).enabled).toBe(false);
    expect(readGate({ ENABLE_UPSTREAM: 'true' }).enabled).toBe(false);
    expect(readGate({ TMDB_API_TOKEN: 'k' }).enabled).toBe(false);
    expect(readGate({ ENABLE_UPSTREAM: '1', TMDB_API_TOKEN: 'k' }).enabled).toBe(false);
    expect(readGate({ ENABLE_UPSTREAM: 'true', TMDB_API_TOKEN: ' ' }).enabled).toBe(false);
    expect(readGate({ ENABLE_UPSTREAM: 'true', TMDB_API_TOKEN: 'k' }).enabled).toBe(true);
    expect(readGate({ VERIFY_DATE: 'tomorrow' }).verifyDate).toBeNull();
  });
});

describe('worker/entry.ts', () => {
  // workerdはmainの全exportをハンドラー/DOクラスとして解釈するため、定数等を公開しない。
  it('公開exportはdefaultとCatalogCoordinatorObjectのみ', async () => {
    const entry = '../worker/entry.ts';
    const mod = (await import(/* @vite-ignore */ entry)) as Record<string, unknown>;
    expect(Object.keys(mod).sort()).toEqual(['CatalogCoordinatorObject', 'default']);
    const index = (await import(/* @vite-ignore */ WORKER_ENTRY)) as Record<string, unknown>;
    expect(mod.default).toBe(index.default);
    expect(mod.CatalogCoordinatorObject).toBe(index.CatalogCoordinatorObject);
  });
});

describe('wrangler.jsonc', () => {
  const raw = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  const cfg = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, '')) as Record<string, any>;

  it('main/非公開(workers_dev・preview_urls無効)/assets無し/cron/DO SQLite/KV', () => {
    expect(cfg.name).toBe('atomiru');
    expect(cfg.main).toBe('worker/entry.ts');
    expect(cfg.workers_dev).toBe(false);
    expect(cfg.preview_urls).toBe(false);
    expect(cfg.assets).toBeUndefined(); // 静的配信はPages
    expect(cfg.routes).toBeUndefined();
    expect(cfg.route).toBeUndefined();
    expect(cfg.triggers.crons).toEqual(['*/5 * * * *']); // T95: 毎5分の1トリガー（UTC分35だけ従来の毎時補充）
    expect(cfg.durable_objects.bindings).toEqual([{ name: 'CATALOG_COORDINATOR', class_name: 'CatalogCoordinatorObject' }]);
    expect(cfg.migrations).toEqual([{ tag: 'v1', new_sqlite_classes: ['CatalogCoordinatorObject'] }]);
    expect(cfg.kv_namespaces).toEqual([{ binding: 'CATALOG_KV', id: 'UNSET_KV_NAMESPACE_ID' }]);
  });

  it('上流有効化・Secret・検証日を設定しない', () => {
    expect(cfg.vars).toBeUndefined();
    expect(raw).not.toMatch(/"ENABLE_UPSTREAM"|"TMDB_API_TOKEN"|"VERIFY_DATE"|account_id/);
  });
});
