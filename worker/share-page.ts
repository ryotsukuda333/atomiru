// GET/HEAD /share/movie/123 ・ /share/tv/123 の作品別共有ページ（Xのリンクカード用）。
// - クローラーにも一般ブラウザにも同じ静的HTMLを返す（UA判定・リダイレクト・JSなし）。
// - 作品情報は共通KVの有効版だけをreadCatalog経由で読み、parseCatalogJsonで検証する。DO・更新・上流fetchは使わない。
// - 画像は検証済みimageConfigからbuildPosterUrlで組んだ https://image.tmdb.org のポスターを直接参照（保存・中継なし）。
//   作品欠損・期限切れ・KV障害・画像なしはアトミル共通の共有画像へフォールバックする。
// - パスは固定形式の正の安全整数だけ。query・ヘッダー由来の文字列はHTMLへ一切出さない（originは検証してからエスケープ）。
import { buildPosterUrl, parseCatalogJson, parseIsoDateTime, ALLOWED_IMAGE_BASE_URL, type Work } from '../src/domain/index';
import {
  SHARE_IMAGE_ALT,
  SHARE_IMAGE_HEIGHT,
  SHARE_IMAGE_PATH,
  SHARE_IMAGE_WIDTH,
  SITE_DESCRIPTION,
  SITE_TITLE,
  TMDB_NOTICE,
  escapeHtml,
  parseSharePagePath,
  shareTitle,
  type SharePageTarget,
} from '../src/ui/share';
import { readCatalog } from './read-catalog';
import type { KvReadPort } from './types';

export const LOGO_PATH = '/brand/atomiru.svg';
const TMDB_IMAGE_ORIGIN = 'https://image.tmdb.org';
const TMDB_SITE = 'https://www.themoviedb.org/';

export interface SharePageDeps {
  readonly kv: KvReadPort;
  readonly now: () => number;
}

/** 共有ページに出す作品情報（検証済みの値だけ）。 */
export interface ShareWork {
  readonly title: string;
  readonly mediaType: 'movie' | 'tv';
  readonly year: number | null;
  /** 検証済みの https://image.tmdb.org/t/p/... 。無ければnull。 */
  readonly posterUrl: string | null;
}

const CSS = [
  ':root{color-scheme:light;font-family:system-ui,-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif;color:#201a18;background:#f7f1ea}',
  'body{margin:0;min-height:100vh;display:flex;justify-content:center}',
  'main{width:100%;max-width:28rem;padding:1.25rem 1rem 2rem;box-sizing:border-box;text-align:center}',
  'header a{display:inline-flex;align-items:center;gap:.5rem;color:inherit;text-decoration:none}',
  'header img{height:2.5rem;width:auto}',
  '.poster{display:block;width:min(70vw,16rem);aspect-ratio:2/3;object-fit:cover;margin:1.25rem auto 1rem;border-radius:.75rem;box-shadow:0 .5rem 1.5rem rgba(32,26,24,.25);background:#e8ddd2}',
  '.brand-image{display:block;width:100%;height:auto;margin:1.25rem auto 1rem;border-radius:.75rem}',
  'h1{font-size:1.4rem;line-height:1.4;margin:.5rem 0;overflow-wrap:anywhere}',
  '.meta,.note{color:#5b504b;font-size:.95rem;line-height:1.6;margin:.25rem 0}',
  '.cta{display:inline-block;margin:1.5rem 0 1rem;padding:.9rem 1.75rem;border-radius:999px;background:#c72b18;color:#fff;font-weight:700;text-decoration:none;font-size:1.05rem}',
  '.cta:focus-visible,a:focus-visible{outline:3px solid #201a18;outline-offset:3px}',
  'footer{margin-top:1.5rem;font-size:.8rem;color:#5b504b;line-height:1.6}',
  'footer a{color:inherit}',
].join('');

let styleHash: Promise<string> | null = null;
/** インラインstyleだけを許すCSPハッシュ（'unsafe-inline'は使わない）。 */
function cssHash(): Promise<string> {
  styleHash ??= crypto.subtle.digest('SHA-256', new TextEncoder().encode(CSS)).then((buf) => {
    let bin = '';
    for (const b of new Uint8Array(buf)) bin += String.fromCharCode(b);
    return `'sha256-${btoa(bin)}'`;
  });
  return styleHash;
}

async function csp(): Promise<string> {
  return [
    "default-src 'none'",
    `img-src 'self' ${TMDB_IMAGE_ORIGIN}`,
    `style-src ${await cssHash()}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/**
 * リクエストのoriginを検証する。httpsの通常ホスト名（ポートは任意）と、ローカル確認用のhttp://localhost系だけを許す。
 * 認証情報・IPv6・不正文字はnull。
 */
export function safeOrigin(requestUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    return null;
  }
  if (url.username !== '' || url.password !== '') return null;
  const origin = url.origin;
  if (/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)*(?::[0-9]{1,5})?$/.test(origin)) return origin;
  if (/^http:\/\/(?:localhost|127\.0\.0\.1)(?::[0-9]{1,5})?$/.test(origin)) return origin;
  return null;
}

/** 検証済みカタログ内のポスターURL。https://image.tmdb.org/t/p/ 以外・画像設定期限切れはnull。 */
function posterOf(imageConfig: Parameters<typeof buildPosterUrl>[0], work: Work, nowMs: number): string | null {
  if (imageConfig === null) return null;
  const exp = parseIsoDateTime(imageConfig.expiresAt);
  if (exp === null || nowMs >= exp) return null;
  const src = buildPosterUrl(imageConfig, work.posterPath);
  if (src === null || !src.startsWith(ALLOWED_IMAGE_BASE_URL)) return null;
  try {
    const u = new URL(src);
    if (u.origin !== TMDB_IMAGE_ORIGIN || u.search !== '' || u.hash !== '' || u.href !== src) return null;
  } catch {
    return null;
  }
  return src;
}

/**
 * 共通KVの有効版から作品を探す。KV欠落・期限切れ・障害・検証失敗・作品なしはnull。
 * readCatalogへは固定URLのGETだけを渡す（元リクエストのヘッダー・queryは渡さない）。
 */
export async function lookupShareWork(target: SharePageTarget, deps: SharePageDeps): Promise<ShareWork | null> {
  let text: string;
  try {
    const res = await readCatalog(new Request('https://catalog.internal/api/catalog', { method: 'GET' }), { kv: deps.kv, now: deps.now });
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    text = await res.text();
  } catch {
    return null;
  }
  const v = parseCatalogJson(text);
  if (!v.ok) return null;
  const nowMs = deps.now();
  const exp = parseIsoDateTime(v.catalog.expiresAt);
  if (!Number.isFinite(nowMs) || exp === null || nowMs >= exp) return null;
  const key = `${target.mediaType}:${target.id}`;
  const work = v.catalog.items.find((w) => w.key === key && w.mediaType === target.mediaType && w.id === target.id);
  if (!work) return null;
  const title = shareTitle(work.title, 100);
  if (!title) return null;
  return { title, mediaType: work.mediaType, year: work.year, posterUrl: posterOf(v.catalog.imageConfig, work, nowMs) };
}

function kindLabel(w: ShareWork): string {
  const kind = w.mediaType === 'movie' ? '映画' : 'シリーズ';
  return w.year !== null && Number.isSafeInteger(w.year) ? `${kind}・${w.year}年` : kind;
}

/** 共有ページHTML。全ての可変値はescapeHtml済みで出す。 */
export function renderSharePage(origin: string, target: SharePageTarget, work: ShareWork | null): string {
  const e = escapeHtml;
  const pageUrl = `${origin}/share/${target.mediaType}/${target.id}`;
  const fallbackImage = `${origin}${SHARE_IMAGE_PATH}`;
  const title = work ? `『${work.title}』｜アトミル` : SITE_TITLE;
  const description = work
    ? `『${work.title}』（${kindLabel(work)}）をアトミルで見つけました。日本のNetflix・Prime Video・U-NEXT・Hulu・ABEMAのいずれかで観られるかもしれない作品をスワイプで探せる非公式サービスです。`
    : SITE_DESCRIPTION;
  const poster = work?.posterUrl ?? null;
  const image = poster ?? fallbackImage;
  const imageAlt = poster && work ? `『${work.title}』のポスター` : SHARE_IMAGE_ALT;
  // 縦長ポスターはsummary、横長の共通画像はsummary_large_image。
  const card = poster ? 'summary' : 'summary_large_image';
  const ogType = work ? (work.mediaType === 'movie' ? 'video.movie' : 'video.tv_show') : 'website';

  const head = [
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    '<meta name="referrer" content="no-referrer" />',
    `<title>${e(title)}</title>`,
    `<meta name="description" content="${e(description)}" />`,
    `<link rel="canonical" href="${e(pageUrl)}" />`,
    '<meta property="og:site_name" content="アトミル" />',
    '<meta property="og:locale" content="ja_JP" />',
    `<meta property="og:type" content="${e(ogType)}" />`,
    `<meta property="og:title" content="${e(title)}" />`,
    `<meta property="og:description" content="${e(description)}" />`,
    `<meta property="og:url" content="${e(pageUrl)}" />`,
    `<meta property="og:image" content="${e(image)}" />`,
    `<meta property="og:image:alt" content="${e(imageAlt)}" />`,
    ...(poster ? [] : [`<meta property="og:image:width" content="${SHARE_IMAGE_WIDTH}" />`, `<meta property="og:image:height" content="${SHARE_IMAGE_HEIGHT}" />`]),
    `<meta name="twitter:card" content="${card}" />`,
    `<meta name="twitter:title" content="${e(title)}" />`,
    `<meta name="twitter:description" content="${e(description)}" />`,
    `<meta name="twitter:image" content="${e(image)}" />`,
    `<meta name="twitter:image:alt" content="${e(imageAlt)}" />`,
    `<meta name="application-name" content="アトミル" />`,
    `<link rel="icon" href="/favicon.ico" sizes="any" />`,
    `<link rel="icon" href="/favicon.svg" type="image/svg+xml" />`,
    `<link rel="icon" href="/favicon-96.png" type="image/png" sizes="96x96" />`,
    `<link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180" />`,
    `<style>${CSS}</style>`,
  ];

  const body = work
    ? [
        poster
          ? `<img class="poster" src="${e(poster)}" alt="${e(imageAlt)}" width="342" height="513" referrerpolicy="no-referrer" decoding="async" />`
          : `<img class="brand-image" src="${e(SHARE_IMAGE_PATH)}" alt="${e(SHARE_IMAGE_ALT)}" width="${SHARE_IMAGE_WIDTH}" height="${SHARE_IMAGE_HEIGHT}" decoding="async" />`,
        `<h1>${e(work.title)}</h1>`,
        `<p class="meta">${e(kindLabel(work))}</p>`,
        '<p class="note">アトミルで選ばれた作品です。次に観る一本を、スワイプで。</p>',
      ]
    : [
        `<img class="brand-image" src="${e(SHARE_IMAGE_PATH)}" alt="${e(SHARE_IMAGE_ALT)}" width="${SHARE_IMAGE_WIDTH}" height="${SHARE_IMAGE_HEIGHT}" decoding="async" />`,
        '<h1>アトミル</h1>',
        '<p class="note">この作品の情報は現在表示できません。アトミルで次に観る一本を探してみてください。</p>',
      ];

  return [
    '<!doctype html>',
    '<html lang="ja">',
    '<head>',
    ...head,
    '</head>',
    '<body>',
    '<main>',
    `<header><a href="/" aria-label="アトミル トップへ"><img src="${e(LOGO_PATH)}" alt="アトミル" width="163" height="40" /></a></header>`,
    ...body,
    '<p><a class="cta" href="/">アトミルで探す</a></p>',
    '<footer>',
    `<p>作品情報・画像の提供: <a href="${e(TMDB_SITE)}" rel="noopener noreferrer">TMDB</a></p>`,
    `<p lang="en">${e(TMDB_NOTICE)}</p>`,
    '<p>アトミルは非公式サービスです。Netflix・Prime Video・U-NEXT・Hulu・ABEMAの各配信サービスやTMDBとは関係がなく、各社の承認を受けたものではありません。配信を保証するものではありません。</p>',
    '</footer>',
    '</main>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

function plain(status: number, text: string, extra: Record<string, string> = {}, head = false): Response {
  return new Response(head ? null : text, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extra,
    },
  });
}

/** /share/* の入口。GET/HEADだけ。固定形式以外は404。 */
export async function handleSharePage(request: Request, deps: SharePageDeps): Promise<Response> {
  const isHead = request.method === 'HEAD';
  if (request.method !== 'GET' && !isHead) return plain(405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
  const { pathname } = new URL(request.url);
  const target = parseSharePagePath(pathname);
  if (!target) return plain(404, 'Not Found', {}, isHead);
  const origin = safeOrigin(request.url);
  if (!origin) return plain(400, 'Bad Request', {}, isHead);
  const work = await lookupShareWork(target, deps);
  const html = renderSharePage(origin, target, work);
  return new Response(isHead ? null : html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': await csp(),
    },
  });
}
