import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleSharePage, lookupShareWork, renderSharePage, safeOrigin } from '../worker/share-page';
import type { KvReadPort } from '../worker/types';
import { parseCatalogJson } from '../src/domain/index';

// 外部通信なし。KVはモック、上流fetchは呼ばれたら失敗にする。
const upstream = vi.fn(async () => new Response('should not be called'));
vi.stubGlobal('fetch', upstream);
afterEach(() => upstream.mockClear());

const NOW = Date.parse('2026-12-09T03:00:00Z'); // JST 2026-12-09 12:00
const SRC = '2026-12-08T18:00:00.000Z'; // JST 2026-12-09 03:00
const iso = (ms: number): string => new Date(ms).toISOString();
const H = 3600_000;

function work(key: string, title: string, posterPath: string | null, year: number | null = 2010) {
  const [mediaType, id] = key.split(':') as [string, string];
  return { key, id: Number(id), mediaType, title, overview: '', posterPath, year, genreIds: [], isJapaneseAnime: false };
}

function catalog(over: Record<string, unknown> = {}) {
  const src = Date.parse(SRC);
  return {
    schemaVersion: 1,
    version: 'jp-2026-12-09-abc',
    jobDateJst: '2026-12-09',
    region: 'JP',
    language: 'ja-JP',
    providerIds: { movie: [8], tv: [8] },
    sourceFetchedAt: SRC,
    publishPreparedAt: SRC,
    freshUntil: iso(src + 24 * H),
    expiresAt: iso(src + 72 * H),
    imageConfig: { secureBaseUrl: 'https://image.tmdb.org/t/p/', posterSize: 'w342', fetchedAt: SRC, expiresAt: iso(src + 30 * 24 * H) },
    items: [
      work('movie:123', '映画<script>alert(1)</script>&"\'', '/movie123.jpg'),
      work('tv:123', 'ドラマ123', '/tv123.jpg', null),
      work('movie:7', '画像なし', null),
    ],
    ...over,
  };
}

function kvMeta(body: string, over: Record<string, unknown> = {}) {
  const src = Date.parse(SRC);
  return {
    schemaVersion: 1,
    version: 'jp-2026-12-09-abc',
    jobDateJst: '2026-12-09',
    region: 'JP',
    sourceFetchedAt: SRC,
    freshUntil: iso(src + 24 * H),
    expiresAt: iso(src + 72 * H),
    byteLength: new TextEncoder().encode(body).byteLength,
    ...over,
  };
}

function kvWith(body: string | null, meta?: unknown, opts: { throws?: boolean } = {}) {
  const getWithMetadata = vi.fn(async (key: string) => {
    if (opts.throws) throw new Error('kv down');
    if (body === null || key !== 'catalog:jp:2026-12-09') return { value: null, metadata: null };
    return { value: new Response(body).body!, metadata: meta ?? kvMeta(body) };
  });
  const kv: KvReadPort = { getWithMetadata };
  return { kv, getWithMetadata };
}

const BODY = JSON.stringify(catalog());
const ORIGIN = 'https://atomiru.example.com';
const req = (path: string, init: RequestInit = {}) => new Request(`${ORIGIN}${path}`, init);

function metaContent(html: string, attr: 'property' | 'name', key: string): string | null {
  const m = new RegExp(`<meta ${attr}="${key.replace(/[.:]/g, '\\$&')}" content="([^"]*)" />`).exec(html);
  return m ? m[1]! : null;
}
function headOf(html: string): string {
  return html.slice(html.indexOf('<head>'), html.indexOf('</head>'));
}

describe('fixture', () => {
  it('試験用カタログは正規の検証を通る', () => {
    expect(parseCatalogJson(BODY).ok).toBe(true);
  });
});

describe('/share/* 作品別共有ページ', () => {
  it('正常: 映画のポスター・作品名でOGP/Twitterカード/canonicalを初期headに出す（静的HTML・no-store・CSP）', async () => {
    const { kv, getWithMetadata } = kvWith(BODY);
    const res = await handleSharePage(req('/share/movie/123'), { kv, now: () => NOW });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    const csp = res.headers.get('Content-Security-Policy')!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("img-src 'self' https://image.tmdb.org");
    expect(csp).toMatch(/style-src 'sha256-[A-Za-z0-9+/=]+'/);
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toContain('script-src');
    const html = await res.text();
    const head = headOf(html);
    const poster = 'https://image.tmdb.org/t/p/w342/movie123.jpg';
    expect(metaContent(head, 'property', 'og:image')).toBe(poster);
    expect(metaContent(head, 'name', 'twitter:image')).toBe(poster);
    expect(metaContent(head, 'name', 'twitter:card')).toBe('summary');
    expect(metaContent(head, 'property', 'og:type')).toBe('video.movie');
    expect(metaContent(head, 'property', 'og:url')).toBe(`${ORIGIN}/share/movie/123`);
    expect(head).toContain(`<link rel="canonical" href="${ORIGIN}/share/movie/123" />`);
    for (const k of ['og:title', 'og:description', 'og:image:alt']) expect(metaContent(head, 'property', k), k).toBeTruthy();
    for (const k of ['twitter:title', 'twitter:description', 'twitter:image:alt']) expect(metaContent(head, 'name', k), k).toBeTruthy();
    // 作品名はエスケープ済み。生のタグ・引用符は出ない。
    expect(html).not.toContain('<script');
    expect(metaContent(head, 'property', 'og:title')).toBe('『映画&lt;script&gt;alert(1)&lt;/script&gt;&amp;&quot;&#39;』｜アトミル');
    expect(html).toContain('<h1>映画&lt;script&gt;alert(1)&lt;/script&gt;&amp;&quot;&#39;</h1>');
    // 人向け: ポスター・黒猫ロゴ・「アトミルで探す」→/・TMDB帰属
    expect(html).toContain(`<img class="poster" src="${poster}"`);
    expect(html).toContain('src="/brand/atomiru.svg"');
    expect(html).toContain('<a class="cta" href="/">アトミルで探す</a>');
    expect(html).toContain('This product uses the TMDB API but is not endorsed or certified by TMDB.');
    expect(html).toContain('name="viewport"');
    // KV読取りのみ（最大4reads）・上流0
    expect(getWithMetadata.mock.calls.length).toBeLessThanOrEqual(4);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('映画とTVの同IDは別作品として表示する', async () => {
    const { kv } = kvWith(BODY);
    const html = await (await handleSharePage(req('/share/tv/123'), { kv, now: () => NOW })).text();
    expect(metaContent(html, 'property', 'og:title')).toBe('『ドラマ123』｜アトミル');
    expect(metaContent(html, 'property', 'og:image')).toBe('https://image.tmdb.org/t/p/w342/tv123.jpg');
    expect(metaContent(html, 'property', 'og:type')).toBe('video.tv_show');
    expect(metaContent(html, 'property', 'og:url')).toBe(`${ORIGIN}/share/tv/123`);
    expect(html).not.toContain('movie123');
  });

  const FALLBACK = `${ORIGIN}/brand/atomiru-share.png`;
  async function expectFallback(res: Response): Promise<string> {
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const html = await res.text();
    expect(metaContent(html, 'property', 'og:image')).toBe(FALLBACK);
    expect(metaContent(html, 'name', 'twitter:image')).toBe(FALLBACK);
    expect(metaContent(html, 'name', 'twitter:card')).toBe('summary_large_image');
    expect(html).not.toContain('image.tmdb.org/t/p');
    expect(html).toContain('<a class="cta" href="/">アトミルで探す</a>');
    expect(upstream).not.toHaveBeenCalled();
    return html;
  }

  it('画像なし作品は作品名を出しつつ共通画像へフォールバック', async () => {
    const { kv } = kvWith(BODY);
    const html = await expectFallback(await handleSharePage(req('/share/movie/7'), { kv, now: () => NOW }));
    expect(metaContent(html, 'property', 'og:title')).toBe('『画像なし』｜アトミル');
  });

  it('作品欠損・KV欠落・KV障害・期限切れ・不正カタログ・不正metadataは共通画像のサイト共通ページ', async () => {
    const cases: Array<[string, { kv: KvReadPort }, number]> = [
      ['作品欠損', kvWith(BODY), NOW],
      ['KV欠落', kvWith(null), NOW],
      ['KV障害', kvWith(BODY, undefined, { throws: true }), NOW],
      ['期限切れ', kvWith(BODY), Date.parse(SRC) + 72 * H],
      ['不正カタログ', kvWith(JSON.stringify({ ...catalog(), region: 'US' })), NOW],
      ['不正JSON', kvWith('{"items":[1]}'), NOW],
      ['不正metadata', kvWith(BODY, kvMeta(BODY, { region: 'US' })), NOW],
      ['本文がmetadataより長い', kvWith(BODY, kvMeta(BODY, { byteLength: 10 })), NOW],
    ];
    for (const [name, { kv }, now] of cases) {
      const path = name === '作品欠損' ? '/share/movie/999' : '/share/movie/123';
      const html = await expectFallback(await handleSharePage(req(path), { kv, now: () => now }));
      expect(metaContent(html, 'property', 'og:title'), name).toBe('アトミル｜次に観る一本を、スワイプで。');
      expect(metaContent(html, 'property', 'og:type'), name).toBe('website');
      expect(metaContent(html, 'property', 'og:url'), name).toBe(`${ORIGIN}${path}`);
    }
  });

  it('画像設定の期限切れ・許可外ベースURLはポスターを出さない', async () => {
    const src = Date.parse(SRC);
    const expiredImg = JSON.stringify(catalog({ imageConfig: { secureBaseUrl: 'https://image.tmdb.org/t/p/', posterSize: 'w342', fetchedAt: iso(src - 30 * 24 * H), expiresAt: iso(NOW - 1) } }));
    await expectFallback(await handleSharePage(req('/share/movie/123'), { kv: kvWith(expiredImg).kv, now: () => NOW }));
    const evil = JSON.stringify(catalog({ imageConfig: { secureBaseUrl: 'https://evil.example.com/t/p/', posterSize: 'w342', fetchedAt: SRC, expiresAt: iso(src + H * 100) } }));
    await expectFallback(await handleSharePage(req('/share/movie/123'), { kv: kvWith(evil).kv, now: () => NOW }));
  });

  it('HEADは同じヘッダーで本文なし。GET/HEAD以外は405', async () => {
    const { kv } = kvWith(BODY);
    const head = await handleSharePage(req('/share/movie/123', { method: 'HEAD' }), { kv, now: () => NOW });
    expect(head.status).toBe(200);
    expect(head.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(head.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    expect(head.body).toBeNull();
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      const { kv: kv2, getWithMetadata } = kvWith(BODY);
      const res = await handleSharePage(req('/share/movie/123', { method }), { kv: kv2, now: () => NOW });
      expect(res.status, method).toBe(405);
      expect(res.headers.get('Allow')).toBe('GET, HEAD');
      expect(getWithMetadata).not.toHaveBeenCalled();
    }
  });

  it('固定形式以外のパスは404（KVを読まない）', async () => {
    for (const p of ['/share/', '/share/movie/0', '/share/movie/012', '/share/movie/123/', '/share/movie/9007199254740992', '/share/person/1', '/share/movie/1/x', '/share/movie/abc', '/share/movie/%31']) {
      const { kv, getWithMetadata } = kvWith(BODY);
      const res = await handleSharePage(req(p), { kv, now: () => NOW });
      expect(res.status, p).toBe(404);
      expect(getWithMetadata).not.toHaveBeenCalled();
    }
  });

  it('任意クエリ・ヘッダーはHTMLに出さず、canonicalはクエリなし', async () => {
    const { kv } = kvWith(BODY);
    const res = await handleSharePage(
      req('/share/movie/123?img=https://evil.example.com/x.png&title=%3Cb%3Ehack&url=https://evil.example.com', {
        headers: { 'User-Agent': 'Twitterbot/1.0', Referer: 'https://evil.example.com/', 'X-Forwarded-Host': 'evil.example.com' },
      }),
      { kv, now: () => NOW },
    );
    const html = await res.text();
    expect(html).not.toMatch(/evil|hack/);
    expect(html).toContain(`<link rel="canonical" href="${ORIGIN}/share/movie/123" />`);
  });

  it('クローラーと一般ブラウザに同じHTML', async () => {
    const a = await (await handleSharePage(req('/share/movie/123', { headers: { 'User-Agent': 'Twitterbot/1.0' } }), { kv: kvWith(BODY).kv, now: () => NOW })).text();
    const b = await (await handleSharePage(req('/share/movie/123', { headers: { 'User-Agent': 'Mozilla/5.0 (iPhone)' } }), { kv: kvWith(BODY).kv, now: () => NOW })).text();
    expect(a).toBe(b);
  });

  it('originの検証: 認証情報・不正ホストは拒否、正常ホストはそのまま', async () => {
    expect(safeOrigin('https://atomiru.example.com/share/movie/1')).toBe('https://atomiru.example.com');
    expect(safeOrigin('http://localhost:8787/share/movie/1')).toBe('http://localhost:8787');
    expect(safeOrigin('http://atomiru.example.com/share/movie/1')).toBeNull();
    expect(safeOrigin('https://[::1]/share/movie/1')).toBeNull();
    expect(safeOrigin('https://u:p@atomiru.example.com/share/movie/1')).toBeNull();
    const res = await handleSharePage(new Request('http://evil.example.com/share/movie/123'), { kv: kvWith(BODY).kv, now: () => NOW });
    expect(res.status).toBe(400);
  });

  it('lookupShareWorkは元リクエストを渡さず固定GETでKVだけ読む', async () => {
    const { kv, getWithMetadata } = kvWith(BODY);
    const w = await lookupShareWork({ mediaType: 'tv', id: 123 }, { kv, now: () => NOW });
    expect(w).toEqual({ title: 'ドラマ123', mediaType: 'tv', year: null, posterUrl: 'https://image.tmdb.org/t/p/w342/tv123.jpg' });
    expect(getWithMetadata.mock.calls.every((c) => (c as unknown[])[1] === 'stream')).toBe(true);
  });

  it('renderSharePageは全可変値をエスケープする', () => {
    const html = renderSharePage(ORIGIN, { mediaType: 'movie', id: 1 }, { title: '"><img src=x onerror=alert(1)>', mediaType: 'movie', year: 2000, posterUrl: null });
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&quot;&gt;&lt;img src=x onerror=alert(1)&gt;');
  });
});
