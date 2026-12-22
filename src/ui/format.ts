// 表示用の文言・日時整形・ポスター解決。
import { buildPosterUrl, isDramaMeta, mediaTypeOfKey, normalizeMovieInfo, parseIsoDateTime, type Catalog, type Filter, type ImageConfig, type MediaType, type WorkKey } from '../domain/index';
import { isDemoWorkId } from '../demo/catalog';
import ticket from '../assets/poster-ticket.svg';
import reel from '../assets/poster-reel.svg';
import screen from '../assets/poster-screen.svg';
import moon from '../assets/poster-moon.svg';

/** 内部filter 'tv' の表示名は「ドラマ」（中身はドラマ該当作品だけ。TV全般ではない）。 */
export const FILTER_LABELS: Record<Filter, string> = {
  all: 'すべて',
  movie: '映画',
  tv: 'ドラマ',
  anime: 'アニメ',
};

/** 絞り込みの表示順（すべてを先頭）。 */
export const FILTER_ORDER: readonly Filter[] = ['all', 'movie', 'tv', 'anime'];

type GenreIds = readonly number[] | null | undefined;

/** 媒体の表示名。tvはドラマ該当ならドラマ、それ以外はシリーズ（TV全般をドラマと呼ばない）。 */
function baseMediaLabel(mediaType: MediaType, isJapaneseAnime: boolean | null | undefined, genreIds: GenreIds): string {
  if (mediaType === 'movie') return '映画';
  return isDramaMeta(mediaType, isJapaneseAnime, genreIds) ? 'ドラマ' : 'シリーズ';
}

export function mediaLabel(mediaType: MediaType, isJapaneseAnime: boolean | null | undefined, genreIds?: GenreIds): string {
  const base = baseMediaLabel(mediaType, isJapaneseAnime, genreIds);
  return isJapaneseAnime === true ? `${base}・アニメ` : base;
}

export interface CardTag {
  readonly kind: 'media' | 'year';
  readonly label: string;
}

/** カードのタグ（映画/ドラマ/シリーズ、アニメ＝日本アニメのみ、公開年）。 */
export function cardTags(
  mediaType: MediaType,
  isJapaneseAnime: boolean | null | undefined,
  year: number | null,
  genreIds?: GenreIds,
): CardTag[] {
  const tags: CardTag[] = [{ kind: 'media', label: baseMediaLabel(mediaType, isJapaneseAnime, genreIds) }];
  // 見た目は媒体タグと同じ（kind: 'media'）。判定・絞り込みは従来どおり日本アニメ限定。
  if (isJapaneseAnime === true) tags.push({ kind: 'media', label: 'アニメ' });
  if (year !== null) tags.push({ kind: 'year', label: String(year) });
  return tags;
}

/** あらすじも補足説明も無いときの文言。 */
export const OVERVIEW_UNAVAILABLE = '日本語のあらすじはまだ用意されていません';

/** カードの格付け枠。gold=8.5以上、silver=7.5以上（どちらも30件以上）。 */
export type RatingTier = 'gold' | 'silver' | null;
/** 星の色。★（30票以上で7.5未満）と★★は銀、★★★だけ金。1～29票は星なし（評価保留）。 */
export type StarMedal = 'silver' | 'gold';
export type StarCount = 1 | 2 | 3;
/** 1～29票は星を出さない（評価保留）。表示用の星の数は0〜3。 */
export type ShownStarCount = 0 | StarCount;

/** 1～29票のときの明示（詳細のみ。カードには出さない）。 */
export const RATING_PENDING_TEXT = '評価保留（投票数30票未満）';

export const TIER_MIN_VOTES = 30;
export const SILVER_MIN_SCORE = 7.5;
export const GOLD_MIN_SCORE = 8.5;

export interface RatingView {
  /** 詳細用の表示（例: 「TMDB 7.8/10」）。 */
  readonly score: string;
  /** 件数の短い表示（例: 「1,234件」「1.2万件」）。 */
  readonly count: string;
  /** title/aria用の完全な説明。 */
  readonly label: string;
  /** 星の数（0〜3。0は1～29票の評価保留で星を描かない。空星は描かない）。 */
  readonly stars: ShownStarCount;
  /** 星の色。評価保留（stars=0）はnull。 */
  readonly medal: StarMedal | null;
  /** 星だけの読み上げ用（例: 「星2つ（銀）」）。カードは数値を出さない。評価保留はnull（カードに何も出さない）。 */
  readonly starLabel: string | null;
  readonly tier: RatingTier;
  /** 1～29票で星を出さない（評価保留）。 */
  readonly pending: boolean;
}

const MEDAL_NAMES: Record<StarMedal, string> = { silver: '銀', gold: '金' };

/** 格付けから星の段階へ（30票以上のときだけ使う）。30票以上なら最低★1（銀）。 */
export function starMedal(tier: RatingTier): { readonly stars: StarCount; readonly medal: StarMedal } {
  if (tier === 'gold') return { stars: 3, medal: 'gold' };
  if (tier === 'silver') return { stars: 2, medal: 'silver' };
  return { stars: 1, medal: 'silver' };
}

/** 格付け。件数が少ない評価は枠を付けない。 */
export function ratingTier(average: number, count: number): RatingTier {
  if (!Number.isFinite(average) || !Number.isSafeInteger(count) || count < TIER_MIN_VOTES) return null;
  if (average >= GOLD_MIN_SCORE) return 'gold';
  if (average >= SILVER_MIN_SCORE) return 'silver';
  return null;
}

/** 評価が対で揃っているときだけ表示用の文字列を返す。 */
export function ratingView(work: { readonly voteAverage?: number; readonly voteCount?: number }): RatingView | null {
  const { voteAverage: avg, voteCount: n } = work;
  if (avg === undefined || n === undefined || !Number.isFinite(avg) || !Number.isSafeInteger(n) || n < 1) return null;
  const score = avg.toFixed(1);
  const full = n.toLocaleString('ja-JP');
  const count = n >= 10_000 ? `${(Math.floor(n / 1000) / 10).toLocaleString('ja-JP')}万件` : `${full}件`;
  const tier = ratingTier(avg, n);
  if (n < TIER_MIN_VOTES) {
    // 1～29票: 星はDOM・読み上げとも出さない。詳細の点数・件数は残し、評価保留を明示する。
    return {
      score: `TMDB ${score}/10`,
      count,
      label: `TMDB評価 10点中${score}（${full}件の評価）。${RATING_PENDING_TEXT}`,
      stars: 0,
      medal: null,
      starLabel: null,
      tier,
      pending: true,
    };
  }
  const { stars, medal } = starMedal(tier);
  return {
    score: `TMDB ${score}/10`,
    count,
    label: `TMDB評価 10点中${score}（${full}件の評価）`,
    stars,
    medal,
    starLabel: `TMDB評価 星${stars}つ（${MEDAL_NAMES[medal]}）`,
    tier,
    pending: false,
  };
}

/** 互換用のmeta文字列（例: 「映画・アニメ · 2020」）。 */
export function cardMetaText(
  mediaType: MediaType,
  isJapaneseAnime: boolean | null | undefined,
  year: number | null,
  genreIds?: GenreIds,
): string {
  return [mediaLabel(mediaType, isJapaneseAnime, genreIds), year !== null ? String(year) : null].filter(Boolean).join(' · ');
}

const JST = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const JST_DATE = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** 上映時間を「1時間46分」「45分」「2時間」の形に。不正はnull。 */
export function formatRuntime(minutes: unknown): string | null {
  if (typeof minutes !== 'number' || !Number.isSafeInteger(minutes) || minutes <= 0) return null;
  const hr = Math.floor(minutes / 60);
  const min = minutes % 60;
  if (hr === 0) return `${min}分`;
  return min === 0 ? `${hr}時間` : `${hr}時間${min}分`;
}

/** 映画の補足（例: 「1時間46分 · 監督 新海誠」）。映画以外・何も無ければnull。 */
export function movieInfoText(mediaType: MediaType, info: unknown): string | null {
  if (mediaType !== 'movie') return null;
  const m = normalizeMovieInfo(info);
  if (m === null) return null;
  const parts: string[] = [];
  const rt = formatRuntime(m.runtimeMinutes);
  if (rt !== null) parts.push(rt);
  if (m.directors && m.directors.length > 0) parts.push(`監督 ${m.directors.join('、')}`);
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function formatJst(iso: string): string {
  const ms = parseIsoDateTime(iso);
  return ms === null ? '日時不明' : `${JST.format(ms)} JST`;
}

export function formatJstDate(iso: string): string {
  const ms = parseIsoDateTime(iso);
  return ms === null ? '日付不明' : JST_DATE.format(ms);
}

const DEMO_POSTERS = [ticket, reel, screen, moon] as const;

export interface PosterSource {
  readonly kind: 'image' | 'none';
  readonly src?: string;
}

/**
 * ポスターの取得元。架空デモIDは同梱の抽象SVG（通信なし）。
 * 実IDは検証済み画像設定がある場合だけTMDB画像CDNのURLを作る。
 */
export function posterSource(
  id: number,
  posterPath: string | null,
  imageConfig: ImageConfig | null,
): PosterSource {
  if (posterPath === null) return { kind: 'none' };
  if (isDemoWorkId(id)) return { kind: 'image', src: DEMO_POSTERS[id % DEMO_POSTERS.length] as string };
  const src = buildPosterUrl(imageConfig, posterPath);
  return src === null ? { kind: 'none' } : { kind: 'image', src };
}

export function idOfKey(key: WorkKey): number {
  return Number(key.slice(key.indexOf(':') + 1));
}

/** TMDB作品ページ。架空IDは実作品を装わないようnull。 */
export function tmdbUrl(key: WorkKey): string | null {
  const id = idOfKey(key);
  if (isDemoWorkId(id)) return null;
  return `https://www.themoviedb.org/${mediaTypeOfKey(key)}/${id}`;
}

/** TMDBの配信先ページ（日本）。検証済みの作品キーだけ。架空IDや不正値はnull。 */
export function tmdbWatchUrl(key: WorkKey): string | null {
  const m = /^(movie|tv):([1-9]\d{0,9})$/.exec(String(key));
  if (!m || isDemoWorkId(Number(m[2]))) return null;
  return `https://www.themoviedb.org/${m[1]}/${m[2]}/watch?locale=JP`;
}

export function isDemoCatalogVersion(catalog: Pick<Catalog, 'version'> | null): boolean {
  return catalog !== null && catalog.version.startsWith('demo-');
}
