// @vitest-environment node
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import {
  DAILY_CALL_LIMIT,
  PLANNED_CALLS,
  PREVIEW_URL,
  SESSION_TTL_MS,
  createPreview,
  isJwt,
  isPreviewStatusShape,
  openBrowser,
  probeExistingPreview,
  runMain,
  type Spawner,
  type Preview,
  type PreviewOptions,
} from '../tools/preview-worker';
import { parseCatalogJson } from '../src/domain/validate';
import { INITIAL_REFILL_CURSORS } from '../worker/refill';

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const TOKEN = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ aud: 'test-audience', sub: 'x' })}.c2lnbmF0dXJlLXRlc3Q`;
const T0 = Date.parse('2026-12-17T03:00:00Z'); // JST 12:00

interface Call {
  url: URL;
  init: RequestInit;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json;charset=utf-8', ...headers } });
}

function fakeTmdb(opts: { animeName?: string; fail?: (u: URL) => Response | null } = {}) {
  const calls: Call[] = [];
  const fetch = async (input: string, init: RequestInit): Promise<Response> => {
    const url = new URL(input);
    calls.push({ url, init });
    const f = opts.fail?.(url);
    if (f) return f;
    const p = url.pathname;
    if (p === '/3/configuration') return json({ images: { secure_base_url: 'https://image.tmdb.org/t/p/', poster_sizes: ['w92', 'w342', 'original'] } });
    if (p.startsWith('/3/watch/providers/'))
      return json({ results: [{ provider_id: 8, provider_name: 'Netflix' }, { provider_id: 1796, provider_name: 'Netflix Standard with Ads' }] });
    if (p.startsWith('/3/genre/')) return json({ genres: [{ id: 16, name: opts.animeName ?? 'アニメーション' }, { id: 18, name: 'ドラマ' }] });
    const m = /^\/3\/discover\/(movie|tv)$/.exec(p);
    if (m) {
      const mt = m[1] as 'movie' | 'tv';
      const page = Number(url.searchParams.get('page'));
      const anime = url.searchParams.has('with_genres');
      const results = Array.from({ length: 5 }, (_, i) => {
        const id = (anime ? 5000 : 1000) + page * 10 + i;
        const base = {
          id,
          overview: 'あらすじ',
          poster_path: i === 4 ? null : `/p${id}.jpg`,
          genre_ids: anime ? [16] : [18],
          adult: false,
          ...(anime || mt === 'tv' ? { origin_country: anime ? ['JP'] : ['US'] } : {}),
        };
        return mt === 'movie'
          ? { ...base, title: `映画${id}`, original_title: `Movie ${id}`, release_date: '2020-01-01' }
          : { ...base, name: `番組${id}`, original_name: `Show ${id}`, first_air_date: '2021-02-03' };
      });
      return json({ page, total_pages: 5, total_results: 100, results });
    }
    return json({}, 404);
  };
  return { calls, fetch };
}

let dir: string;
let stateDir: string;
let siteDir: string;
let server: Server | null = null;
let host = '';
let now = T0;
const sleeps: number[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'preview-test-'));
  stateDir = join(dir, 'state');
  siteDir = join(dir, 'site');
  mkdirSync(join(siteDir, 'assets'), { recursive: true });
  writeFileSync(join(siteDir, 'index.html'), '<!doctype html><script type="module" src="/assets/app.js"></script>');
  writeFileSync(join(siteDir, 'assets', 'app.js'), 'console.log(1)');
  writeFileSync(join(dir, 'secret.txt'), 'outside');
  now = T0;
  sleeps.length = 0;
});
afterEach(async () => {
  if (server) await new Promise((r) => server!.close(r));
  server = null;
  rmSync(dir, { recursive: true, force: true });
});

async function start(fetch: ReturnType<typeof fakeTmdb>['fetch'], extra: Partial<PreviewOptions> = {}): Promise<Preview> {
  const preview = createPreview({ stateDir, siteDir, fetch, now: () => now, sleep: async (ms) => void sleeps.push(ms), expectedHost: 'pending', ...extra });
  server = createServer(preview.handle);
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  host = `127.0.0.1:${(server!.address() as AddressInfo).port}`;
  preview.setExpectedHost(host);
  return preview;
}

function http(method: string, path: string, opts: { headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
    const port = Number(host.split(':')[1]);
    const req = request({ host: '127.0.0.1', port, method, path, headers: { Host: host, ...opts.headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

const postToken = (token: string, extra: Record<string, string> = {}) =>
  http('POST', '/setup', {
    headers: { Origin: `http://${host}`, 'Content-Type': 'application/x-www-form-urlencoded', ...extra },
    body: new URLSearchParams({ token }).toString(),
  });

function stateText(): string {
  return readdirSync(stateDir).map((f) => readFileSync(join(stateDir, f), 'utf8')).join('\n');
}

describe('preview worker HTTP surface', () => {
  it('enforces Host, serves only indexed static files with CSP, and never calls upstream for /api/catalog', async () => {
    const t = fakeTmdb();
    await start(t.fetch);
    expect((await http('GET', '/', { headers: { Host: 'localhost:45283' } })).status).toBe(421);
    const root = await http('GET', '/');
    expect(root.status).toBe(200);
    expect(String(root.headers['content-security-policy'])).toContain("img-src 'self' https://image.tmdb.org");
    expect(root.headers['cache-control']).toBe('no-store');
    expect((await http('GET', '/assets/app.js')).status).toBe(200);
    expect((await http('GET', '/../secret.txt')).status).toBe(404);
    expect((await http('GET', '/assets/%2e%2e/%2e%2e/secret.txt')).status).toBe(404);
    expect((await http('GET', '/api/catalog')).status).toBe(503);
    expect((await http('POST', '/api/catalog')).status).toBe(405);
    expect((await http('GET', '/api/other')).status).toBe(404);
    expect(t.calls).toHaveLength(0);
  });

  it('serves a no-store /setup form with password input and strict CSP', async () => {
    await start(fakeTmdb().fetch);
    const r = await http('GET', '/setup');
    expect(r.status).toBe(200);
    expect(r.body).toContain('method="POST" action="/setup"');
    expect(r.body).toMatch(/<input type="password" name="token" autocomplete="off"/);
    expect(r.body).not.toMatch(/<script/);
    // 外部URLは TMDB のAPI設定ページへのリンク1つだけ。
    expect(r.body.match(/https?:\/\/[^"'<\s]+/g)).toEqual(['https://www.themoviedb.org/settings/api']);
    expect(String(r.headers['content-security-policy'])).toContain("default-src 'none'");
    expect(r.headers['cache-control']).toBe('no-store');
  });

  it('explains setup in plain Japanese with the session form first and the manual form in details', async () => {
    await start(fakeTmdb().fetch);
    const b = (await http('GET', '/setup')).body;
    expect(b).toContain('TMDB');
    expect(b).toContain('Netflix のパスワードは不要');
    expect(b).toContain('何も入力しなくても');
    expect(b).toContain('API読み取りアクセストークン');
    expect(b).toContain('APIキー');
    expect(b).toContain('チャットボット');
    expect(b).toContain('12時間');
    expect(b).toContain('シャットダウン');
    expect(b).toContain('自動で料金がかかることはありません');
    expect(b).toContain('<a href="https://www.themoviedb.org/settings/api" target="_blank" rel="noopener noreferrer">');
    const session = b.indexOf('action="/session"');
    const details = b.indexOf('<details>');
    const manual = b.indexOf('action="/setup"');
    expect(session).toBeGreaterThan(-1);
    expect(details).toBeGreaterThan(session);
    expect(manual).toBeGreaterThan(details);
    expect(b.indexOf('</details>')).toBeGreaterThan(manual);
    expect(b).toContain('<button type="submit">自動補充を有効にする</button>');
  });

  it('uses same-origin referrer policy (header and meta) only on GET /setup so browser form POSTs carry a real Origin', async () => {
    await start(fakeTmdb().fetch);
    const r = await http('GET', '/setup');
    expect(r.headers['referrer-policy']).toBe('same-origin');
    expect(r.body).toContain('<meta name="referrer" content="same-origin">');
    expect(r.body).not.toContain('no-referrer');
    expect((await http('GET', '/status')).headers['referrer-policy']).toBe('no-referrer');
    expect((await http('GET', '/')).headers['referrer-policy']).toBe('no-referrer');
    const result = await postToken('not-a-jwt-secret-value');
    expect(result.headers['referrer-policy']).toBe('no-referrer');
    expect(result.body).toContain('<meta name="referrer" content="no-referrer">');
    expect((await postToken(TOKEN, { Origin: 'null' })).status).toBe(403);
  });

  it('rejects cross-origin, non-form, oversize and non-JWT posts without echoing input or calling upstream', async () => {
    const t = fakeTmdb();
    await start(t.fetch);
    const noOrigin = await http('POST', '/setup', { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `token=${TOKEN}` });
    expect(noOrigin.status).toBe(403);
    expect((await postToken(TOKEN, { Origin: 'http://evil.example' })).status).toBe(403);
    expect((await postToken(TOKEN, { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403);
    expect((await postToken(TOKEN, { 'Content-Type': 'text/plain' })).status).toBe(415);
    expect((await postToken('x'.repeat(5000))).status).toBe(413);
    const bad = await postToken('not-a-jwt-secret-value');
    expect(bad.status).toBe(400);
    expect(bad.body).not.toContain('not-a-jwt-secret-value');
    expect(t.calls).toHaveLength(0);
    expect(isJwt(TOKEN)).toBe(true);
    expect(isJwt('aaaaaaaaaa.bbbbbbbbbb.cccccccccc')).toBe(false);
  });
});

describe('preview worker batch', () => {
  it('runs exactly the planned sequential calls, caches a poster catalog privately, and refuses a second run the same JST day', async () => {
    const t = fakeTmdb({ animeName: 'アニメ' });
    const preview = await start(t.fetch);
    const r = await postToken(TOKEN);
    expect(r.status).toBe(202);
    expect(r.body).toContain('/status');
    expect(r.body).not.toContain(TOKEN);
    expect(r.headers['location']).toBeUndefined();
    await preview.idle();

    const status = JSON.parse((await http('GET', '/status')).body);
    expect(status).toMatchObject({ stage: 'done', callsMade: PLANNED_CALLS, dailyUsed: PLANNED_CALLS, errorCategory: null });
    expect(status.items).toBeGreaterThan(0);
    expect(status.itemsWithPoster).toBeGreaterThan(0);

    expect(PLANNED_CALLS).toBe(15);
    expect(t.calls.map((c) => c.url.pathname)).toEqual([
      '/3/configuration',
      '/3/watch/providers/movie',
      '/3/watch/providers/tv',
      '/3/genre/movie/list',
      '/3/genre/tv/list',
      ...Array(3).fill('/3/discover/movie'),
      ...Array(3).fill('/3/discover/tv'),
      ...Array(2).fill('/3/discover/movie'),
      ...Array(2).fill('/3/discover/tv'),
    ]);
    const anime = t.calls.filter((c) => c.url.searchParams.has('with_genres'));
    expect(anime).toHaveLength(4);
    for (const c of anime) expect(c.url.searchParams.get('with_genres')).toBe('16');
    for (const c of t.calls.slice(5)) {
      expect(c.url.searchParams.get('with_watch_providers')).toBe('8');
      expect(c.url.searchParams.get('with_watch_monetization_types')).toBe('flatrate');
      expect(c.url.searchParams.get('watch_region')).toBe('JP');
    }
    expect(sleeps).toEqual(Array(PLANNED_CALLS - 1).fill(1000));
    for (const c of t.calls) expect(c.url.toString()).not.toContain(TOKEN);

    const cat = await http('GET', '/api/catalog');
    expect(cat.status).toBe(200);
    const parsed = parseCatalogJson(cat.body);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.catalog.imageConfig?.posterSize).toBe('w342');
      expect(parsed.catalog.items.some((w) => w.isJapaneseAnime)).toBe(true);
    }

    expect(stateText()).not.toContain(TOKEN);
    expect(JSON.stringify(status)).not.toContain(TOKEN);
    expect(readdirSync(stateDir).sort()).toEqual(['budget.json', 'catalog.json', 'refill.json']);
    if (process.platform !== 'win32') {
      expect(statSync(stateDir).mode & 0o777).toBe(0o700);
      expect(statSync(join(stateDir, 'catalog.json')).mode & 0o777).toBe(0o600);
    }

    const again = await postToken(TOKEN);
    expect(again.status).toBe(409);
    expect(again.body).toContain('already_refreshed_today');
    expect(t.calls).toHaveLength(PLANNED_CALLS);
  });

  it('stops on the first upstream error with a safe category and no retry', async () => {
    const t = fakeTmdb({ fail: (u) => (u.pathname === '/3/watch/providers/tv' ? new Response('raw upstream secret body', { status: 401 }) : null) });
    const preview = await start(t.fetch);
    expect((await postToken(TOKEN)).status).toBe(202);
    await preview.idle();
    const s = JSON.parse((await http('GET', '/status')).body);
    expect(s).toMatchObject({ stage: 'error', errorCategory: 'upstream_auth_providers', callsMade: 3 });
    expect(JSON.stringify(s)).not.toContain('raw upstream');
    expect(t.calls).toHaveLength(3);
    expect(existsSync(join(stateDir, 'catalog.json'))).toBe(false);
  });

  it('persists 429 delay across restarts and refuses until it passes', async () => {
    const t = fakeTmdb({ fail: (u) => (u.pathname === '/3/configuration' ? json({}, 429, { 'Retry-After': '7200' }) : null) });
    const preview = await start(t.fetch);
    await postToken(TOKEN);
    await preview.idle();
    expect(JSON.parse((await http('GET', '/status')).body).errorCategory).toBe('upstream_rate_limited_configuration');
    await new Promise((r) => server!.close(r));
    server = null;
    const t2 = fakeTmdb();
    await start(t2.fetch);
    const r = await postToken(TOKEN);
    expect(r.status).toBe(409);
    expect(r.body).toContain('rate_limited_wait');
    expect(t2.calls).toHaveLength(0);
  });

  it('refuses when the durable daily budget cannot cover a full batch', async () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'budget.json'), JSON.stringify({ jstDate: '2026-12-17', used: DAILY_CALL_LIMIT - PLANNED_CALLS + 1, retryAt: null, lastSuccessJst: null }));
    const t = fakeTmdb();
    await start(t.fetch);
    const r = await postToken(TOKEN);
    expect(r.status).toBe(409);
    expect(r.body).toContain('daily_budget_insufficient');
    expect(t.calls).toHaveLength(0);
  });

  it('deletes the cached catalog once it is 72h old', async () => {
    const t = fakeTmdb();
    const preview = await start(t.fetch);
    await postToken(TOKEN);
    await preview.idle();
    expect((await http('GET', '/api/catalog')).status).toBe(200);
    now = T0 + 72 * 3600 * 1000;
    expect((await http('GET', '/api/catalog')).status).toBe(503);
    expect(existsSync(join(stateDir, 'catalog.json'))).toBe(false);
  });
});

describe('preview refill session and POST /api/refill', () => {
  const postSession = (token: string, extra: Record<string, string> = {}) =>
    http('POST', '/session', {
      headers: { Origin: `http://${host}`, 'Content-Type': 'application/x-www-form-urlencoded', ...extra },
      body: new URLSearchParams({ token }).toString(),
    });
  const refill = (version: string, filter = 'all', extra: Record<string, string> = {}) =>
    http('POST', '/api/refill', { headers: { Origin: `http://${host}`, 'X-Catalog-Version': version, 'X-Catalog-Filter': filter, ...extra } });

  function fakeTimers() {
    const pending: { fn: () => void; ms: number; cleared: boolean }[] = [];
    return {
      pending,
      timers: {
        set: (fn: () => void, ms: number) => {
          const h = { fn, ms, cleared: false };
          pending.push(h);
          return h;
        },
        clear: (h: unknown) => void ((h as { cleared: boolean }).cleared = true),
      },
    };
  }

  async function batchThenSession() {
    const t = fakeTmdb();
    const ft = fakeTimers();
    const preview = await start(t.fetch, { timers: ft.timers });
    const s = await postSession(TOKEN);
    expect(s.status).toBe(200);
    expect(s.body).toContain('再読み込み');
    expect(s.body).toContain('href="/"');
    expect(s.body).not.toContain(TOKEN);
    await preview.idle(); // カタログが無いので通常更新も開始される
    const cat = parseCatalogJson((await http('GET', '/api/catalog')).body);
    if (!cat.ok) throw new Error('no catalog');
    return { t, ft, preview, cat: cat.catalog };
  }

  it('shows the separate session opt-in form on /setup and requires the session for refill', async () => {
    const t = fakeTmdb();
    await start(t.fetch);
    const page = await http('GET', '/setup');
    expect(page.body).toContain('action="/session"');
    expect(page.body).toContain('action="/setup"');
    const r = await refill('jp-2026-12-17-0123456789abcdef0123456789abcdef');
    expect(r.status).toBe(401);
    expect(JSON.parse(r.body)).toEqual({ error: 'session_required' });
    expect(t.calls).toHaveLength(0);
  });

  it('rejects other origins, bodies, query strings, bad headers and other methods without calling upstream', async () => {
    const { t, cat } = await batchThenSession();
    const before = t.calls.length;
    expect((await refill(cat.version, 'all', { Origin: 'http://evil.example' })).status).toBe(403);
    expect((await refill(cat.version, 'all', { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403);
    expect((await refill(cat.version, 'bogus')).status).toBe(400);
    expect((await refill('https://evil.example/x')).status).toBe(400);
    const withBody = await http('POST', '/api/refill', {
      headers: { Origin: `http://${host}`, 'X-Catalog-Version': cat.version, 'X-Catalog-Filter': 'all', 'Content-Type': 'application/json' },
      body: '{"page":99}',
    });
    expect(withBody.status).toBe(400);
    expect(JSON.parse(withBody.body)).toEqual({ error: 'body_not_allowed' });
    const q = await http('POST', '/api/refill?page=50', { headers: { Origin: `http://${host}`, 'X-Catalog-Version': cat.version, 'X-Catalog-Filter': 'all' } });
    expect(q.status).toBe(400);
    expect((await http('GET', '/api/refill')).status).toBe(405);
    expect(t.calls.length).toBe(before);
  });

  it('appends unique items with 3 calls, keeps old items/TTL, serves duplicates without upstream, then hits the 18/day limit', async () => {
    const { t, cat } = await batchThenSession();
    expect(t.calls).toHaveLength(PLANNED_CALLS);
    const r = await refill(cat.version);
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    const next = parseCatalogJson(r.body);
    expect(next.ok).toBe(true);
    if (!next.ok) return;
    const c = next.catalog;
    expect(c.version).toBe(`${cat.version}.r1`);
    expect(c.items.slice(0, cat.items.length)).toEqual(cat.items);
    expect(c.items.length).toBeGreaterThan(cat.items.length);
    expect(new Set(c.items.map((w) => w.key)).size).toBe(c.items.length);
    for (const f of ['sourceFetchedAt', 'jobDateJst', 'freshUntil', 'expiresAt'] as const) expect(c[f]).toBe(cat[f]);
    const discover = t.calls.slice(PLANNED_CALLS);
    expect(discover).toHaveLength(3);
    expect(discover.map((x) => [x.url.pathname, x.url.searchParams.get('page')])).toEqual([
      ['/3/discover/movie', '4'],
      ['/3/discover/tv', '4'],
      ['/3/discover/movie', '3'],
    ]);
    for (const x of discover) expect(x.url.toString()).not.toContain(TOKEN);
    expect(JSON.parse(readFileSync(join(stateDir, 'refill.json'), 'utf8')).cursors.movie).toEqual({ nextPage: 5, done: false });

    // 同じ（古くなった）versionの重複要求：上流なしで最新を返す
    const dup = await refill(cat.version);
    expect(dup.status).toBe(200);
    expect(JSON.parse(dup.body).version).toBe(c.version);
    expect(t.calls).toHaveLength(PLANNED_CALLS + 3);

    // 初回を含め1日18回で打止め
    const over = await refill(c.version);
    expect(over.status).toBe(429);
    expect(JSON.parse(over.body)).toEqual({ error: 'daily_limit' });
    expect(t.calls).toHaveLength(DAILY_CALL_LIMIT);
    expect(stateText()).not.toContain(TOKEN);
  });

  it('serializes concurrent refills so only one set of upstream calls is made', async () => {
    const { t, cat } = await batchThenSession();
    const [a, b] = await Promise.all([refill(cat.version), refill(cat.version)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(JSON.parse(a.body).version).toBe(JSON.parse(b.body).version);
    expect(t.calls).toHaveLength(PLANNED_CALLS + 3);
  });

  it('records 429 cooldown without retry and refuses until it passes', async () => {
    let fail = false;
    const t = fakeTmdb({ fail: (u) => (fail && u.pathname.startsWith('/3/discover') ? json({}, 429, { 'Retry-After': '600' }) : null) });
    const preview = await start(t.fetch, { timers: fakeTimers().timers });
    await postSession(TOKEN);
    await preview.idle();
    const cat = parseCatalogJson((await http('GET', '/api/catalog')).body);
    if (!cat.ok) throw new Error('no catalog');
    fail = true;
    const r = await refill(cat.catalog.version);
    expect(r.status).toBe(429);
    expect(JSON.parse(r.body)).toEqual({ error: 'rate_limited' });
    expect(t.calls).toHaveLength(PLANNED_CALLS + 1);
    const again = await refill(cat.catalog.version);
    expect(again.status).toBe(429);
    expect(Number(again.headers['retry-after'])).toBeGreaterThan(0);
    expect(t.calls).toHaveLength(PLANNED_CALLS + 1);
  });

  async function legacyCatalog() {
    const t = fakeTmdb();
    const preview = await start(t.fetch, { timers: fakeTimers().timers });
    expect((await postToken(TOKEN)).status).toBe(202);
    await preview.idle();
    rmSync(join(stateDir, 'refill.json')); // T16以前のPC：refill状態ファイル無し
    const cat = parseCatalogJson((await http('GET', '/api/catalog')).body);
    if (!cat.ok) throw new Error('no catalog');
    return { t, cat: cat.catalog };
  }

  it('regression: lazily reconstructs refill state for a legacy original catalog (no refill.json)', async () => {
    const { t, cat } = await legacyCatalog();
    expect(cat.version).toMatch(/^jp-\d{4}-\d{2}-\d{2}-[0-9a-f]{32}$/);
    const noSession = await refill(cat.version);
    expect(noSession.status).toBe(401);
    expect(t.calls).toHaveLength(PLANNED_CALLS);
    expect(readdirSync(stateDir)).not.toContain('refill.json');
    expect((await postSession(TOKEN)).status).toBe(200);
    const r = await refill(cat.version, 'movie');
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).version).toBe(`${cat.version}.r1`);
    const first = t.calls[PLANNED_CALLS];
    expect(first?.url.pathname).toBe('/3/discover/movie');
    expect(first?.url.searchParams.get('page')).toBe('4');
    const s = JSON.parse(readFileSync(join(stateDir, 'refill.json'), 'utf8'));
    expect(s.animationGenreId).toBe(16);
    expect(s.version).toBe(`${cat.version}.r1`);
  });

  it('does not reset an existing invalid or mismatched refill state', async () => {
    const { t, cat } = await legacyCatalog();
    await postSession(TOKEN);
    for (const bad of ['{not json', JSON.stringify({ version: `${cat.version}.r3`, animationGenreId: 16, cursors: INITIAL_REFILL_CURSORS })]) {
      writeFileSync(join(stateDir, 'refill.json'), bad);
      const r = await refill(cat.version);
      expect(r.status).toBe(503);
      expect(readFileSync(join(stateDir, 'refill.json'), 'utf8')).toBe(bad);
    }
    expect(t.calls).toHaveLength(PLANNED_CALLS);
  });

  it('refuses reconstruction when anime genreIds do not corroborate 16', async () => {
    const { t, cat } = await legacyCatalog();
    const raw = JSON.parse(readFileSync(join(stateDir, 'catalog.json'), 'utf8'));
    for (const w of raw.items) if (w.isJapaneseAnime) w.genreIds = w.genreIds.filter((g: number) => g !== 16);
    writeFileSync(join(stateDir, 'catalog.json'), JSON.stringify(raw));
    await postSession(TOKEN);
    const r = await refill(cat.version);
    expect(r.status).toBe(503);
    expect(readdirSync(stateDir)).not.toContain('refill.json');
    expect(t.calls).toHaveLength(PLANNED_CALLS);
  });

  it('sets a 24h cooldown when 429 has no Retry-After', async () => {
    let fail = false;
    const t = fakeTmdb({ fail: (u) => (fail && u.pathname.startsWith('/3/discover') ? json({}, 429) : null) });
    const preview = await start(t.fetch, { timers: fakeTimers().timers });
    await postSession(TOKEN);
    await preview.idle();
    const cat = parseCatalogJson((await http('GET', '/api/catalog')).body);
    if (!cat.ok) throw new Error('no catalog');
    fail = true;
    expect((await refill(cat.catalog.version)).status).toBe(429);
    expect(typeof JSON.parse(readFileSync(join(stateDir, 'budget.json'), 'utf8')).retryAt).toBe('number');
    const again = await refill(cat.catalog.version);
    expect(again.status).toBe(429);
    expect(Number(again.headers['retry-after'])).toBeGreaterThan(23 * 3600);
    expect(t.calls).toHaveLength(PLANNED_CALLS + 1);
  });

  it('returns 204 when all slots are exhausted and 503 without a catalog', async () => {
    const { t, cat } = await batchThenSession();
    const s = JSON.parse(readFileSync(join(stateDir, 'refill.json'), 'utf8'));
    const done = { nextPage: 6, done: true };
    writeFileSync(join(stateDir, 'refill.json'), JSON.stringify({ ...s, cursors: { movie: done, tv: done, animeMovie: done, animeTv: done } }));
    expect((await refill(cat.version)).status).toBe(204);
    expect(t.calls).toHaveLength(PLANNED_CALLS);
    now = T0 + 72 * 3600 * 1000;
    const gone = await refill(cat.version);
    expect(gone.status).toBe(503);
    expect(JSON.parse(gone.body)).toEqual({ error: 'catalog_unavailable' });
  });

  it('drops the in-memory token after 12h or on stop, and allows opting in on an already refreshed day', async () => {
    const { ft, preview, cat } = await batchThenSession();
    const timer = ft.pending.at(-1)!;
    expect(timer.ms).toBe(SESSION_TTL_MS);
    timer.fn();
    expect((await refill(cat.version)).status).toBe(401);
    expect(JSON.parse((await http('GET', '/status')).body).sessionActive).toBe(false);
    const again = await postSession(TOKEN);
    expect(again.status).toBe(200);
    expect(again.body).not.toContain('通常の更新');
    expect(preview.status().sessionActive).toBe(true);
    preview.stop();
    expect(ft.pending.at(-1)!.cleared).toBe(true);
    expect((await refill(cat.version)).status).toBe(401);
  });

  it('resumes the next fresh batch from the saved cursor pages instead of page 1', async () => {
    const { t, preview } = await batchThenSession();
    now = T0 + 24 * 3600 * 1000;
    const before = t.calls.length;
    expect((await postToken(TOKEN)).status).toBe(202);
    await preview.idle();
    const movie = t.calls.slice(before).filter((c) => c.url.pathname === '/3/discover/movie' && !c.url.searchParams.has('with_genres'));
    expect(movie.map((c) => c.url.searchParams.get('page'))).toEqual(['4', '5']);
  });
});

describe('preview launcher (--open)', () => {
  const okStatus = { stage: 'idle', callsMade: 0, plannedCalls: PLANNED_CALLS, dailyUsed: 0, dailyLimit: DAILY_CALL_LIMIT, sessionActive: false };

  it('opens the fixed URL via explorer.exe without a shell and with a hidden window', () => {
    const calls: { cmd: string; args: readonly string[]; opts: unknown }[] = [];
    let unrefed = false;
    const spawner: Spawner = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { unref: () => void (unrefed = true), on: () => undefined };
    };
    openBrowser(spawner);
    expect(PREVIEW_URL).toBe('http://127.0.0.1:45283/');
    expect(calls).toEqual([
      { cmd: 'explorer.exe', args: ['http://127.0.0.1:45283/'], opts: { windowsHide: true, shell: false, stdio: 'ignore', detached: true } },
    ]);
    expect(unrefed).toBe(true);
  });

  it('does not throw when spawning fails', () => {
    expect(() =>
      openBrowser(() => {
        throw new Error('ENOENT');
      }),
    ).not.toThrow();
  });

  it('opens only with --open after listening', async () => {
    let opened = 0;
    await runMain([], { start: async () => undefined, probe: async () => true, open: () => void opened++ });
    expect(opened).toBe(0);
    await runMain(['--open'], { start: async () => undefined, probe: async () => false, open: () => void opened++ });
    expect(opened).toBe(1);
  });

  it('on EADDRINUSE opens the existing preview only when /status matches, and never without --open', async () => {
    const inUse = async (): Promise<never> => {
      throw Object.assign(new Error('in use'), { code: 'EADDRINUSE' });
    };
    let opened = 0;
    let probed = 0;
    await runMain(['--open'], { start: inUse, probe: async () => (probed++, true), open: () => void opened++ });
    expect(opened).toBe(1);
    await expect(runMain(['--open'], { start: inUse, probe: async () => false, open: () => void opened++ })).rejects.toThrow('in use');
    await expect(runMain([], { start: inUse, probe: async () => (probed++, true), open: () => void opened++ })).rejects.toThrow('in use');
    expect(opened).toBe(1);
    expect(probed).toBe(1);
    const other = async (): Promise<never> => {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    };
    await expect(runMain(['--open'], { start: other, probe: async () => true, open: () => void opened++ })).rejects.toThrow('denied');
    expect(opened).toBe(1);
  });

  it('validates the /status shape', () => {
    expect(isPreviewStatusShape(okStatus)).toBe(true);
    expect(isPreviewStatusShape({ ...okStatus, dailyLimit: 99 })).toBe(false);
    expect(isPreviewStatusShape({ stage: 'idle' })).toBe(false);
    expect(isPreviewStatusShape([])).toBe(false);
    expect(isPreviewStatusShape(null)).toBe(false);
  });

  async function fakeServer(handler: Parameters<typeof createServer>[1]): Promise<{ port: number; close: () => Promise<void> }> {
    const s = createServer(handler);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    const port = (s.address() as AddressInfo).port;
    return {
      port,
      close: () =>
        new Promise<void>((r) => {
          s.closeAllConnections();
          s.close(() => r());
        }),
    };
  }

  it('probe accepts a real preview /status and sends no credentials', async () => {
    const seen: Record<string, unknown>[] = [];
    const f = await fakeServer((req, res) => {
      seen.push({ url: req.url, method: req.method, auth: req.headers.authorization, cookie: req.headers.cookie });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(okStatus));
    });
    try {
      expect(await probeExistingPreview(f.port, 1000)).toBe(true);
      expect(seen).toEqual([{ url: '/status', method: 'GET', auth: undefined, cookie: undefined }]);
    } finally {
      await f.close();
    }
  });

  it('probe rejects redirects, other apps and slow servers', async () => {
    const redirect = await fakeServer((_req, res) => {
      res.writeHead(302, { Location: 'http://127.0.0.1:1/status' });
      res.end();
    });
    const html = await fakeServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html></html>');
    });
    const slow = await fakeServer(() => undefined);
    try {
      expect(await probeExistingPreview(redirect.port, 1000)).toBe(false);
      expect(await probeExistingPreview(html.port, 1000)).toBe(false);
      const t0 = Date.now();
      expect(await probeExistingPreview(slow.port, 200)).toBe(false);
      expect(Date.now() - t0).toBeLessThan(1500);
    } finally {
      await Promise.all([redirect.close(), html.close(), slow.close()]);
    }
  });
});
