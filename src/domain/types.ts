// 公開カタログ・端末記録で共有するドメイン型。通信・保存は行わない。

/** 公開カタログJSONのschemaVersion。 */
export const SCHEMA_VERSION = 1 as const;

export type MediaType = 'movie' | 'tv';
export const MEDIA_TYPES: readonly MediaType[] = ['movie', 'tv'];

/**
 * 型付き作品key。`movie:123`と`tv:123`は別作品。
 * idは先頭ゼロなしの正の安全整数（生成・検証はkey.tsの関数を使う）。
 */
export type WorkKey = `movie:${number}` | `tv:${number}`;

/** TMDB画像CDNで許可するポスターサイズ（列挙のみ）。 */
export const POSTER_SIZES = ['w92', 'w154', 'w185', 'w342', 'w500', 'w780', 'original'] as const;
export type PosterSize = (typeof POSTER_SIZES)[number];

/** 許可済み画像ベースURL（host=image.tmdb.org、path=/t/p/）。 */
export const ALLOWED_IMAGE_BASE_URL = 'https://image.tmdb.org/t/p/' as const;

export interface ImageConfig {
  readonly secureBaseUrl: typeof ALLOWED_IMAGE_BASE_URL;
  readonly posterSize: PosterSize;
  readonly fetchedAt: string;
  readonly expiresAt: string;
}

export interface Work {
  readonly key: WorkKey;
  readonly id: number;
  readonly mediaType: MediaType;
  /** 空文字は「作品名未登録」として表示側で扱う。HTMLとして解釈しない。 */
  readonly title: string;
  /** 空文字は「あらすじは準備されていません」。HTMLとして解釈しない。 */
  readonly overview: string;
  /** 単一ファイル名のルート相対パス（例: `/abc.jpg`）。null=画像なし。 */
  readonly posterPath: string | null;
  readonly year: number | null;
  readonly genreIds: readonly number[];
  /** 公開カタログでは判定済み（不明=nullの作品は公開前に除外）。 */
  readonly isJapaneseAnime: boolean;
  /** TMDB評価（0〜10、小数1桁）。voteCountと必ず対で存在する。旧カタログには無い。 */
  readonly voteAverage?: number;
  /** TMDB評価件数（1以上の整数）。voteAverageと対。 */
  readonly voteCount?: number;
  /**
   * TMDB経由のJustWatch日本で見放題欄に対象5社のうち1社だけ記載された作品のその1社。
   * 独占契約や現在の配信を保証しない。旧カタログ・該当なしは省略。
   */
  readonly soleJpService?: SoleJpService;
  /**
   * 同じwatchProviders JP応答から確認できた対象サービス（重複なし・空配列は「対象なし確認済み」）。
   * 不明な提供元が含まれる場合も既知分のみ列挙する。未確認・旧データは省略。
   */
  readonly jpServices?: readonly SoleJpService[];
  /**
   * TMDB公式のYouTube予告（site=YouTube・type=Trailer・official=true）の動画キー（11文字）。
   * URLではない。旧カタログ・該当なしは省略。
   */
  readonly youtubeTrailerId?: string;
  /** 映画のみ。上映時間・監督（確認できた項目だけ）。旧データ・TVは省略。 */
  readonly movieInfo?: MovieInfo;
}

/** 映画の補足情報（各項目は確認できたときだけ）。 */
export interface MovieInfo {
  /** 上映時間（分、正の整数）。 */
  readonly runtimeMinutes?: number;
  /** 監督名（重複なし・空でない）。 */
  readonly directors?: readonly string[];
}

export const MAX_MOVIE_RUNTIME_MINUTES = 6000;
export const MAX_MOVIE_DIRECTORS = 5;
export const MAX_DIRECTOR_NAME_CHARS = 100;

/** 不明な値を検証済みのMovieInfoへ。不正項目は落とし、何も残らなければnull。 */
export function normalizeMovieInfo(v: unknown): MovieInfo | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const rt = o['runtimeMinutes'];
  const runtimeMinutes =
    typeof rt === 'number' && Number.isSafeInteger(rt) && rt > 0 && rt <= MAX_MOVIE_RUNTIME_MINUTES ? rt : undefined;
  const directors = normalizeDirectorNames(o['directors']);
  if (runtimeMinutes === undefined && directors.length === 0) return null;
  return {
    ...(runtimeMinutes !== undefined ? { runtimeMinutes } : {}),
    ...(directors.length > 0 ? { directors } : {}),
  };
}

/** 監督名の配列を前後空白除去・重複除去・件数/文字数上限付きで。不正要素は無視。 */
export function normalizeDirectorNames(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const e of v.slice(0, 50)) {
    if (typeof e !== 'string') continue;
    const name = e.replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (name === '' || [...name].length > MAX_DIRECTOR_NAME_CHARS || out.includes(name)) continue;
    out.push(name);
    if (out.length >= MAX_MOVIE_DIRECTORS) break;
  }
  return out;
}

/** 「見放題は◯◯のみ」表示に使う配信サービス識別子（列挙のみ）。 */
export const SOLE_JP_SERVICES = ['netflix', 'primeVideo', 'unext', 'hulu', 'abema'] as const;
export type SoleJpService = (typeof SOLE_JP_SERVICES)[number];

/** 評価件数の上限。 */
export const MAX_VOTE_COUNT = 100_000_000;

export interface ProviderIds {
  readonly movie: readonly number[];
  readonly tv: readonly number[];
}

export interface Catalog {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly version: string;
  /** `YYYY-MM-DD`（ジョブのJST日付）。新旧比較はこれで行う。 */
  readonly jobDateJst: string;
  readonly region: 'JP';
  readonly language: 'ja-JP';
  readonly providerIds: ProviderIds;
  readonly sourceFetchedAt: string;
  readonly publishPreparedAt: string;
  readonly freshUntil: string;
  readonly expiresAt: string;
  /** null=画像設定未取得（ポスターは表示しない）。 */
  readonly imageConfig: ImageConfig | null;
  readonly items: readonly Work[];
}

/** 保存棚用の最小メタデータ（overviewはコピーしない）。 */
export interface SavedMetadata {
  readonly key: WorkKey;
  readonly title: string;
  readonly mediaType: MediaType;
  readonly isJapaneseAnime: boolean;
  readonly posterPath: string | null;
  readonly sourceFetchedAt: string;
  readonly expiresAt: string;
  /** 保存時点の確認済み配信先（jpServices優先・無ければ単社）。鮮度はsourceFetchedAtで判定。バックアップには含めない。 */
  readonly jpServices?: readonly SoleJpService[];
  /** 保存時点の映画の上映時間・監督（映画のみ・確認できた項目だけ）。バックアップには含めない。 */
  readonly movieInfo?: MovieInfo;
}

export type DecisionStatus = 'saved' | 'skipped';

export interface Decision {
  readonly key: WorkKey;
  readonly status: DecisionStatus;
  readonly updatedAt: string;
}

export type Filter = 'all' | 'movie' | 'tv' | 'anime';
export const FILTERS: readonly Filter[] = ['all', 'movie', 'tv', 'anime'];
