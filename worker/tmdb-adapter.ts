// TMDB上流アダプター。明示した種類のendpointだけを固定条件で1回ずつ呼ぶ。
// - 秘密は引数で注入し、Authorizationヘッダーにだけ置く（URL・エラー文には含めない）。
// - fetchは引数注入。redirect:'manual'で自動追従を無効化し、3xx/opaqueredirectはterminal
//   （Locationは追わず、キーを他へ送らず、追加送信0）。本文込み10秒、展開後本文1MiBで打切り。
// - retryしない。予算・再試行・429の永続化はcoordinator側の責務。
import { isMediaType, isWorkId } from '../src/domain/key';
import { SOLE_JP_SERVICES, normalizeMovieInfo, type MediaType, type MovieInfo, type SoleJpService } from '../src/domain/types';
import { isYoutubeTrailerId } from '../src/domain/validate';
import { B_MOVIE_KEYWORD_ID } from './b-movies';
import {
  NOOP_METER,
  type DiscoverItem,
  type DiscoverPage,
  type FetchPort,
  type GenreEntry,
  type MeterPort,
  type ProviderEntry,
  type ProvidersAndTrailer,
  type SearchSummary,
  type TitleDetails,
  type TmdbConfiguration,
  type UpstreamError,
  type UpstreamErrorKind,
  type UpstreamResult,
  type WatchProvidersJp,
} from './types';

export const TMDB_API_ORIGIN = 'https://api.themoviedb.org' as const;
export const UPSTREAM_TIMEOUT_MS = 10_000;
export const MAX_UPSTREAM_BODY_BYTES = 1024 * 1024;
export const DEFAULT_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
/**
 * retryAtの上限＝Dateで表現できる最大時刻（8.64e15ms、安全整数内）。
 * 表現できない巨大なRetry-Afterはここへ倒す（実質の停止。短縮して早期再開しない）。
 */
export const MAX_RETRY_AT_MS = 8_640_000_000_000_000;
export const MAX_DISCOVER_PAGE = 500;
/** discoverのwithGenresの上限（ドラマ18+指定ジャンル）。 */
export const MAX_WITH_GENRES = 2;
const MAX_SEARCH_QUERY_CHARS = 100;
const MAX_RESULTS_PER_PAGE = 100;

// ---- リクエスト種別（任意URL/任意pathは表現できない） ----

export interface JapaneseAnimeCondition {
  /** genre一覧で照合済みのAnimation ID。 */
  readonly animationGenreId: number;
}

export type TmdbRequest =
  | { readonly kind: 'providers'; readonly mediaType: MediaType }
  | { readonly kind: 'genres'; readonly mediaType: MediaType }
  | { readonly kind: 'configuration' }
  | {
      readonly kind: 'discover';
      readonly mediaType: MediaType;
      /** provider一覧で確認したJP定額provider ID群（OR結合）。 */
      readonly providerIds?: readonly number[];
      /** 旧形式（単一ID）。providerIdsがあればそちらを優先。 */
      readonly providerId?: number;
      readonly page: number;
      /** 日本アニメ枠のみ指定。with_genres+with_origin_country=JPを付ける。 */
      readonly japaneseAnime?: JapaneseAnimeCondition;
      /** ジャンル指定の自動補充のみ。with_genresにAND（カンマ）で加える正の整数ID（1〜2個・重複なし）。 */
      readonly withGenres?: readonly number[];
      /** 映画のみ。日本のB映画枠（with_keywords=11034。with_watch_providersは送らず、JPのflatrate|free|ads|rent|buyのいずれか）。 */
      readonly bMovie?: boolean;
    }
  | { readonly kind: 'details'; readonly mediaType: MediaType; readonly id: number }
  | { readonly kind: 'watchProviders'; readonly mediaType: MediaType; readonly id: number }
  /** Cron専用: 詳細にwatch/providersとvideosを付けた1回の照会（単社判定+公式予告）。 */
  | { readonly kind: 'providersAndTrailer'; readonly mediaType: MediaType; readonly id: number }
  | { readonly kind: 'negativeSearch'; readonly mediaType: MediaType; readonly query: string };

export type TmdbRequestKind = TmdbRequest['kind'];

export interface TmdbResponseMap {
  providers: readonly ProviderEntry[];
  genres: readonly GenreEntry[];
  configuration: TmdbConfiguration;
  discover: DiscoverPage;
  details: TitleDetails;
  watchProviders: WatchProvidersJp;
  providersAndTrailer: ProvidersAndTrailer;
  negativeSearch: SearchSummary;
}

export class TmdbRequestError extends Error {}

function assertMediaType(v: unknown): asserts v is MediaType {
  if (!isMediaType(v)) throw new TmdbRequestError('mediaType must be movie or tv');
}
function assertId(v: unknown, name: string): asserts v is number {
  if (!isWorkId(v)) throw new TmdbRequestError(`${name} must be a positive safe integer`);
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/u;

/** Discoverで一度に指定できるprovider数（カタログのproviderIds上限と同じ）。 */
export const MAX_DISCOVER_PROVIDERS = 10;

/** Discoverのprovider ID群を検証して返す（1〜MAX_DISCOVER_PROVIDERS個・正の整数・重複なし）。 */
function discoverProviderIds(req: { readonly providerIds?: unknown; readonly providerId?: unknown }): number[] {
  if (req.providerIds !== undefined) {
    const v: unknown = req.providerIds;
    if (!Array.isArray(v) || v.length < 1 || v.length > MAX_DISCOVER_PROVIDERS) {
      throw new TmdbRequestError(`providerIds must have 1..${MAX_DISCOVER_PROVIDERS} ids`);
    }
    const out: number[] = [];
    for (const id of v as unknown[]) {
      assertId(id, 'providerIds');
      if (out.includes(id)) throw new TmdbRequestError('providerIds must not repeat');
      out.push(id);
    }
    return out;
  }
  assertId(req.providerId, 'providerId');
  return [req.providerId];
}

/** 固定origin・固定path・固定queryからURLを組む。不正な入力は例外（送信前）。 */
export function buildTmdbUrl(req: TmdbRequest): URL {
  const url = new URL(TMDB_API_ORIGIN);
  const q = url.searchParams;
  switch (req.kind) {
    case 'providers':
      assertMediaType(req.mediaType);
      url.pathname = `/3/watch/providers/${req.mediaType}`;
      q.set('language', 'ja-JP');
      q.set('watch_region', 'JP');
      break;
    case 'genres':
      assertMediaType(req.mediaType);
      url.pathname = `/3/genre/${req.mediaType}/list`;
      q.set('language', 'ja-JP');
      break;
    case 'configuration':
      url.pathname = '/3/configuration';
      break;
    case 'discover': {
      assertMediaType(req.mediaType);
      const providerIds = discoverProviderIds(req);
      if (!Number.isSafeInteger(req.page) || req.page < 1 || req.page > MAX_DISCOVER_PAGE) {
        throw new TmdbRequestError(`page must be 1..${MAX_DISCOVER_PAGE}`);
      }
      url.pathname = `/3/discover/${req.mediaType}`;
      q.set('include_adult', 'false');
      q.set('language', 'ja-JP');
      q.set('page', String(req.page));
      q.set('sort_by', 'popularity.desc');
      q.set('watch_region', 'JP');
      const bMovie = req.bMovie !== undefined;
      if (bMovie && (req.bMovie !== true || req.mediaType !== 'movie')) throw new TmdbRequestError('bMovie is movie-only');
      if (bMovie) {
        // B映画枠だけの例外: 対象5社に限らず、日本で定額・無料・広告付き・レンタル・購入のいずれかで観られる作品（パイプ区切り=OR）。
        q.set('with_watch_monetization_types', 'flatrate|free|ads|rent|buy');
      } else {
        q.set('with_watch_monetization_types', 'flatrate');
        // パイプ区切り=OR。
        q.set('with_watch_providers', providerIds.join('|'));
      }
      const genres: number[] = [];
      if (req.japaneseAnime !== undefined) {
        assertId(req.japaneseAnime.animationGenreId, 'animationGenreId');
        genres.push(req.japaneseAnime.animationGenreId);
        q.set('with_origin_country', 'JP');
      }
      if (req.withGenres !== undefined) {
        if (!Array.isArray(req.withGenres) || req.withGenres.length < 1 || req.withGenres.length > MAX_WITH_GENRES) {
          throw new TmdbRequestError(`withGenres must have 1..${MAX_WITH_GENRES} ids`);
        }
        for (const g of req.withGenres) {
          assertId(g, 'withGenres');
          if (genres.includes(g)) throw new TmdbRequestError('withGenres must not repeat');
          genres.push(g);
        }
      }
      // カンマ区切り=AND。
      if (genres.length > 0) q.set('with_genres', genres.join(','));
      if (bMovie) q.set('with_keywords', String(B_MOVIE_KEYWORD_ID));
      break;
    }
    case 'details':
      assertMediaType(req.mediaType);
      assertId(req.id, 'id');
      url.pathname = `/3/${req.mediaType}/${req.id}`;
      q.set('language', 'ja-JP');
      q.set('append_to_response', 'translations');
      break;
    case 'watchProviders':
      assertMediaType(req.mediaType);
      assertId(req.id, 'id');
      url.pathname = `/3/${req.mediaType}/${req.id}/watch/providers`;
      break;
    case 'providersAndTrailer':
      assertMediaType(req.mediaType);
      assertId(req.id, 'id');
      url.pathname = `/3/${req.mediaType}/${req.id}`;
      q.set('language', 'ja-JP');
      // 映画だけ同じ呼出しにcreditsを足す（監督用。追加通信なし・既存順は保つ）。
      q.set('append_to_response', req.mediaType === 'movie' ? 'watch/providers,videos,credits' : 'watch/providers,videos');
      q.set('include_video_language', 'ja,en');
      break;
    case 'negativeSearch': {
      assertMediaType(req.mediaType);
      const query = req.query;
      if (
        typeof query !== 'string' ||
        query.trim() === '' ||
        [...query].length > MAX_SEARCH_QUERY_CHARS ||
        CONTROL.test(query)
      ) {
        throw new TmdbRequestError('invalid search query');
      }
      url.pathname = `/3/search/${req.mediaType}`;
      q.set('include_adult', 'false');
      q.set('language', 'ja-JP');
      q.set('page', '1');
      q.set('query', query);
      break;
    }
    default: {
      const never: never = req;
      throw new TmdbRequestError(`unknown request kind ${String((never as { kind?: unknown }).kind)}`);
    }
  }
  if (url.origin !== TMDB_API_ORIGIN || url.username !== '' || url.password !== '' || url.hash !== '') {
    throw new TmdbRequestError('refusing non-TMDB URL');
  }
  return url;
}

// ---- Retry-After ----

const IMF_FIXDATE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * Retry-After（delay-secondsまたはIMF-fixdate）を有限のエポックmsへ。
 * - 有効値は長さに関わらず尊重する（30日超でも縮めない）。過去日時はnow。
 * - 欠損・不正はnow+24h。
 * - 有効だがDate範囲/安全整数を越える巨大値はMAX_RETRY_AT_MSへ倒す（早期再開しない）。
 */
export function parseRetryAfter(header: string | null, nowMs: number): number {
  if (!Number.isFinite(nowMs)) throw new RangeError('invalid now');
  const fallback = Math.min(nowMs + DEFAULT_RETRY_AFTER_MS, MAX_RETRY_AT_MS);
  if (header === null) return fallback;
  const v = header.trim();
  if (/^\d+$/.test(v)) {
    const seconds = Number(v); // 桁あふれはInfinity
    if (!Number.isSafeInteger(seconds)) return MAX_RETRY_AT_MS;
    const at = nowMs + seconds * 1000;
    return Number.isFinite(at) && at < MAX_RETRY_AT_MS ? at : MAX_RETRY_AT_MS;
  }
  if (IMF_FIXDATE.test(v)) {
    const t = Date.parse(v);
    if (!Number.isFinite(t)) return fallback;
    // 曜日・暦日の不整合（例: 31 Feb）はDate.parseが補正するので往復で確認する。
    if (new Date(t).toUTCString() !== v) return fallback;
    return Math.min(Math.max(t, nowMs), MAX_RETRY_AT_MS);
  }
  return fallback;
}

// ---- 送信と本文読取り ----

class Timeout {}

function err(kind: UpstreamErrorKind, status: number | null, message: string, retryAt?: number): UpstreamResult<never> {
  const error: UpstreamError = retryAt === undefined ? { kind, status, message } : { kind, status, message, retryAt };
  return { ok: false, error };
}

async function readLimited(
  body: ReadableStream<Uint8Array>,
  limit: number,
  deadline: Promise<never>,
): Promise<Uint8Array | 'too_large'> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), deadline]);
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        void reader.cancel().catch(() => {});
        return 'too_large';
      }
      chunks.push(value);
    }
  } catch (e) {
    void reader.cancel().catch(() => {});
    throw e;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function discardBody(res: Response): void {
  if (res.body) void res.body.cancel().catch(() => {});
}

export interface TmdbAdapterOptions {
  readonly fetch: FetchPort;
  /** TMDB API Read Access Token。Authorizationヘッダーにだけ使う。 */
  readonly apiToken: string;
  readonly now: () => number;
  /** 上流HTTP送信試行を数える（1呼出=1）。予算判定はしない。 */
  readonly meter?: MeterPort;
  /** 試験用。既定10秒。 */
  readonly timeoutMs?: number;
}

export interface TmdbAdapter {
  /** 1回だけ送信する。retryしない。不正な入力はTmdbRequestError（送信前・未計上）。 */
  execute<R extends TmdbRequest>(req: R): Promise<UpstreamResult<TmdbResponseMap[R['kind']]>>;
}

export function createTmdbAdapter(options: TmdbAdapterOptions): TmdbAdapter {
  const { fetch: fetchPort, apiToken, now } = options;
  const meter = options.meter ?? NOOP_METER;
  const timeoutMs = options.timeoutMs ?? UPSTREAM_TIMEOUT_MS;
  if (typeof fetchPort !== 'function') throw new TypeError('fetch must be injected');
  if (typeof apiToken !== 'string' || apiToken.length < 1 || apiToken.length > 4096 || !/^[\x21-\x7E]+$/.test(apiToken)) {
    throw new TypeError('apiToken is missing or malformed');
  }

  async function execute<R extends TmdbRequest>(req: R): Promise<UpstreamResult<TmdbResponseMap[R['kind']]>> {
    const url = buildTmdbUrl(req); // 送信前の検査（失敗は計上しない）
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Timeout());
      }, timeoutMs);
    });
    deadline.catch(() => {});
    meter.count('upstream');
    try {
      let res: Response;
      try {
        res = await Promise.race([
          fetchPort(url.toString(), {
            method: 'GET',
            // 'error'は実fetchで3xxをTypeError(=network、再試行対象)にしてしまうため、
            // manualで追従を止め、下のstatus/type検査でterminalのredirectにする。
            redirect: 'manual',
            signal: controller.signal,
            headers: { Accept: 'application/json', Authorization: `Bearer ${apiToken}` },
          }),
          deadline,
        ]);
      } catch (e) {
        if (e instanceof Timeout || controller.signal.aborted) return err('timeout', null, 'upstream timed out');
        return err('network', null, 'upstream request failed');
      }
      const status = res.status;
      if ((res.type as string) === 'opaqueredirect' || (status >= 300 && status < 400)) {
        discardBody(res);
        return err('redirect', status === 0 ? null : status, 'redirect is not allowed');
      }
      if (res.url !== '' && !res.url.startsWith(`${TMDB_API_ORIGIN}/`)) {
        discardBody(res);
        return err('redirect', status, 'response came from an unexpected origin');
      }
      if (status === 429) {
        discardBody(res);
        return err('rate_limited', status, 'rate limited', parseRetryAfter(res.headers.get('Retry-After'), now()));
      }
      if (status === 401 || status === 403) {
        discardBody(res);
        return err('auth', status, 'authentication rejected');
      }
      if (status >= 500 && status <= 599) {
        discardBody(res);
        return err('server', status, 'upstream server error');
      }
      if (status !== 200) {
        discardBody(res);
        return err('client', status, 'unexpected upstream status');
      }
      const ctype = res.headers.get('Content-Type');
      if (ctype !== null && !/^application\/json\b/i.test(ctype.trim())) {
        discardBody(res);
        return err('schema', status, 'unexpected content-type');
      }
      const declared = res.headers.get('Content-Length');
      if (declared !== null && /^\d+$/.test(declared) && Number(declared) > MAX_UPSTREAM_BODY_BYTES) {
        discardBody(res);
        return err('too_large', status, 'response body too large');
      }
      if (res.body === null) return err('schema', status, 'empty body');
      let bytes: Uint8Array | 'too_large';
      try {
        bytes = await readLimited(res.body, MAX_UPSTREAM_BODY_BYTES, deadline);
      } catch (e) {
        if (e instanceof Timeout || controller.signal.aborted) return err('timeout', status, 'upstream timed out');
        return err('network', status, 'failed reading upstream body');
      }
      if (bytes === 'too_large') return err('too_large', status, 'response body too large');
      let json: unknown;
      try {
        json = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
      } catch {
        return err('schema', status, 'invalid JSON or UTF-8');
      }
      const parsed = parseResponse(req, json);
      if (parsed === null) return err('schema', status, `unexpected ${req.kind} response shape`);
      return { ok: true, value: parsed as TmdbResponseMap[R['kind']] };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  return { execute };
}

// ---- 応答schema（必要項目だけを抽出し、生応答は保持しない） ----

type Obj = Record<string, unknown>;
function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}
/** 欠損/null→null、文字列→そのまま、それ以外→undefined（schemaエラー）。 */
function optString(v: unknown): string | null | undefined {
  if (v === undefined || v === null) return null;
  return typeof v === 'string' ? v : undefined;
}
const COUNTRY = /^[A-Z]{2}$/;
function countryList(v: unknown): string[] | null | undefined {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || v.length > 50) return undefined;
  if (!v.every((c): c is string => typeof c === 'string' && COUNTRY.test(c))) return undefined;
  return v.length === 0 ? null : [...v];
}
function idList(v: unknown, max: number): number[] | undefined {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > max) return undefined;
  if (!v.every((x): x is number => isWorkId(x))) return undefined;
  return [...v];
}

function parseNamedList(v: unknown, listField: string, idField: string, nameField: string): { id: number; name: string }[] | null {
  if (!isObj(v)) return null;
  const list = v[listField];
  if (!Array.isArray(list) || list.length > 2000) return null;
  const out: { id: number; name: string }[] = [];
  for (const e of list) {
    if (!isObj(e) || !isWorkId(e[idField]) || typeof e[nameField] !== 'string') return null;
    out.push({ id: e[idField], name: e[nameField] });
  }
  return out;
}

function parseDiscoverItem(mediaType: MediaType, v: unknown): DiscoverItem | null {
  if (!isObj(v) || !isWorkId(v['id'])) return null;
  const title = optString(mediaType === 'movie' ? v['title'] : v['name']);
  const originalTitle = optString(mediaType === 'movie' ? v['original_title'] : v['original_name']);
  const overview = optString(v['overview']);
  const posterPath = optString(v['poster_path']);
  const date = optString(mediaType === 'movie' ? v['release_date'] : v['first_air_date']);
  const genreIds = idList(v['genre_ids'], 50);
  const originCountries = countryList(v['origin_country']);
  const adult = v['adult'];
  if (
    title === undefined || originalTitle === undefined || overview === undefined || posterPath === undefined ||
    date === undefined || genreIds === undefined || originCountries === undefined ||
    (adult !== undefined && typeof adult !== 'boolean')
  ) {
    return null;
  }
  return {
    mediaType,
    id: v['id'],
    title,
    originalTitle,
    overview,
    posterPath,
    date,
    genreIds,
    originCountries,
    adult: adult === true,
    voteAverage: finiteOrNull(v['vote_average']),
    voteCount: finiteOrNull(v['vote_count']),
  };
}

/** 評価は任意情報。不正値は作品ごと捨てずにnullへ落とす。 */
function finiteOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function parseDiscover(mediaType: MediaType, requestedPage: number, v: unknown): DiscoverPage | null {
  if (!isObj(v)) return null;
  const { page, total_pages: totalPages, total_results: totalResults, results } = v;
  if (!isNonNegInt(page) || page !== requestedPage) return null;
  if (!isNonNegInt(totalPages) || !isNonNegInt(totalResults)) return null;
  if (!Array.isArray(results) || results.length > MAX_RESULTS_PER_PAGE) return null;
  const beyondLastPage = page > totalPages;
  if (beyondLastPage && results.length > 0) return null; // 矛盾応答を成功扱いしない
  const items: DiscoverItem[] = [];
  for (const r of results) {
    const item = parseDiscoverItem(mediaType, r);
    if (item === null) return null;
    items.push(item);
  }
  return { mediaType, page, totalPages, totalResults, results: items, beyondLastPage };
}

function parseConfiguration(v: unknown): TmdbConfiguration | null {
  if (!isObj(v) || !isObj(v['images'])) return null;
  const images = v['images'];
  const base = images['secure_base_url'];
  const sizes = images['poster_sizes'];
  if (typeof base !== 'string' || base.length > 200) return null;
  if (!Array.isArray(sizes) || sizes.length > 50 || !sizes.every((s) => typeof s === 'string' && s.length <= 20)) {
    return null;
  }
  return { secureBaseUrl: base, posterSizes: [...(sizes as string[])] };
}

function parseDetails(mediaType: MediaType, id: number, v: unknown): TitleDetails | null {
  if (!isObj(v) || v['id'] !== id) return null;
  const originCountries = countryList(v['origin_country']);
  if (originCountries === undefined) return null;
  const pcRaw = v['production_countries'] ?? [];
  if (!Array.isArray(pcRaw) || pcRaw.length > 50) return null;
  const productionCountries: string[] = [];
  for (const pc of pcRaw) {
    if (!isObj(pc) || typeof pc['iso_3166_1'] !== 'string' || !COUNTRY.test(pc['iso_3166_1'])) return null;
    productionCountries.push(pc['iso_3166_1']);
  }
  const tr = v['translations'];
  if (!isObj(tr) || !Array.isArray(tr['translations']) || tr['translations'].length > 500) return null;
  const translationLocales: string[] = [];
  for (const t of tr['translations']) {
    if (!isObj(t) || typeof t['iso_639_1'] !== 'string' || typeof t['iso_3166_1'] !== 'string') return null;
    if (!/^[a-z]{2}$/.test(t['iso_639_1']) || !COUNTRY.test(t['iso_3166_1'])) return null;
    translationLocales.push(`${t['iso_639_1']}-${t['iso_3166_1']}`);
  }
  return { mediaType, id, originCountries, productionCountries, translationLocales };
}

function parseWatchProviders(mediaType: MediaType, id: number, v: unknown): WatchProvidersJp | null {
  if (!isObj(v) || v['id'] !== id) return null;
  return parseJpFlatrate(mediaType, id, v);
}

/** watch/providersの本体（`results`）からJP定額欄を全項目で読む。不正は部全体をnull。 */
function parseJpFlatrate(mediaType: MediaType, id: number, v: Obj): WatchProvidersJp | null {
  if (!isObj(v['results'])) return null;
  const jp = v['results']['JP'];
  if (jp === undefined) return { mediaType, id, jpFlatrateProviderIds: [], jpFlatrateProviders: [] };
  if (!isObj(jp)) return null;
  const flat = jp['flatrate'] ?? [];
  if (!Array.isArray(flat) || flat.length > 200) return null;
  // ID数の検査より前に他社・不明を除外しない（全項目を保持し、判定側で数える）。
  const ids: number[] = [];
  const entries: { id: number; name: string | null }[] = [];
  for (const p of flat) {
    if (!isObj(p) || !isWorkId(p['provider_id'])) return null;
    const name = p['provider_name'];
    ids.push(p['provider_id']);
    entries.push({ id: p['provider_id'], name: typeof name === 'string' ? name : null });
  }
  return { mediaType, id, jpFlatrateProviderIds: ids, jpFlatrateProviders: entries };
}

/** videos部の上限件数（越える応答は部ごと不正）。 */
const MAX_VIDEOS = 500;

/**
 * videos部から公式YouTube予告のキーを1つ選ぶ。優先: 日本語Trailer→日本語Teaser→英語Trailer→英語Teaser→
 * その他言語のTrailer（従来のフォールバック）。同順位は応答順の先頭。
 * 部の形が不正・サブid不一致はundefined（部ごと無効）。該当なしはnull。個々の不正項目は候補にしない。
 */
function pickOfficialYoutubeTrailer(id: number, v: unknown): string | null | undefined {
  if (!isObj(v)) return undefined;
  if (v['id'] !== undefined && v['id'] !== id) return undefined;
  const results = v['results'];
  if (!Array.isArray(results) || results.length > MAX_VIDEOS) return undefined;
  let best: string | null = null;
  let bestRank = Infinity;
  for (const r of results as unknown[]) {
    if (!isObj(r) || r['site'] !== 'YouTube' || r['official'] !== true) continue;
    const type = r['type'];
    if (type !== 'Trailer' && type !== 'Teaser') continue;
    const key = r['key'];
    if (!isYoutubeTrailerId(key)) continue;
    const lang = r['iso_639_1'];
    const isTrailer = type === 'Trailer';
    const rank = lang === 'ja' ? (isTrailer ? 0 : 1) : lang === 'en' ? (isTrailer ? 2 : 3) : isTrailer ? 4 : Infinity;
    if (rank < bestRank) {
      best = key;
      bestRank = rank;
      if (rank === 0) break;
    }
  }
  return best;
}

function parseProvidersAndTrailer(mediaType: MediaType, id: number, v: unknown): ProvidersAndTrailer | null {
  if (!isObj(v) || v['id'] !== id) return null;
  const wpRaw = v['watch/providers'];
  let watchProviders: WatchProvidersJp | null = null;
  if (isObj(wpRaw) && (wpRaw['id'] === undefined || wpRaw['id'] === id)) watchProviders = parseJpFlatrate(mediaType, id, wpRaw);
  const trailer = pickOfficialYoutubeTrailer(id, v['videos']);
  return {
    mediaType,
    id,
    watchProviders,
    youtubeTrailerId: trailer ?? null,
    trailerChecked: trailer !== undefined,
    details: parseDetailsItem(mediaType, id, v),
    movieInfo: mediaType === 'movie' ? parseMovieInfo(v) : null,
  };
}

/** 映画の複合応答本体からruntimeとcredits.crewのDirectorを読む（追加の呼出しなし）。不正項目は省く。 */
export function parseMovieInfo(v: Obj): MovieInfo | null {
  const credits = v['credits'];
  const names: unknown[] = [];
  if (isObj(credits) && Array.isArray(credits['crew'])) {
    for (const c of (credits['crew'] as unknown[]).slice(0, 2000)) {
      if (isObj(c) && c['job'] === 'Director') names.push(c['name']);
    }
  }
  return normalizeMovieInfo({ runtimeMinutes: v['runtime'], directors: names });
}

/**
 * 複合応答本体の詳細をDiscover項目として読む（追加の呼出しなし）。種類別の題名キー（movie: title/original_title、
 * tv: name/original_name）が無い応答は別種類とみなしnull。genres[].id → genre_ids に変換し、既存のDiscover検証を通す。
 */
function parseDetailsItem(mediaType: MediaType, id: number, v: Obj): DiscoverItem | null {
  const [t, o, d] = mediaType === 'movie' ? ['title', 'original_title', 'release_date'] : ['name', 'original_name', 'first_air_date'];
  if (typeof v[t] !== 'string' && typeof v[o] !== 'string') return null;
  const g = v['genres'] ?? [];
  if (!Array.isArray(g) || g.length > 50) return null;
  const genreIds: unknown[] = [];
  for (const e of g as unknown[]) {
    if (!isObj(e)) return null;
    genreIds.push(e['id']);
  }
  const item = parseDiscoverItem(mediaType, {
    id,
    [t]: v[t],
    [o]: v[o],
    [d]: v[d],
    overview: v['overview'],
    poster_path: v['poster_path'],
    genre_ids: genreIds,
    origin_country: v['origin_country'],
    adult: v['adult'],
    vote_average: v['vote_average'],
    vote_count: v['vote_count'],
  });
  return item !== null && item.id === id && item.mediaType === mediaType ? item : null;
}

function parseSearch(mediaType: MediaType, v: unknown): SearchSummary | null {
  if (!isObj(v) || !isNonNegInt(v['total_results']) || !Array.isArray(v['results'])) return null;
  const ids: number[] = [];
  for (const r of v['results'] as unknown[]) {
    if (!isObj(r) || !isWorkId(r['id'])) return null;
    ids.push(r['id']);
  }
  return { mediaType, totalResults: v['total_results'], ids };
}

function parseResponse(req: TmdbRequest, json: unknown): unknown {
  switch (req.kind) {
    case 'providers':
      return parseNamedList(json, 'results', 'provider_id', 'provider_name');
    case 'genres':
      return parseNamedList(json, 'genres', 'id', 'name');
    case 'configuration':
      return parseConfiguration(json);
    case 'discover':
      return parseDiscover(req.mediaType, req.page, json);
    case 'details':
      return parseDetails(req.mediaType, req.id, json);
    case 'watchProviders':
      return parseWatchProviders(req.mediaType, req.id, json);
    case 'providersAndTrailer':
      return parseProvidersAndTrailer(req.mediaType, req.id, json);
    case 'negativeSearch':
      return parseSearch(req.mediaType, json);
  }
}

// ---- 一覧の照合（ID決め打ちをしない） ----

export type ResolveResult =
  | { readonly ok: true; readonly id: number }
  | { readonly ok: false; readonly reason: 'not_found' | 'ambiguous' };

/**
 * JP provider一覧から名称が厳密に`Netflix`のIDを1つだけ選ぶ。
 * 広告付きプラン等の別名は混ぜない。0件/複数件は更新停止の判断材料として返す。
 */
export function resolveNetflixProviderId(providers: readonly ProviderEntry[]): ResolveResult {
  const hits = providers.filter((p) => p.name.trim() === 'Netflix');
  const ids = [...new Set(hits.map((p) => p.id))];
  if (ids.length === 0) return { ok: false, reason: 'not_found' };
  if (ids.length > 1) return { ok: false, reason: 'ambiguous' };
  return { ok: true, id: ids[0] as number };
}

/**
 * JPの定額サービス許可リスト。名称は前後空白除去後の完全一致のみ（部分一致・大小無視はしない）。
 * 広告付きプラン・チャンネル追加型（例: `Netflix basic with Ads`、`Amazon Prime Video with Ads`、
 * `U-NEXT Amazon Channel`）は含めない。
 */
export const JP_FLATRATE_SERVICES: readonly { readonly key: string; readonly names: readonly string[] }[] = [
  { key: 'netflix', names: ['Netflix'] },
  { key: 'primeVideo', names: ['Amazon Prime Video', 'Prime Video'] },
  { key: 'unext', names: ['U-NEXT', 'U-Next', 'U NEXT', 'UNEXT'] },
  { key: 'hulu', names: ['Hulu'] },
  { key: 'abema', names: ['ABEMA', 'Abema', 'AbemaTV', 'ABEMA TV', 'ABEMA Premium', 'Abema Premium', 'ABEMAプレミアム'] },
];

/** 1サービスあたりに許すID数。超えたら曖昧としてそのサービスだけ省く（合計はMAX_DISCOVER_PROVIDERS以下）。 */
const MAX_IDS_PER_SERVICE = 2;

export type ResolveProvidersResult =
  | { readonly ok: true; readonly ids: readonly number[]; readonly services: readonly string[] }
  | { readonly ok: false; readonly reason: 'not_found' };

/**
 * JP provider一覧から許可リストのサービスIDを種類毎に解決する（追加リクエストなし）。
 * 未掲載・曖昧なサービスは省き（単社欠落可）、1社も解決できなければnot_found（閉じる）。
 */
export function resolveJpProviderIds(providers: readonly ProviderEntry[]): ResolveProvidersResult {
  const list: readonly unknown[] = Array.isArray(providers) ? providers : [];
  const valid = list.filter(
    (p): p is ProviderEntry =>
      p !== null && typeof p === 'object' && typeof (p as ProviderEntry).name === 'string' && isWorkId((p as ProviderEntry).id),
  );
  const ids: number[] = [];
  const services: string[] = [];
  for (const svc of JP_FLATRATE_SERVICES) {
    const hit = [...new Set(valid.filter((p) => svc.names.includes(p.name.trim())).map((p) => p.id))];
    if (hit.length === 0 || hit.length > MAX_IDS_PER_SERVICE || hit.some((id) => ids.includes(id))) continue;
    ids.push(...hit);
    services.push(svc.key);
  }
  if (ids.length === 0) return { ok: false, reason: 'not_found' };
  return { ok: true, ids, services };
}

/** 単社表示でNetflix 1社として束ねるプラン（IDと名称の組を完全一致で照合。未確認の別名は足さない）。 */
const NETFLIX_STANDARD_PLAN = { id: 8, names: ['Netflix'] } as const;
const NETFLIX_ADS_PLAN = { id: 1796, names: ['Netflix Standard with Ads', 'Netflix basic with Ads'] } as const;

/**
 * JP定額欄がNetflix通常プラン(8)と広告付きプラン(1796)の2つだけ（順不同・重複可）かを判定する。
 * 両プランが揃い、全項目のIDと名称が対応し、ID配列もその2つ以外を含まず、
 * allowedIds指定時は通常プランのIDを含むときだけtrue。
 */
function isNetflixPlanPair(
  wp: WatchProvidersJp,
  entries: readonly unknown[],
  allowedIds: readonly number[] | null | undefined,
): boolean {
  let standard = false;
  let ads = false;
  for (const e of entries) {
    if (e === null || typeof e !== 'object') return false;
    const { id, name } = e as { id?: unknown; name?: unknown };
    if (typeof name !== 'string') return false;
    if (id === NETFLIX_STANDARD_PLAN.id && (NETFLIX_STANDARD_PLAN.names as readonly string[]).includes(name)) standard = true;
    else if (id === NETFLIX_ADS_PLAN.id && (NETFLIX_ADS_PLAN.names as readonly string[]).includes(name)) ads = true;
    else return false;
  }
  if (!standard || !ads) return false;
  const listed = wp.jpFlatrateProviderIds;
  if (!Array.isArray(listed)) return false;
  if (listed.some((x) => x !== NETFLIX_STANDARD_PLAN.id && x !== NETFLIX_ADS_PLAN.id)) return false;
  if (!listed.includes(NETFLIX_STANDARD_PLAN.id) || !listed.includes(NETFLIX_ADS_PLAN.id)) return false;
  if (allowedIds != null && !allowedIds.includes(NETFLIX_STANDARD_PLAN.id)) return false;
  return (SOLE_JP_SERVICES as readonly string[]).includes('netflix');
}

/**
 * 作品別watchProvidersから「見放題は◯◯のみ」の1社を判定する。
 * JP定額欄の全項目（他社・名称不明を含む）でIDがちょうど1つ、その名称（全項目）が1社の許可名と完全一致、
 * かつallowedIds（元の種別のカタログproviderIds）指定時はそこに含まれるときだけキーを返す。
 * 例外としてNetflix通常(8)＋広告付き(1796)の2プランのみはNetflix 1社として扱う（isNetflixPlanPair）。
 * 空・不明・複数・不整合はnull（省略）。
 */
export function soleJpServiceFromWatchProviders(
  wp: WatchProvidersJp | null | undefined,
  allowedIds?: readonly number[] | null,
): SoleJpService | null {
  const entries = wp?.jpFlatrateProviders;
  if (!Array.isArray(entries) || entries.length === 0) return null;
  if (wp && isNetflixPlanPair(wp, entries, allowedIds)) return 'netflix' as SoleJpService;
  const ids = new Set(entries.map((e) => e?.id));
  if (ids.size !== 1) return null;
  const id = entries[0]?.id;
  if (!isWorkId(id)) return null;
  if (Array.isArray(wp?.jpFlatrateProviderIds) && wp.jpFlatrateProviderIds.some((x) => x !== id)) return null;
  let key: string | null = null;
  for (const e of entries) {
    if (typeof e.name !== 'string') return null;
    const hits = JP_FLATRATE_SERVICES.filter((s) => s.names.includes(e.name as string));
    if (hits.length !== 1) return null;
    const k = (hits[0] as (typeof JP_FLATRATE_SERVICES)[number]).key;
    if (key !== null && key !== k) return null;
    key = k;
  }
  if (key === null || !(SOLE_JP_SERVICES as readonly string[]).includes(key)) return null;
  if (allowedIds != null && !allowedIds.includes(id)) return null;
  return key as SoleJpService;
}

/**
 * 同じwatchProviders JP応答の定額欄を1項目ずつ検証し、対象サービスのキーを重複なしで返す（追加通信なし）。
 * 各項目は単社判定ヘルパーへ1項目だけの応答として渡して判定する（不明項目は無視するが、単社判定は別途nullのまま）。
 * 定額欄が配列でなければnull（未確認）。空配列は「対象なし」。
 */
export function jpServicesFromWatchProviders(
  wp: WatchProvidersJp | null | undefined,
  allowedIds?: readonly number[] | null,
): SoleJpService[] | null {
  const entries = wp?.jpFlatrateProviders;
  if (!wp || !Array.isArray(entries)) return null;
  const out: SoleJpService[] = [];
  for (const e of entries) {
    const id = (e as { id?: unknown } | null)?.id;
    if (!isWorkId(id)) continue;
    const one = { ...wp, jpFlatrateProviders: [e], jpFlatrateProviderIds: [id] } as WatchProvidersJp;
    const k = soleJpServiceFromWatchProviders(one, allowedIds);
    if (k !== null && !out.includes(k)) out.push(k);
  }
  return out;
}

/** 確認候補の名称（ja-JP一覧は`アニメーション`の想定。実API未検証）。 */
export const ANIMATION_GENRE_NAMES: readonly string[] = ['アニメーション', 'Animation'];

export function resolveAnimationGenreId(genres: readonly GenreEntry[]): ResolveResult {
  const ids = [...new Set(genres.filter((g) => ANIMATION_GENRE_NAMES.includes(g.name.trim())).map((g) => g.id))];
  if (ids.length === 0) return { ok: false, reason: 'not_found' };
  if (ids.length > 1) return { ok: false, reason: 'ambiguous' };
  return { ok: true, id: ids[0] as number };
}
