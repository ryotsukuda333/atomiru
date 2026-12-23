// 「Xでシェア」とOGPの公開URL。DOMにもimport.meta.envにも依存しない純粋関数だけを置く
// （vite.config.tsのビルド時処理とアプリの両方から使う）。
// 公開URLはビルド時のVITE_PUBLIC_SITE_URLだけを唯一の設定とし、現在のURL（location）は決して使わない。
// 共有で渡すのは定型文＋作品名＋ハッシュタグ＋（設定時のみ）作品別共有ページの公開URLだけ。
// 共有ページURLは検証済み作品キー（movie/tv＋TMDBの公開番号）だけから作り、記録・履歴・任意クエリは渡さない。
// Worker（共有ページ）からも読むため、DOM・ブラウザー専用APIに依存しないこと。

export const SHARE_INTENT_BASE = 'https://twitter.com/intent/tweet';
export const SHARE_HASHTAG = '#アトミル';
/** 作品名の最大長（書記素単位）。超えたら末尾を「…」にする。 */
export const SHARE_TITLE_MAX = 60;

export const SITE_TITLE = 'アトミル｜次に観る一本を、スワイプで。';
export const SITE_DESCRIPTION =
  '日本のNetflix・Prime Video・U-NEXT・Hulu・ABEMAのいずれかで観られるかもしれない作品をカードで表示。右へスワイプで「あとで観る」、左でスキップ。記録は端末内に保存し、「あとで観る」に保存した作品は匿名でみんなのタイムラインに最大7日間公開される非公式サービスです。';
export const SHARE_IMAGE_PATH = '/brand/atomiru-share.png';
export const SHARE_IMAGE_WIDTH = 1774;
export const SHARE_IMAGE_HEIGHT = 887;
export const SHARE_IMAGE_ALT = 'アトミルのロゴ（黒猫としおり）と映画カード';

export class PublicSiteUrlError extends Error {
  constructor(reason: string) {
    super(`VITE_PUBLIC_SITE_URL が不正です: ${reason}（https://example.com のような https の公開originだけを指定してください）`);
    this.name = 'PublicSiteUrlError';
  }
}

// 公開サイトとして使えない名前（ループバック・内部向け・予約済み）。
const RESERVED_SUFFIXES = ['localhost', 'local', 'internal', 'intranet', 'lan', 'home', 'corp', 'private', 'test', 'example', 'invalid', 'onion', 'home.arpa'];

function isIpLiteral(host: string): boolean {
  if (host.startsWith('[')) return true; // IPv6
  // WHATWG URLは10進以外のIPv4表記も正規化するので、ここでは正規化後の4つ組だけ見ればよい。
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

/**
 * VITE_PUBLIC_SITE_URL を検証して正規化した公開origin（末尾スラッシュ付き）を返す。
 * 未設定・空はnull（公開URLを使わない）。不正な値はPublicSiteUrlErrorを投げる。
 * IPアドレス（ループバック・プライベート含む）・localhost等・認証情報・パス・クエリ・フラグメント・
 * 既定以外のポート・http は拒否する。
 */
export function parsePublicSiteUrl(raw: string | undefined | null): string | null {
  if (raw === undefined || raw === null) return null;
  const value = raw.trim();
  if (value === '') return null;
  if (/[\s\u0000-\u001f\u007f\\]/.test(value)) throw new PublicSiteUrlError('空白・制御文字・バックスラッシュを含めることはできません');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PublicSiteUrlError('URLとして解釈できません');
  }
  if (url.protocol !== 'https:') throw new PublicSiteUrlError('https 以外は使えません');
  if (url.username !== '' || url.password !== '' || /@/.test(value)) throw new PublicSiteUrlError('認証情報（user:pass@）は含められません');
  if (url.port !== '') throw new PublicSiteUrlError('既定（443）以外のポートは使えません');
  if (url.search !== '' || value.includes('?')) throw new PublicSiteUrlError('クエリ（?）は含められません');
  if (url.hash !== '' || value.includes('#')) throw new PublicSiteUrlError('フラグメント（#）は含められません');
  if (url.pathname !== '/') throw new PublicSiteUrlError('パスは含められません（originのみ）');
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (isIpLiteral(host)) throw new PublicSiteUrlError('IPアドレス（ループバック・プライベート等）は使えません');
  if (!host.includes('.')) throw new PublicSiteUrlError('ドメイン名ではないホスト（localhost等）は使えません');
  if (RESERVED_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`))) {
    throw new PublicSiteUrlError('ループバック・内部向け・予約済みのホスト名は使えません');
  }
  return `${url.protocol}//${host}/`;
}

/** 書記素単位で分割（結合文字・絵文字を途中で切らない）。 */
function graphemes(s: string): string[] {
  const Seg = (Intl as { Segmenter?: typeof Intl.Segmenter }).Segmenter;
  if (Seg) return Array.from(new Seg('ja', { granularity: 'grapheme' }).segment(s), (x) => x.segment);
  return Array.from(s);
}

/**
 * 共有用の作品名。制御文字・双方向制御文字を除き、空白を1つにまとめ、長ければ「…」で短縮する。
 * 結果が空ならnull。
 */
export function shareTitle(title: string | null | undefined, max = SHARE_TITLE_MAX): string | null {
  if (typeof title !== 'string') return null;
  const cleaned = title
    // 制御文字・行区切りは空白に、ゼロ幅・双方向制御は削除（絵文字の結合に使うZWJ/ZWNJは残す）。
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
    .replace(/[\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned === '') return null;
  const g = graphemes(cleaned);
  if (g.length <= max) return cleaned;
  return `${g.slice(0, Math.max(1, max - 1)).join('').trimEnd()}…`;
}

/** 作品名由来ハッシュタグの最大長（書記素単位・#を除く）。超える長大な名前はタグにしない（途中で切ると別の語になるため）。 */
export const TITLE_HASHTAG_MAX = 30;

/**
 * 作品名から作るハッシュタグ（#付き）。NFKCで全角英数字等を正規化し、空白・記号・絵文字を除いて
 * 文字・結合記号・数字・_ だけを残す。空・数字や_だけ・長大・#アトミルと重複する場合はnull。
 */
export function titleHashtag(title: string | null | undefined, max = TITLE_HASHTAG_MAX): string | null {
  const cleaned = shareTitle(title, Number.POSITIVE_INFINITY);
  if (!cleaned) return null;
  const body = cleaned.normalize('NFKC').replace(/[^\p{L}\p{M}\p{N}_]/gu, '');
  if (body === '' || /^[\p{N}_]+$/u.test(body)) return null;
  if (graphemes(body).length > max) return null;
  const tag = `#${body}`;
  if (tag.toLowerCase() === SHARE_HASHTAG.toLowerCase()) return null;
  return tag;
}

/** 共有本文。#アトミルに続けて、作れる時だけ作品名由来のハッシュタグを添える（重複は付けない）。 */
export function shareText(title: string, hashtag: string | null = null): string {
  const tags = hashtag && hashtag.toLowerCase() !== SHARE_HASHTAG.toLowerCase() ? `${SHARE_HASHTAG} ${hashtag}` : SHARE_HASHTAG;
  return `アトミルで『${title}』を選びました。 ${tags}`;
}

/** TMDBの帰属表示（クレジット画面・共有ページ共通）。 */
export const TMDB_NOTICE = 'This product uses the TMDB API but is not endorsed or certified by TMDB.';

/** 作品別共有ページのパス接頭辞（wrangler.jsoncのrun_worker_firstと一致させる）。 */
export const SHARE_PAGE_PREFIX = '/share/';
/** `/share/movie/123` または `/share/tv/123`（正の整数・先頭ゼロなし・末尾スラッシュなし）。 */
const SHARE_PAGE_PATTERN = /^\/share\/(movie|tv)\/([1-9][0-9]{0,15})$/;
const WORK_KEY_PATTERN = /^(movie|tv):([1-9][0-9]{0,15})$/;

export interface SharePageTarget {
  readonly mediaType: 'movie' | 'tv';
  readonly id: number;
}

function toTarget(m: RegExpExecArray | null): SharePageTarget | null {
  if (!m) return null;
  const id = Number(m[2]);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return { mediaType: m[1] === 'movie' ? 'movie' : 'tv', id };
}

/** 共有ページのパスを解析する。固定形式の正の安全整数以外はnull。 */
export function parseSharePagePath(pathname: string): SharePageTarget | null {
  return toTarget(SHARE_PAGE_PATTERN.exec(pathname));
}

/**
 * 作品別共有ページの公開URL。検証済み公開originと検証済み作品キー（`movie:123`/`tv:123`）が
 * 揃った時だけ返す。未設定・不正値はnull。クエリ・フラグメントは付けない。
 */
export function shareWorkUrl(publicUrl: string | null | undefined, key: string | null | undefined): string | null {
  let origin: string | null;
  try {
    origin = parsePublicSiteUrl(publicUrl);
  } catch {
    return null;
  }
  if (!origin || typeof key !== 'string') return null;
  const t = toTarget(WORK_KEY_PATTERN.exec(key));
  if (!t) return null;
  return new URL(`${SHARE_PAGE_PREFIX}${t.mediaType}/${t.id}`, origin).href;
}

export interface ShareTarget {
  /** 作品名（未取得はnull）。 */
  readonly title: string | null;
  /** 実作品（架空デモでなく、TMDBの作品キー）か。 */
  readonly isReal: boolean;
  /** parsePublicSiteUrlで検証済みの公開URL。未設定はnull。 */
  readonly publicUrl: string | null;
  /** 作品キー（`movie:123`/`tv:123`）。共有ページURLの組み立てにだけ使う。 */
  readonly key?: string | null | undefined;
}

/**
 * XのWeb Intent URL。実作品で作品名がある時だけ返し、それ以外（架空デモ・未取得・空）はnull。
 * パラメータはURLSearchParamsでエンコードし、text と（公開URL設定時かつ作品キーが正しい時のみ）
 * 作品別共有ページの url だけを渡す。
 */
export function shareIntentUrl(t: ShareTarget): string | null {
  if (!t.isReal) return null;
  const name = shareTitle(t.title);
  if (!name) return null;
  const params = new URLSearchParams({ text: shareText(name, titleHashtag(t.title)) });
  // 公開URL・作品キーとも再検証（不正なら url は付けない＝本文のみ）。
  const url = shareWorkUrl(t.publicUrl, t.key);
  if (url) params.set('url', url);
  return `${SHARE_INTENT_BASE}?${params.toString()}`;
}

/** LINEの共有画面（利用者が押した時だけ新しいタブで開く）。 */
export const LINE_SHARE_BASE = 'https://social-plugins.line.me/lineit/share';

/**
 * LINEで送る画面のURL。実作品で、公開URLと作品キーから作品別共有ページURLが作れる時だけ返す。
 * 渡すのは作品別共有ページの公開URL（TMDBの公開番号のみ）だけ。
 */
export function lineShareUrl(t: ShareTarget): string | null {
  if (!t.isReal) return null;
  const url = shareWorkUrl(t.publicUrl, t.key);
  if (!url) return null;
  return `${LINE_SHARE_BASE}?url=${encodeURIComponent(url)}`;
}

/** アプリ実行時の公開URL。ビルド時に検証済みだが、不正値でも例外にせずnull（送らない）にする。 */
export function runtimePublicUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    return parsePublicSiteUrl(raw);
  } catch {
    return null;
  }
}

/** HTMLの本文・属性値（引用符付き）用エスケープ。 */
export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
const escapeAttr = escapeHtml;

/**
 * ビルド時HTMLのhead調整。公開URLが設定されていれば共有画像を絶対URLにし、canonical と og:url を加える。
 * 未設定なら何も変えない（画像は相対パスのまま・canonical等は出さない）。
 */
export function applyPublicUrlToHtml(html: string, publicUrl: string | null): string {
  if (!publicUrl) return html;
  const origin = parsePublicSiteUrl(publicUrl);
  if (!origin) return html;
  const image = escapeAttr(new URL(SHARE_IMAGE_PATH, origin).href);
  const page = escapeAttr(origin);
  const marker = '<!-- share:public-url -->';
  if (!html.includes(marker)) throw new Error('index.html に <!-- share:public-url --> がありません');
  return html
    .split(`content="${SHARE_IMAGE_PATH}"`)
    .join(`content="${image}"`)
    .replace(marker, `<link rel="canonical" href="${page}" />\n    <meta property="og:url" content="${page}" />`);
}
