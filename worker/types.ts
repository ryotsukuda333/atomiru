// Worker共通の型とポート。Cloudflareのグローバル型には依存しない構造型だけを置く
// （tests/はブラウザー側tsconfigでも型検査されるため）。Cloudflare型はtsconfig.worker.jsonに限定する。
import type { MediaType, MovieInfo } from '../src/domain/types';

/** 別々に数えるメーター。上流（TMDB JSON API）とKV/自サイトHTTP/画像CDNを混ぜない。 */
export type MeterName = 'upstream' | 'kvRead' | 'http' | 'image';
export const METER_NAMES: readonly MeterName[] = ['upstream', 'kvRead', 'http', 'image'];

export interface MeterPort {
  count(name: MeterName): void;
}

export interface MemoryMeter extends MeterPort {
  snapshot(): Readonly<Record<MeterName, number>>;
}

/** 試験・診断用のメモリー内メーター。永続予算ではない（予算はcoordinator側に一元化）。 */
export function createMemoryMeter(): MemoryMeter {
  const counts: Record<MeterName, number> = { upstream: 0, kvRead: 0, http: 0, image: 0 };
  return {
    count(name) {
      counts[name] += 1;
    },
    snapshot() {
      return { ...counts };
    },
  };
}

export const NOOP_METER: MeterPort = { count() {} };

/** 注入するfetch。グローバルfetchは使わない。 */
export type FetchPort = (input: string, init: RequestInit) => Promise<Response>;

/** 読取り専用KV。put/delete/listを持たない（read経路から書けない）。 */
export interface KvReadPort {
  getWithMetadata(
    key: string,
    type: 'stream',
  ): Promise<{ readonly value: ReadableStream<Uint8Array> | null; readonly metadata: unknown }>;
}

/** KVへ本文と同時に保存するmetadata（1024 bytes以内）。 */
export interface CatalogKvMetadata {
  readonly schemaVersion: 1;
  readonly version: string;
  readonly jobDateJst: string;
  readonly region: 'JP';
  readonly sourceFetchedAt: string;
  readonly freshUntil: string;
  readonly expiresAt: string;
  readonly byteLength: number;
}

export const CATALOG_KV_METADATA_FIELDS = [
  'schemaVersion', 'version', 'jobDateJst', 'region', 'sourceFetchedAt', 'freshUntil', 'expiresAt', 'byteLength',
] as const;
export const MAX_KV_METADATA_BYTES = 1024;

export function catalogKvKey(jobDateJst: string): string {
  return `catalog:jp:${jobDateJst}`;
}

// ---- 上流の結果 ----

export type UpstreamErrorKind =
  | 'rate_limited' // 429（retryAtを必ず持つ）
  | 'server' // 5xx
  | 'timeout' // 本文読取りを含め10秒超過
  | 'network' // 送信/接続失敗
  | 'auth' // 401/403
  | 'redirect' // 3xx・redirect検出
  | 'client' // その他4xx（400/404/422等。0件に読み替えない）
  | 'too_large' // 展開後本文1MiB超
  | 'schema'; // 不正JSON・UTF-8・型不一致・content-type不一致

export interface UpstreamError {
  readonly kind: UpstreamErrorKind;
  readonly status: number | null;
  /** rate_limitedのみ。エポックms（有限）。 */
  readonly retryAt?: number;
  /** 秘密・URL・本文を含まない短い説明。 */
  readonly message: string;
}

export type UpstreamResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: UpstreamError };

// ---- 正規化済み上流データ ----

export interface ProviderEntry {
  readonly id: number;
  readonly name: string;
}

export interface GenreEntry {
  readonly id: number;
  readonly name: string;
}

export interface TmdbConfiguration {
  readonly secureBaseUrl: string;
  readonly posterSizes: readonly string[];
}

export interface DiscoverItem {
  readonly mediaType: MediaType;
  readonly id: number;
  readonly title: string | null;
  readonly originalTitle: string | null;
  readonly overview: string | null;
  /** 未検査の生文字列。公開前にisPosterPathで検査する。 */
  readonly posterPath: string | null;
  /** release_date / first_air_date の生文字列。 */
  readonly date: string | null;
  readonly genreIds: readonly number[];
  /** 応答にorigin_countryが無い/空ならnull（国籍不明）。 */
  readonly originCountries: readonly string[] | null;
  readonly adult: boolean;
  /** vote_average / vote_count の生値。数値でなければnull（作品は落とさない）。 */
  readonly voteAverage: number | null;
  readonly voteCount: number | null;
}

export interface DiscoverPage {
  readonly mediaType: MediaType;
  readonly page: number;
  readonly totalPages: number;
  readonly totalResults: number;
  readonly results: readonly DiscoverItem[];
  /** 200・正しいschemaでpage>total_pagesかつresults=[]（total_pages=0を含む）。その枠の完了。 */
  readonly beyondLastPage: boolean;
}

export interface TitleDetails {
  readonly mediaType: MediaType;
  readonly id: number;
  readonly originCountries: readonly string[] | null;
  readonly productionCountries: readonly string[];
  /** translationsの`iso_639_1-iso_3166_1`一覧。 */
  readonly translationLocales: readonly string[];
}

export interface WatchProvidersJp {
  readonly mediaType: MediaType;
  readonly id: number;
  /** JPの定額(flatrate)のprovider ID。JP以外の地域は読まない。 */
  readonly jpFlatrateProviderIds: readonly number[];
  /**
   * JP定額欄の全項目（他社・名称不明も除外しない。順序は応答どおり）。
   * provider_nameが文字列でなければnull（不明）。単社判定はID数をこの全項目で数える。
   */
  readonly jpFlatrateProviders: readonly { readonly id: number; readonly name: string | null }[];
}

/**
 * Cron専用の複合照会（詳細+append_to_response=watch/providers,videos）の結果。
 * トップidは照合済み。2部は独立に検証し、片方が欠落・不正ならその部だけnull。
 */
export interface ProvidersAndTrailer {
  readonly mediaType: MediaType;
  readonly id: number;
  /** watch/providers部（JP定額欄）。欠落・不正・サブid不一致はnull。 */
  readonly watchProviders: WatchProvidersJp | null;
  /** 公式YouTube予告の動画キー（日本語優先）。該当なし・videos部不正はnull。 */
  readonly youtubeTrailerId: string | null;
  /** videos部が有効だったか（false=欠落・不正で予告の有無は未確認）。省略はtrue扱い。 */
  readonly trailerChecked?: boolean;
  /**
   * 同じ応答本体（トップidと種類別の題名キーを照合済み）の作品詳細をDiscover項目と同じ形で。
   * genres[].idはgenreIdsへ変換。欠落・不正はnull（長期DBの期限前更新だけが使う）。
   */
  readonly details?: DiscoverItem | null;
  /** 映画のみ。同じ応答のruntimeとcredits.crew(job=Director)。確認できた項目が無い・TVはnull/省略。 */
  readonly movieInfo?: MovieInfo | null;
}

export interface SearchSummary {
  readonly mediaType: MediaType;
  readonly totalResults: number;
  readonly ids: readonly number[];
}
