import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

// Cloudflare Pages（project atomiru）+ 非公開Worker構成の設定・Functions・CIを確認する。
const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const jsonc = (raw: string): Record<string, any> => JSON.parse(raw.replace(/^\s*\/\/.*$/gm, ''));

type Ctx = { request: Request; env: Record<string, unknown> };
type OnRequest = (ctx: Ctx) => Promise<Response>;
const loadOnRequest = async (p: string): Promise<OnRequest> =>
  ((await import(/* @vite-ignore */ new URL(`../${p}`, import.meta.url).href)) as { onRequest: OnRequest }).onRequest;

const FUNCTIONS = ['pages/functions/api/[[path]].js', 'pages/functions/share/[[path]].js'] as const;

describe('pages/wrangler.jsonc', () => {
  const raw = read('pages/wrangler.jsonc');
  const cfg = jsonc(raw);

  it('project名・出力先・Workerへの Service Binding だけを持つ', () => {
    expect(cfg.name).toBe('atomiru');
    expect(cfg.pages_build_output_dir).toBe('./dist');
    expect(cfg.services).toEqual([{ binding: 'ATOMIRU', service: 'atomiru' }]);
    expect(cfg.kv_namespaces).toBeUndefined();
    expect(cfg.durable_objects).toBeUndefined();
    expect(cfg.vars).toBeUndefined();
    expect(raw).not.toMatch(/TMDB_API_TOKEN|ENABLE_UPSTREAM|account_id/);
  });

  it('Service Binding先はWorker設定の名前と一致', () => {
    expect(jsonc(read('wrangler.jsonc')).name).toBe(cfg.services[0].service);
  });
});

describe('Pages Functions', () => {
  it('/api・/share 以外の Functions や _worker.js を置かない（他パスは静的のみ）', () => {
    for (const f of FUNCTIONS) expect(existsSync(new URL(`../${f}`, import.meta.url))).toBe(true);
    for (const f of ['pages/functions/[[path]].js', 'pages/functions/_middleware.js', 'pages/_worker.js', 'pages/functions/index.js']) {
      expect(existsSync(new URL(`../${f}`, import.meta.url))).toBe(false);
    }
  });

  for (const f of FUNCTIONS) {
    it(`${f} は元Requestを同一オブジェクトのままWorkerへ渡し、応答をそのまま返す`, async () => {
      const onRequest = await loadOnRequest(f);
      const res = new Response('ok', { status: 201 });
      const fetch = vi.fn(async () => res);
      const request = new Request('https://atomiru.pages.dev/api/refill?x=1', { method: 'POST', body: '{}' });
      const out = await onRequest({ request, env: { ATOMIRU: { fetch } } });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls[0]).toEqual([request]);
      expect((fetch.mock.calls[0] as unknown[])[0]).toBe(request);
      expect(out).toBe(res);
    });

    it(`${f} はBinding未設定なら503（静的配信へフォールバックしない）`, async () => {
      const onRequest = await loadOnRequest(f);
      const out = await onRequest({ request: new Request('https://atomiru.pages.dev/share/movie/1'), env: {} });
      expect(out.status).toBe(503);
      expect(out.headers.get('cache-control')).toBe('no-store');
    });
  }
});

describe('GET /api/analytics-region', () => {
  const FILE = 'pages/functions/api/analytics-region.js';
  const call = async (cf: unknown, init: RequestInit = {}, query = '') => {
    const fetch = vi.fn();
    const request = new Request(`https://atomiru.pages.dev/api/analytics-region${query}`, init);
    if (cf !== undefined) Object.defineProperty(request, 'cf', { value: cf });
    return { res: await (await loadOnRequest(FILE))({ request, env: { ATOMIRU: { fetch } } }), fetch };
  };

  it('request.cf.countryがJPの時だけtrue。国名を返さず、保存させず、Workerへも渡さない', async () => {
    const { res, fetch } = await call({ country: 'JP' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ jp: true });
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('不明・日本以外はfalse', async () => {
    for (const cf of [undefined, null, {}, { country: 'US' }, { country: 'T1' }, { country: 'XX' }, { country: 'jp' }, { country: ['JP'] }]) {
      expect(await (await call(cf)).res.json(), JSON.stringify(cf)).toEqual({ jp: false });
    }
  });

  it('ヘッダーやクエリの国は信用しない', async () => {
    const headers = { 'cf-ipcountry': 'JP', 'accept-language': 'ja-JP', 'x-forwarded-for': '203.0.113.1' };
    for (const cf of [undefined, { country: 'US' }]) {
      expect(await (await call(cf, { headers }, '?country=JP&jp=true')).res.json()).toEqual({ jp: false });
    }
  });

  it.each(['POST', 'HEAD', 'PUT', 'DELETE', 'OPTIONS'])('%sは405で断り、Workerへ流さない', async (method) => {
    const { res, fetch } = await call({ country: 'JP' }, { method });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('GET');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('deploy workflow', () => {
  const wf = read('.github/workflows/deploy.yml');

  it('Worker配備の後にPagesをpages/から配備し、deployゲートを維持', () => {
    const worker = wf.indexOf('name: Deploy Worker (private)');
    const prepare = wf.indexOf('name: Prepare Pages output');
    const pages = wf.indexOf('name: Deploy Pages');
    expect(prepare).toBeGreaterThan(0);
    expect(worker).toBeGreaterThan(prepare);
    expect(pages).toBeGreaterThan(worker);
    expect(wf).toContain('workingDirectory: pages');
    expect(wf).toContain('cp -R dist pages/dist');
    expect(wf).toContain('command: pages deploy --project-name ${{ env.PAGES_PROJECT }} --branch ${{ env.PAGES_PRODUCTION_BRANCH }}');
    expect(wf).toContain('PAGES_PROJECT: atomiru');
    expect(wf).toContain('PAGES_PRODUCTION_BRANCH: main');
    // Cloudflareの秘密を参照する手順はすべてdeployゲート付き
    const steps = wf.split(/\n(?=\s+- name: )/);
    const secretSteps = steps.filter((s) => s.includes('secrets.'));
    expect(secretSteps).toHaveLength(2);
    for (const s of secretSteps) {
      expect(s).toContain("if: github.ref == 'refs/heads/main' && vars.DEPLOY_ENABLED == 'true'");
    }
  });

  it('公開URLをPages project名と照合し、静的のみの誤配備を防ぐ検査を持つ', () => {
    expect(wf).toContain('"${PUBLIC_SITE_URL}" != "https://${PAGES_PROJECT}.pages.dev"');
    expect(wf).toContain("test -f 'pages/functions/api/[[path]].js'");
    expect(wf).toContain("test -f 'pages/functions/share/[[path]].js'");
    expect(wf).toContain('"services": [{ "binding": "ATOMIRU", "service": "atomiru" }]');
    expect(wf).toContain('pages/dist/_worker.js');
    expect(wf).toContain('pages/dist/_routes.json');
    // CIのgrepがpages/wrangler.jsoncの実際の記述と一致すること
    expect(read('pages/wrangler.jsonc')).toContain('"services": [{ "binding": "ATOMIRU", "service": "atomiru" }]');
    expect(read('pages/wrangler.jsonc')).toContain('"pages_build_output_dir": "./dist"');
    expect(read('wrangler.jsonc')).toContain('"workers_dev": false');
    expect(read('wrangler.jsonc')).toContain('"preview_urls": false');
  });

  it('公開URL・設定に *.workers.dev を使わない', () => {
    for (const p of ['.github/workflows/deploy.yml', 'wrangler.jsonc', 'pages/wrangler.jsonc', 'README.md']) {
      expect(read(p)).not.toMatch(/[a-z0-9-]+\.workers\.dev/);
    }
  });
});
