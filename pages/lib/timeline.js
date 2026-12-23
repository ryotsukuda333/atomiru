// /timeline（みんなのタイムライン）のSSR。データは Service Binding 経由の /api/timeline だけから取る。
// 依存なし。すべての動的値はエスケープし、インラインスクリプトは出さない。

export const SITE = 'https://atomiru.pages.dev';
const KEY_RE = /^(movie|tv):([1-9][0-9]{0,9})$/;
const POSTER_RE = /^\/[A-Za-z0-9_-]{1,100}\.(?:jpg|jpeg|png|webp)$/;
const MS_RE = /^[1-9][0-9]{0,15}$/;
const JST = 9 * 60 * 60 * 1000;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export function esc(v) {
  return String(v).replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** before/at のms。不正は undefined。 */
export function parseMs(raw) {
  if (typeof raw !== 'string' || !MS_RE.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : undefined;
}

export function posterUrl(path) {
  return typeof path === 'string' && POSTER_RE.test(path) ? `https://image.tmdb.org/t/p/w342${path}` : null;
}

export function formatJst(at) {
  const d = new Date(at + JST);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

function cleanItem(v) {
  if (typeof v !== 'object' || v === null) return null;
  const { key, title, posterPath, mediaType, year, overview, at, isJapaneseAnime, sourceFetchedAt } = v;
  const m = typeof key === 'string' ? KEY_RE.exec(key) : null;
  if (!m || m[1] !== mediaType) return null;
  if (typeof title !== 'string' || !title.trim()) return null;
  if (!Number.isSafeInteger(at) || at <= 0) return null;
  return {
    key,
    id: m[2],
    mediaType,
    title: title.slice(0, 200),
    posterPath: typeof posterPath === 'string' ? posterPath : null,
    year: Number.isSafeInteger(year) && year > 1800 && year < 3000 ? year : null,
    overview: typeof overview === 'string' ? overview.slice(0, 2000) : '',
    isJapaneseAnime: typeof isJapaneseAnime === 'boolean' ? isJapaneseAnime : null,
    sourceFetchedAt: typeof sourceFetchedAt === 'string' && ISO_RE.test(sourceFetchedAt) ? sourceFetchedAt : null,
    at,
  };
}

/** 詳細の「あとで観るに追加」（保存元データが揃うときだけ）。値はすべて属性エスケープ。 */
export function saveButtonHtml(item) {
  if (item.isJapaneseAnime === null || item.sourceFetchedAt === null) return '';
  const attrs = {
    'data-key': item.key,
    'data-title': item.title,
    'data-poster-path': item.posterPath ?? '',
    'data-media-type': item.mediaType,
    'data-year': item.year ?? '',
    'data-overview': item.overview,
    'data-anime': item.isJapaneseAnime ? '1' : '0',
    'data-source-fetched-at': item.sourceFetchedAt,
  };
  const a = Object.entries(attrs).map(([k, v]) => ` ${k}="${esc(v)}"`).join('');
  return `<p class="tl-save-row"><button type="button" class="tl-save"${a}>あとで観るに追加</button><span class="tl-save-status" role="status" aria-live="polite"></span></p><p class="tl-save-note">この端末の「あとで観る」にだけ追加します。タイムラインには掲載されません。</p>`;
}

/** 応答を検証して {items,nextBefore} に。不正なら null。 */
export function cleanPage(v) {
  if (typeof v !== 'object' || v === null || !Array.isArray(v.items)) return null;
  const items = v.items.map(cleanItem).filter(Boolean);
  const nb = v.nextBefore;
  return { items, nextBefore: Number.isSafeInteger(nb) && nb > 0 ? nb : null };
}

async function fetchPage(env, origin, before) {
  const qs = before == null ? '' : `?before=${before}`;
  try {
    const res = await env.ATOMIRU.fetch(new Request(`${origin}/api/timeline${qs}`));
    if (!res.ok) return null;
    return cleanPage(await res.json());
  } catch {
    return null;
  }
}

const mediaLabel = (t) => (t === 'tv' ? 'ドラマ・番組' : '映画');

function poster(item, cls) {
  const src = posterUrl(item.posterPath);
  return src
    ? `<img class="${cls}" src="${esc(src)}" alt="" width="342" height="513" loading="lazy" decoding="async">`
    : `<span class="${cls} tl-noposter" aria-hidden="true"><span>NO<br>IMAGE</span></span>`;
}

export function cardHtml(item) {
  const meta = [mediaLabel(item.mediaType), item.year ? `${item.year}年` : ''].filter(Boolean).join(' · ');
  return `<li class="tl-item"><a class="tl-card" href="/timeline/${item.at}">${poster(item, 'tl-poster')}<span class="tl-body"><time class="tl-time" datetime="${esc(new Date(item.at).toISOString())}">${esc(formatJst(item.at))}</time><span class="tl-title">${esc(item.title)}</span><span class="tl-meta">${esc(meta)}</span>${item.overview ? `<span class="tl-overview">${esc(item.overview)}</span>` : ''}</span><span class="tl-arrow" aria-hidden="true">›</span></a></li>`;
}

// TOP（src/ui/icons.ts）と同じ線画アイコン。装飾なのでaria-hidden、名前はリンクのaria-label。
const SVG_OPEN = '<svg class="icon icon-%" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">';
const svgIcon = (name, inner) => `${SVG_OPEN.replace('%', name)}${inner}</svg>`;
export const ICON_TIMELINE = svgIcon('timeline', '<path d="M3.5 12a8.5 8.5 0 1 0 2.5-6L3.5 8" stroke-width="2.4"></path><path d="M3.5 3.5V8H8" stroke-width="2.4"></path><path d="M12 7.5V12l3 2" stroke-width="2.4"></path>');
export const ICON_BELL = svgIcon('bell', '<path d="M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 1.75H5z"></path><path d="M10.2 20.6a1.9 1.9 0 0 0 3.6 0"></path><path d="M12 3.6v1.9"></path>');
export const ICON_MENU = svgIcon('menu', '<path d="M4 6h16M4 12h16M4 18h16"></path>');

/** TOPと同じヘッダー（ロゴ幅140・高さ56・時計/ベル/メニューの44pxリンク）。 */
export const HEADER = `<header class="top"><div class="brand"><p class="logo"><a class="logo-button" href="/" title="探すのトップへ"><img src="/brand/atomiru.svg" alt="アトミル" width="140" height="34" decoding="async"></a></p></div><div class="header-actions"><a class="header-button" href="/timeline" aria-label="みんなのタイムライン" title="みんなのタイムライン">${ICON_TIMELINE}</a><a class="header-button" href="/#notices" aria-label="お知らせ" title="お知らせ">${ICON_BELL}</a><a class="header-button" href="/#menu" aria-label="メニュー" title="メニュー">${ICON_MENU}</a></div></header>`;

function layout({ title, description, canonical, robots, body, script, saveScript }) {
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
${robots ? `<meta name="robots" content="${esc(robots)}">\n` : ''}${canonical ? `<link rel="canonical" href="${esc(canonical)}">\n` : ''}<meta name="theme-color" content="#fff7e8">
<meta name="application-name" content="アトミル">
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/favicon-96.png" type="image/png" sizes="96x96">
<link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180">
<link rel="preload" href="/fonts/noto-sans-jp/500.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/timeline.css">
${script ? '<script src="/timeline.js" defer></script>\n' : ''}${saveScript ? '<script type="module" src="/timeline-save.js"></script>\n' : ''}</head>
<body>
${HEADER}
<main class="tl-main" id="main">
<p class="tl-top-back"><a href="/">← TOPに戻る</a></p>
${body}
</main>
<footer class="tl-footer"><p>作品情報・画像: <a href="https://www.themoviedb.org/" rel="noopener">TMDB</a>。This product uses the TMDB API but is not endorsed or certified by TMDB.</p></footer>
</body>
</html>`;
}

const INTRO = `<section class="tl-intro" aria-labelledby="tl-h1"><h1 id="tl-h1">みんなのタイムライン</h1><p>みんなが「あとで観る」に加えた作品を、新しい順に紹介します。</p></section>`;

function html(body, status, extra = {}) {
  return { body, status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra } };
}

function nextLink(nextBefore) {
  return nextBefore == null
    ? `<p class="tl-end" role="status">ここまでがタイムラインのすべてです。</p>`
    : `<nav class="tl-more" aria-label="さらに読み込む"><a class="tl-next" href="/timeline?before=${nextBefore}" data-next-before="${nextBefore}" rel="next">もっと見る</a><p class="tl-status" role="status" aria-live="polite"></p></nav>`;
}

async function listPage(env, origin, url) {
  const rawBefore = url.searchParams.get('before');
  const before = rawBefore == null ? null : parseMs(rawBefore);
  if (before === undefined) return errorPage(400, 'ページの指定が正しくありません', '<p><a href="/timeline">タイムラインの最初へ</a></p>');
  const page = await fetchPage(env, origin, before);
  const canonical = `${SITE}/timeline`;
  const robots = before == null ? null : 'noindex, follow';
  if (!page) {
    return html(layout({ title: 'みんなのタイムライン | アトミル', description: '誰かが「あとで観る」に加えた作品のタイムライン', canonical, robots: 'noindex', body: `${INTRO}<p class="tl-error" role="alert">タイムラインを読み込めませんでした。<a href="${before == null ? '/timeline' : `/timeline?before=${before}`}">再読み込み</a></p>` }), 503, { 'retry-after': '30' });
  }
  // 表示できる作品が0件でも nextBefore が前へ進むなら（作品情報が欠けた記録だけのページ）、手動の「もっと見る」で続ける。
  // 進まない nextBefore はループになるのでリンクを出さない。
  const next = page.nextBefore != null && (before == null || page.nextBefore < before) ? page.nextBefore : null;
  const list = page.items.length
    ? `<ol class="tl-list" id="tl-list" aria-label="タイムライン">${page.items.map(cardHtml).join('')}</ol>${nextLink(next)}`
    : next != null
      ? `<ol class="tl-list" id="tl-list" aria-label="タイムライン"></ol><p class="tl-empty" role="status">この範囲には表示できる作品がありませんでした。</p>${nextLink(next)}`
      : `<p class="tl-empty" role="status">${before == null ? 'まだ作品がありません。' : 'これより前の作品はありません。'}</p><p>${before == null ? '' : '<a href="/timeline">タイムラインの最初へ</a> ・ '}<a href="/">トップで作品を探す</a></p>`;
  return html(
    layout({
      title: 'みんなのタイムライン | アトミル',
      description: 'アトミルで誰かが「あとで観る」に加えた映画・ドラマ・アニメを新しい順に匿名で紹介するみんなのタイムライン。',
      canonical,
      robots,
      body: INTRO + list,
      script: next != null,
    }),
    200,
  );
}

async function detailPage(env, origin, at) {
  const page = await fetchPage(env, origin, at + 1);
  if (!page) return errorPage(503, 'タイムラインを読み込めませんでした', `<p><a href="/timeline/${at}">再読み込み</a> ・ <a href="/timeline">タイムラインへ戻る</a></p>`);
  const item = page.items.find((i) => i.at === at);
  if (!item) return errorPage(404, 'この記録は見つかりません', '<p>表示できないか、存在しない記録です。</p><p><a href="/timeline">タイムラインへ戻る</a></p>');
  const tmdb = `https://www.themoviedb.org/${item.mediaType}/${item.id}`;
  const meta = [mediaLabel(item.mediaType), item.year ? `${item.year}年` : ''].filter(Boolean).join(' · ');
  const save = saveButtonHtml(item);
  const body = `<p class="tl-back"><a href="/timeline">‹ タイムラインへ戻る</a></p><article class="tl-detail">${poster(item, 'tl-detail-poster')}<div class="tl-detail-body"><time class="tl-time" datetime="${esc(new Date(item.at).toISOString())}">${esc(formatJst(item.at))} に「あとで観る」へ</time><h1 class="tl-detail-title">${esc(item.title)}</h1><p class="tl-meta">${esc(meta)}</p>${item.overview ? `<p class="tl-detail-overview">${esc(item.overview)}</p>` : '<p class="tl-detail-overview tl-muted">あらすじは登録されていません。</p>'}<p class="tl-actions"><a class="tl-btn" href="${esc(tmdb)}" rel="noopener" target="_blank">作品を確認</a><a class="tl-btn tl-btn-sub" href="${esc(`${tmdb}/watch?locale=JP`)}" rel="noopener" target="_blank">配信先を確認</a></p>${save}</div></article>`;
  return html(layout({ title: `${item.title} | みんなのタイムライン | アトミル`, description: `${item.title}（${meta}）`, robots: 'noindex, follow', body, saveScript: save !== '' }), 200);
}

function errorPage(status, heading, extra) {
  return html(layout({ title: `${heading} | アトミル`, description: heading, robots: 'noindex', body: `<section class="tl-intro"><h1>${esc(heading)}</h1>${extra}</section>` }), status);
}

export async function handleTimeline({ request, env }) {
  const method = request.method;
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' } });
  }
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  let r;
  if (path === '/timeline') r = await listPage(env, url.origin, url);
  else {
    const m = /^\/timeline\/([^/]+)$/.exec(path);
    const at = m ? parseMs(m[1]) : undefined;
    r = at === undefined || at >= Number.MAX_SAFE_INTEGER
      ? errorPage(404, 'ページが見つかりません', '<p><a href="/timeline">タイムラインへ戻る</a></p>')
      : await detailPage(env, url.origin, at);
  }
  return new Response(method === 'HEAD' ? null : r.body, { status: r.status, headers: r.headers });
}
