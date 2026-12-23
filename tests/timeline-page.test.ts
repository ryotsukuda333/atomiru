import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

// /timeline のSSR（Pages Function）。データは Service Binding の /api/timeline だけから取る。
type Ctx = { request: Request; env: Record<string, unknown> };
type OnRequest = (ctx: Ctx) => Promise<Response>;
const FN = 'pages/functions/timeline/[[path]].js';
const loadOnRequest = async (): Promise<OnRequest> =>
  ((await import(/* @vite-ignore */ new URL(`../${FN}`, import.meta.url).href)) as { onRequest: OnRequest }).onRequest;
const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

const AT = Date.UTC(2026, 11, 23, 5, 7, 30); // JST 2026-12-23 14:07
const item = (o: Record<string, unknown> = {}) => ({
  key: 'movie:550',
  title: 'ファイト・クラブ',
  posterPath: '/abc123.jpg',
  mediaType: 'movie',
  year: 1999,
  overview: 'あらすじ',
  isJapaneseAnime: false,
  sourceFetchedAt: '2026-12-20T03:00:00.000Z',
  at: AT,
  ...o,
});

function env(body: unknown, status = 200) {
  const fetch = vi.fn(async (_req: Request) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
  return { fetch, env: { ATOMIRU: { fetch } } };
}
const req = (path: string, init?: RequestInit) => new Request(`https://atomiru.pages.dev${path}`, init);

describe('timeline SSR', () => {
  it('Function と静的アセットがある', () => {
    for (const f of [FN, 'public/timeline.css', 'public/timeline.js']) expect(existsSync(new URL(`../${f}`, import.meta.url))).toBe(true);
  });

  it('一覧: 紹介文・JST時刻・ポスター・詳細リンク・canonical・続きリンク', async () => {
    const onRequest = await loadOnRequest();
    const { fetch, env: e } = env({ items: [item(), item({ key: 'tv:1', mediaType: 'tv', posterPath: null, at: AT - 1000, year: null })], nextBefore: AT - 1000 });
    const res = await onRequest({ request: req('/timeline'), env: e });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const html = await res.text();
    expect(html).toContain('みんなのタイムライン');
    expect(html).toContain('みんなが「あとで観る」に加えた作品を、新しい順に紹介します。');
    // 補足の段落（tl-note）は出さず、公開期限も書かない。
    expect(html).not.toContain('設定から');
    expect(html).not.toContain('tl-note');
    expect(html).not.toMatch(/最大7日|直近7日|7日間/);
    expect(html).toContain('2026年12月23日 14:07');
    expect(html).toContain('https://image.tmdb.org/t/p/w342/abc123.jpg');
    expect(html).toContain('tl-noposter');
    expect(html).toContain(`href="/timeline/${AT}"`);
    expect(html).toContain(`href="/timeline?before=${AT - 1000}"`);
    expect(html).toContain('<link rel="canonical" href="https://atomiru.pages.dev/timeline">');
    expect(html).not.toContain('noindex');
    expect(html).toContain('TMDB');
    expect(html).not.toMatch(/<script>|<script(?![^>]*src="\/timeline\.js")/);
    const sent = fetch.mock.calls[0]![0];
    expect(sent.url).toBe('https://atomiru.pages.dev/api/timeline');
    expect([...sent.headers.keys()]).toEqual([]);
  });

  it('エスケープ: タイトル・あらすじのHTMLを無害化し、不正なposterPathは使わない', async () => {
    const onRequest = await loadOnRequest();
    const { env: e } = env({ items: [item({ title: '<script>alert(1)</script>', overview: '"><img onerror=x>', posterPath: '//evil.example/x.jpg' })], nextBefore: null });
    const html = await (await onRequest({ request: req('/timeline'), env: e })).text();
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<img onerror');
    expect(html).not.toContain('evil.example');
    expect(html).toContain('ここまでがタイムラインのすべてです。');
  });

  it('空・エラー・不正before', async () => {
    const onRequest = await loadOnRequest();
    const empty = await onRequest({ request: req('/timeline'), env: env({ items: [], nextBefore: null }).env });
    expect(empty.status).toBe(200);
    const emptyHtml = await empty.text();
    expect(emptyHtml).toContain('まだ作品がありません。');
    expect(emptyHtml).toContain('<a href="/">トップで作品を探す</a>');
    // 表示できる作品が0件でも nextBefore が前へ進むなら手動の続きリンクを出す。進まないなら出さない。
    const skip = await (await onRequest({ request: req(`/timeline?before=${AT}`), env: env({ items: [], nextBefore: AT - 10 }).env })).text();
    expect(skip).toContain(`href="/timeline?before=${AT - 10}"`);
    const stuck = await (await onRequest({ request: req(`/timeline?before=${AT}`), env: env({ items: [], nextBefore: AT }).env })).text();
    expect(stuck).not.toContain('rel="next"');
    expect(stuck).toContain('これより前の作品はありません。');
    const err = await onRequest({ request: req('/timeline'), env: env({ error: 'x' }, 500).env });
    expect(err.status).toBe(503);
    expect(await err.text()).toContain('読み込めませんでした');
    const bad = await onRequest({ request: req('/timeline?before=abc'), env: env({ items: [] }).env });
    expect(bad.status).toBe(400);
    const paged = await onRequest({ request: req(`/timeline?before=${AT}`), env: env({ items: [item({ at: AT - 5 })], nextBefore: null }).env });
    expect(await paged.text()).toContain('noindex');
  });

  it('詳細: before=at+1 で取得し完全一致の記録だけ表示、TMDBリンクとnoindex', async () => {
    const onRequest = await loadOnRequest();
    const { fetch, env: e } = env({ items: [item({ at: AT })], nextBefore: null });
    const res = await onRequest({ request: req(`/timeline/${AT}`), env: e });
    expect(res.status).toBe(200);
    expect(fetch.mock.calls[0]![0].url).toBe(`https://atomiru.pages.dev/api/timeline?before=${AT + 1}`);
    const html = await res.text();
    expect(html).toContain('noindex');
    expect(html).toContain('ファイト・クラブ');
    expect(html).toContain('https://www.themoviedb.org/movie/550"');
    expect(html).toContain('https://www.themoviedb.org/movie/550/watch?locale=JP');
    expect(html).toContain('作品を確認');
    expect(html).toContain('配信先を確認');
    expect(html).toContain('href="/timeline"');
  });

  it('詳細だけに「あとで観るに追加」とmodule scriptを出し、保存元データを属性エスケープで渡す', async () => {
    const onRequest = await loadOnRequest();
    const evil = item({ title: '"><script>x</script>', overview: `a"b'c<d>` });
    const html = await (await onRequest({ request: req(`/timeline/${AT}`), env: env({ items: [evil], nextBefore: null }).env })).text();
    expect(html).toContain('あとで観るに追加</button>');
    expect(html).toContain('<script type="module" src="/timeline-save.js"></script>');
    expect(html).toContain('data-key="movie:550"');
    expect(html).toContain('data-media-type="movie"');
    expect(html).toContain('data-poster-path="/abc123.jpg"');
    expect(html).toContain('data-year="1999"');
    expect(html).toContain('data-anime="0"');
    expect(html).toContain('data-source-fetched-at="2026-12-20T03:00:00.000Z"');
    expect(html).toContain('data-title="&#34;&#62;&#60;script&#62;x&#60;/script&#62;"');
    expect(html).toContain('data-overview="a&#34;b&#39;c&#60;d&#62;"');
    expect(html).not.toContain('<script>x');
    expect(html).toContain('タイムラインには掲載されません');
    // 一覧には出さない
    const list = await (await onRequest({ request: req('/timeline'), env: env({ items: [item()], nextBefore: null }).env })).text();
    expect(list).not.toContain('tl-save');
    expect(list).not.toContain('timeline-save.js');
  });

  it('詳細: 保存元データ（取得時刻・アニメ判定）が欠ける/不正ならボタンもscriptも出さない', async () => {
    const onRequest = await loadOnRequest();
    for (const o of [{ sourceFetchedAt: undefined }, { sourceFetchedAt: 'x"><b>' }, { isJapaneseAnime: 'yes' }]) {
      const html = await (await onRequest({ request: req(`/timeline/${AT}`), env: env({ items: [item(o)], nextBefore: null }).env })).text();
      expect(html).toContain('ファイト・クラブ');
      expect(html).not.toContain('tl-save');
      expect(html).not.toContain('timeline-save.js');
    }
  });

  it('保存スクリプトは共有DBとtoken付きdecideを使い、タイムラインへPOSTしない', () => {
    const src = read('src/timeline-save.ts');
    expect(src).toContain('openMiruStorage({ dbName: SHARED_DB_NAME })');
    expect(src).toContain('readDecisions()');
    expect(src).toMatch(/decide\(src\.work\.key, 'saved', mutationToken, src\)/);
    expect(src).not.toMatch(/fetch\(|\/api\/timeline|innerHTML/);
    const vite = read('vite.config.ts');
    expect(vite).toContain("'timeline-save': 'src/timeline-save.ts'");
    expect(vite).toContain("'timeline-save.js'");
    expect(read('public/timeline.css')).toContain('.tl-save');
  });

  it('詳細: 一致しない・期限切れは404、不正パスは404でAPIを呼ばない', async () => {
    const onRequest = await loadOnRequest();
    const miss = await onRequest({ request: req(`/timeline/${AT}`), env: env({ items: [item({ at: AT - 1 })], nextBefore: null }).env });
    expect(miss.status).toBe(404);
    for (const p of ['/timeline/abc', '/timeline/0', '/timeline/1/2', '/timeline/99999999999999999999']) {
      const { fetch, env: e } = env({ items: [] });
      const res = await onRequest({ request: req(p), env: e });
      expect(res.status).toBe(404);
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it('GET/HEAD以外は405、HEADは本文なし', async () => {
    const onRequest = await loadOnRequest();
    const post = await onRequest({ request: req('/timeline', { method: 'POST', body: '{}' }), env: env({ items: [] }).env });
    expect(post.status).toBe(405);
    const head = await onRequest({ request: req('/timeline', { method: 'HEAD' }), env: env({ items: [], nextBefore: null }).env });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  });

  it('クライアントJSはinnerHTMLを使わず、重複・無限読み込みを防ぐ', () => {
    const js = read('public/timeline.js');
    expect(js).not.toMatch(/innerHTML|insertAdjacentHTML|eval\(/);
    expect(js).toContain('IntersectionObserver');
    expect(js).toContain('if (loading');
    expect(js).toContain('nb < requested');
    // 0件ページが続いても番兵が見えていれば再observeで続け、MAX_EMPTY回で手動に切り替える。
    expect(js).toContain('const MAX_EMPTY = 4;');
    expect(js).toContain('manualOnly = emptyScans >= MAX_EMPTY;');
    expect(js).toMatch(/if \(added > 0\) \{\s*emptyScans = 0;/);
    expect(js).toMatch(/observer\.unobserve\(more\);\s*observer\.observe\(more\);/);
    // 失敗時は再observeしない（again はtry内の成功経路でだけ立つ）。
    expect(js).toMatch(/catch \{\s*failed = true;/);
  });

  it('一覧: 初回が0件でも nextBefore が進むなら空の ol と timeline.js を出す', async () => {
    const onRequest = await loadOnRequest();
    const res = await onRequest({ request: req('/timeline'), env: env({ items: [], nextBefore: AT - 1000 }).env });
    const html = await res.text();
    expect(html).toContain('<ol class="tl-list" id="tl-list" aria-label="タイムライン"></ol>');
    expect(html).toContain('<script src="/timeline.js" defer></script>');
    expect(html).toContain(`data-next-before="${AT - 1000}"`);
    // 進まない nextBefore はリンクもscriptも出さない。
    const stuck = await (await onRequest({ request: req(`/timeline?before=${AT}`), env: env({ items: [], nextBefore: AT }).env })).text();
    expect(stuck).not.toContain('timeline.js');
    expect(stuck).not.toContain('tl-next');
  });

  it('一覧・詳細: TOPと同じヘッダー（ロゴ140・時計/ベル/メニュー）と「TOPに戻る」', async () => {
    const onRequest = await loadOnRequest();
    const { env: e } = env({ items: [item()], nextBefore: null });
    for (const path of ['/timeline', `/timeline/${AT}`]) {
      const html = await (await onRequest({ request: req(path), env: e })).text();
      expect(html).toContain('<header class="top">');
      expect(html).toContain('width="140" height="34"');
      expect(html).toContain('href="/timeline" aria-label="みんなのタイムライン"');
      expect(html).toContain('href="/#notices" aria-label="お知らせ"');
      expect(html).toContain('href="/#menu" aria-label="メニュー"');
      expect(html).toContain('M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 1.75H5z');
      expect(html).toContain('<a href="/">← TOPに戻る</a>');
    }
    const css = read('public/timeline.css');
    expect(css).toMatch(/\.top \{ position: sticky;[^}]*min-height: 56px;[^}]*background: var\(--grain\), var\(--paper\)/); expect(css).toMatch(/body \{[^}]*max-width: 480px;/);
  });
});
