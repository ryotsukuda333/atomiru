// 公開カタログの検証（unknown→Catalog）。純関数。本文はテキストとして扱い、HTML解釈・補完・切詰めはしない。
import { isMediaType, isWorkId } from './key';
import { MAX_CATALOG_AGE_MS, FRESH_MS, isIsoDate, parseIsoDateTime, toJstDate } from './time';
import {
  ALLOWED_IMAGE_BASE_URL,
  MAX_VOTE_COUNT,
  POSTER_SIZES,
  SCHEMA_VERSION,
  SOLE_JP_SERVICES,
  type SoleJpService,
  type Catalog,
  type ImageConfig,
  type PosterSize,
  type ProviderIds,
  type Work,
  type WorkKey,
} from './types';

/** 受理する作品数の上限（追加読込み後の累積カタログを含む）。 */
export const MAX_ITEMS = 1000;
/** 通常の初回バッチ（10ページ）で公開する上限。 */
export const INITIAL_MAX_ITEMS = 200;
export const MAX_CATALOG_BYTES = 1024 * 1024;
export const MAX_TITLE_CHARS = 300;
export const MAX_OVERVIEW_CHARS = 4000;
export const MAX_GENRE_IDS = 20;
export const MAX_PROVIDER_IDS = 10;
export const MAX_VERSION_CHARS = 64;
export const MAX_IMAGE_CONFIG_AGE_MS = 150 * 24 * 60 * 60 * 1000;
export const MIN_YEAR = 1800;
export const MAX_YEAR = 2999;
const MAX_ERRORS = 20;

/** 単一ファイル名のルート相対パスのみ（スキーム・host・..・query・fragment・%・制御文字は不可）。 */
const POSTER_PATH_PATTERN = /^\/[A-Za-z0-9_-]{1,100}\.(?:jpg|jpeg|png|webp)$/;
const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
// 孤立サロゲート（UTF-8にできない）。u指定ではペアは1コードポイントとなり一致しない。
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;
// eslint-disable-next-line no-control-regex
const TITLE_FORBIDDEN = /[\u0000-\u001F\u007F-\u009F]/u;
// eslint-disable-next-line no-control-regex
const OVERVIEW_FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u;

const CATALOG_FIELDS = [
  'schemaVersion', 'version', 'jobDateJst', 'region', 'language', 'providerIds',
  'sourceFetchedAt', 'publishPreparedAt', 'freshUntil', 'expiresAt', 'imageConfig', 'items',
] as const;
const WORK_FIELDS = [
  'key', 'id', 'mediaType', 'title', 'overview', 'posterPath', 'year', 'genreIds', 'isJapaneseAnime',
] as const;
const WORK_OPTIONAL_FIELDS = ['voteAverage', 'voteCount', 'soleJpService', 'youtubeTrailerId'] as const;

/** YouTube動画キー（厳密にASCII英数字・`_`・`-`の11文字。URL・前後空白は不可）。 */
export function isYoutubeTrailerId(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{11}$/.test(v);
}

/** 既知の配信サービス識別子か（未知値・大文字違い・非文字列は不可）。 */
export function isSoleJpService(v: unknown): v is SoleJpService {
  return typeof v === 'string' && (SOLE_JP_SERVICES as readonly string[]).includes(v);
}
const IMAGE_FIELDS = ['secureBaseUrl', 'posterSize', 'fetchedAt', 'expiresAt'] as const;
const PROVIDER_FIELDS = ['movie', 'tv'] as const;

export type CatalogValidationResult =
  | { readonly ok: true; readonly catalog: Catalog; readonly byteLength: number }
  | { readonly ok: false; readonly errors: readonly string[] };

class Fail extends Error {}

class Ctx {
  readonly errors: string[] = [];
  add(path: string, message: string): void {
    this.errors.push(`${path}: ${message}`);
    if (this.errors.length >= MAX_ERRORS) throw new Fail();
  }
}

type Plain = Record<string, unknown>;

function isPlainObject(v: unknown): v is Plain {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** 許可フィールドちょうどを持つplain objectか。未知フィールド・__proto__等を拒否。 */
function checkShape(
  ctx: Ctx,
  path: string,
  v: unknown,
  fields: readonly string[],
  optional: readonly string[] = [],
): v is Plain {
  if (!isPlainObject(v)) {
    ctx.add(path, 'must be a plain object');
    return false;
  }
  let ok = true;
  const allowed = new Set([...fields, ...optional]);
  for (const k of Reflect.ownKeys(v)) {
    if (typeof k !== 'string' || !allowed.has(k)) {
      ctx.add(path, `unknown field ${String(k)}`);
      ok = false;
    }
  }
  for (const f of fields) {
    if (!Object.prototype.hasOwnProperty.call(v, f)) {
      ctx.add(path, `missing field ${f}`);
      ok = false;
    }
  }
  return ok;
}

function charCount(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

function checkText(ctx: Ctx, path: string, v: unknown, max: number, forbidden: RegExp): v is string {
  if (typeof v !== 'string') {
    ctx.add(path, 'must be a string');
    return false;
  }
  // 文字数判定の前に明らかな巨大文字列を弾く（UTF-16長 >= コードポイント数）。
  if (v.length > max * 2 || charCount(v) > max) {
    ctx.add(path, `must be at most ${max} characters`);
    return false;
  }
  if (LONE_SURROGATE.test(v)) {
    ctx.add(path, 'contains invalid unicode');
    return false;
  }
  if (forbidden.test(v)) {
    ctx.add(path, 'contains control characters');
    return false;
  }
  return true;
}

function checkIdArray(ctx: Ctx, path: string, v: unknown, max: number, nonEmpty: boolean): number[] | null {
  if (!Array.isArray(v)) {
    ctx.add(path, 'must be an array');
    return null;
  }
  if (v.length > max || (nonEmpty && v.length === 0)) {
    ctx.add(path, `must have ${nonEmpty ? 1 : 0}..${max} entries`);
    return null;
  }
  const out: number[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < v.length; i++) {
    const x: unknown = v[i];
    if (!isWorkId(x)) {
      ctx.add(`${path}[${i}]`, 'must be a positive safe integer');
      return null;
    }
    if (seen.has(x)) {
      ctx.add(`${path}[${i}]`, 'duplicate');
      return null;
    }
    seen.add(x);
    out.push(x);
  }
  return out;
}

export function isPosterPath(v: unknown): v is string {
  return typeof v === 'string' && POSTER_PATH_PATTERN.test(v);
}

function isPosterSize(v: unknown): v is PosterSize {
  return typeof v === 'string' && (POSTER_SIZES as readonly string[]).includes(v);
}

function validateImageConfig(ctx: Ctx, v: unknown): ImageConfig | null | undefined {
  if (v === null) return null;
  const path = 'imageConfig';
  if (!checkShape(ctx, path, v, IMAGE_FIELDS)) return undefined;
  let ok = true;
  if (v['secureBaseUrl'] !== ALLOWED_IMAGE_BASE_URL) {
    ctx.add(`${path}.secureBaseUrl`, `must be exactly ${ALLOWED_IMAGE_BASE_URL}`);
    ok = false;
  }
  if (!isPosterSize(v['posterSize'])) {
    ctx.add(`${path}.posterSize`, 'unsupported size');
    ok = false;
  }
  const fetched = parseIsoDateTime(v['fetchedAt']);
  const expires = parseIsoDateTime(v['expiresAt']);
  if (fetched === null) ctx.add(`${path}.fetchedAt`, 'must be an ISO date-time with offset');
  if (expires === null) ctx.add(`${path}.expiresAt`, 'must be an ISO date-time with offset');
  if (fetched === null || expires === null) return undefined;
  if (expires < fetched || expires - fetched > MAX_IMAGE_CONFIG_AGE_MS) {
    ctx.add(path, 'expiresAt must be within 150 days after fetchedAt');
    ok = false;
  }
  if (!ok) return undefined;
  return {
    secureBaseUrl: ALLOWED_IMAGE_BASE_URL,
    posterSize: v['posterSize'] as PosterSize,
    fetchedAt: v['fetchedAt'] as string,
    expiresAt: v['expiresAt'] as string,
  };
}

function validateWork(ctx: Ctx, path: string, v: unknown): Work | null {
  if (!checkShape(ctx, path, v, WORK_FIELDS, WORK_OPTIONAL_FIELDS)) return null;
  const before = ctx.errors.length;
  const { key, id, mediaType, title, overview, posterPath, year, genreIds, isJapaneseAnime } = v;
  if (!isMediaType(mediaType)) ctx.add(`${path}.mediaType`, 'must be movie or tv');
  if (!isWorkId(id)) ctx.add(`${path}.id`, 'must be a positive safe integer');
  if (typeof key !== 'string' || !isMediaType(mediaType) || !isWorkId(id) || key !== `${mediaType}:${id}`) {
    ctx.add(`${path}.key`, 'must equal `${mediaType}:${id}`');
  }
  checkText(ctx, `${path}.title`, title, MAX_TITLE_CHARS, TITLE_FORBIDDEN);
  checkText(ctx, `${path}.overview`, overview, MAX_OVERVIEW_CHARS, OVERVIEW_FORBIDDEN);
  if (posterPath !== null && !isPosterPath(posterPath)) {
    ctx.add(`${path}.posterPath`, 'must be null or a single root-relative image file name');
  }
  if (year !== null && !(Number.isSafeInteger(year) && (year as number) >= MIN_YEAR && (year as number) <= MAX_YEAR)) {
    ctx.add(`${path}.year`, `must be null or an integer ${MIN_YEAR}..${MAX_YEAR}`);
  }
  const genres = checkIdArray(ctx, `${path}.genreIds`, genreIds, MAX_GENRE_IDS, false);
  if (typeof isJapaneseAnime !== 'boolean') ctx.add(`${path}.isJapaneseAnime`, 'must be boolean');
  const hasAvg = Object.prototype.hasOwnProperty.call(v, 'voteAverage');
  const hasCount = Object.prototype.hasOwnProperty.call(v, 'voteCount');
  if (hasAvg !== hasCount) ctx.add(path, 'voteAverage and voteCount must appear together');
  if (hasAvg && !isVoteAverage(v['voteAverage'])) ctx.add(`${path}.voteAverage`, 'must be a number 0..10 with at most 1 decimal');
  if (hasCount && !isVoteCount(v['voteCount'])) ctx.add(`${path}.voteCount`, `must be an integer 1..${MAX_VOTE_COUNT}`);
  const hasSole = Object.prototype.hasOwnProperty.call(v, 'soleJpService');
  if (hasSole && !isSoleJpService(v['soleJpService'])) ctx.add(`${path}.soleJpService`, `must be one of ${SOLE_JP_SERVICES.join(', ')}`);
  const hasTrailer = Object.prototype.hasOwnProperty.call(v, 'youtubeTrailerId');
  if (hasTrailer && !isYoutubeTrailerId(v['youtubeTrailerId'])) ctx.add(`${path}.youtubeTrailerId`, 'must be an 11-character YouTube video id');
  if (ctx.errors.length !== before || genres === null) return null;
  const rating = hasAvg && hasCount ? { voteAverage: v['voteAverage'] as number, voteCount: v['voteCount'] as number } : {};
  const sole = hasSole ? { soleJpService: v['soleJpService'] as SoleJpService } : {};
  const trailer = hasTrailer ? { youtubeTrailerId: v['youtubeTrailerId'] as string } : {};
  return {
    key: key as WorkKey,
    id: id as number,
    mediaType: mediaType as Work['mediaType'],
    title: title as string,
    overview: overview as string,
    posterPath: posterPath as string | null,
    year: year as number | null,
    genreIds: genres,
    isJapaneseAnime: isJapaneseAnime as boolean,
    ...rating,
    ...sole,
    ...trailer,
  };
}

/** 0〜10・小数1桁以内の有限数。 */
export function isVoteAverage(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 10 && Math.round(v * 10) / 10 === v;
}

/** 1以上の整数件数。 */
export function isVoteCount(v: unknown): v is number {
  return Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= MAX_VOTE_COUNT;
}

/** 上流の生の値から公開用の評価を作る。欠落・不正・0件はundefined（省略）。 */
export function normalizeRating(
  average: unknown,
  count: unknown,
): { readonly voteAverage: number; readonly voteCount: number } | undefined {
  if (typeof average !== 'number' || !Number.isFinite(average) || average < 0 || average > 10) return undefined;
  if (!isVoteCount(count)) return undefined;
  const voteAverage = Math.round(average * 10) / 10;
  return isVoteAverage(voteAverage) ? { voteAverage, voteCount: count } : undefined;
}

function validateInner(input: unknown, ctx: Ctx): Catalog | null {
  if (!checkShape(ctx, '$', input, CATALOG_FIELDS)) return null;
  const v = input;

  if (v['schemaVersion'] !== SCHEMA_VERSION) ctx.add('schemaVersion', `must be ${SCHEMA_VERSION}`);
  const version = v['version'];
  if (typeof version !== 'string' || version.length > MAX_VERSION_CHARS || !VERSION_PATTERN.test(version)) {
    ctx.add('version', 'invalid version string');
  }
  if (!isIsoDate(v['jobDateJst'])) ctx.add('jobDateJst', 'must be YYYY-MM-DD');
  if (v['region'] !== 'JP') ctx.add('region', 'must be JP');
  if (v['language'] !== 'ja-JP') ctx.add('language', 'must be ja-JP');

  let providerIds: ProviderIds | null = null;
  if (checkShape(ctx, 'providerIds', v['providerIds'], PROVIDER_FIELDS)) {
    const p = v['providerIds'] as Plain;
    const movie = checkIdArray(ctx, 'providerIds.movie', p['movie'], MAX_PROVIDER_IDS, true);
    const tv = checkIdArray(ctx, 'providerIds.tv', p['tv'], MAX_PROVIDER_IDS, true);
    if (movie && tv) providerIds = { movie, tv };
  }

  const times: Record<string, number | null> = {};
  for (const f of ['sourceFetchedAt', 'publishPreparedAt', 'freshUntil', 'expiresAt'] as const) {
    times[f] = parseIsoDateTime(v[f]);
    if (times[f] === null) ctx.add(f, 'must be an ISO date-time with offset');
  }
  const { sourceFetchedAt: src, publishPreparedAt: prep, freshUntil: fresh, expiresAt: exp } = times;
  if (src != null && prep != null && fresh != null && exp != null) {
    if (!(src <= fresh && fresh <= exp)) ctx.add('$', 'requires sourceFetchedAt <= freshUntil <= expiresAt');
    if (!(src <= prep && prep <= exp)) ctx.add('$', 'requires sourceFetchedAt <= publishPreparedAt <= expiresAt');
    if (fresh - src > FRESH_MS) ctx.add('freshUntil', 'must be within 24h of sourceFetchedAt');
    if (exp - src > MAX_CATALOG_AGE_MS) ctx.add('expiresAt', 'must be within 72h of sourceFetchedAt');
    if (isIsoDate(v['jobDateJst']) && toJstDate(src) !== v['jobDateJst']) {
      ctx.add('jobDateJst', 'must match the JST date of sourceFetchedAt');
    }
  }

  const imageConfig = validateImageConfig(ctx, v['imageConfig']);

  const rawItems = v['items'];
  const items: Work[] = [];
  if (!Array.isArray(rawItems)) {
    ctx.add('items', 'must be an array');
  } else if (rawItems.length > MAX_ITEMS) {
    ctx.add('items', `must have at most ${MAX_ITEMS} entries`);
  } else {
    const keys = new Set<string>();
    for (let i = 0; i < rawItems.length; i++) {
      const w = validateWork(ctx, `items[${i}]`, rawItems[i]);
      if (!w) continue;
      if (keys.has(w.key)) {
        ctx.add(`items[${i}].key`, `duplicate key ${w.key}`);
        continue;
      }
      keys.add(w.key);
      items.push(w);
    }
  }

  if (ctx.errors.length > 0 || providerIds === null || imageConfig === undefined) return null;
  return {
    schemaVersion: SCHEMA_VERSION,
    version: version as string,
    jobDateJst: v['jobDateJst'] as string,
    region: 'JP',
    language: 'ja-JP',
    providerIds,
    sourceFetchedAt: v['sourceFetchedAt'] as string,
    publishPreparedAt: v['publishPreparedAt'] as string,
    freshUntil: v['freshUntil'] as string,
    expiresAt: v['expiresAt'] as string,
    imageConfig,
    items,
  };
}

export function utf8ByteLength(s: string): number {
  return new TextEncoder().encode(s).byteLength;
}

/**
 * unknownを公開カタログとして検証する純関数。成功時は許可フィールドだけの新しいオブジェクトを返す。
 * 鮮度（期限切れか）は判定しない。getFreshnessで別途判定する。
 */
export function validateCatalog(input: unknown): CatalogValidationResult {
  const ctx = new Ctx();
  let catalog: Catalog | null = null;
  try {
    catalog = validateInner(input, ctx);
  } catch (e) {
    if (!(e instanceof Fail)) throw e;
  }
  if (!catalog) return { ok: false, errors: ctx.errors.length ? ctx.errors : ['$: invalid catalog'] };
  const byteLength = utf8ByteLength(JSON.stringify(catalog));
  if (byteLength > MAX_CATALOG_BYTES) {
    return { ok: false, errors: [`$: catalog is ${byteLength} bytes (max ${MAX_CATALOG_BYTES})`] };
  }
  return { ok: true, catalog, byteLength };
}

/** JSON文字列から検証する。解析前にUTF-8長を確認し、JSONはデータとしてだけ解釈する。 */
export function parseCatalogJson(text: string): CatalogValidationResult {
  if (typeof text !== 'string') return { ok: false, errors: ['$: must be a string'] };
  if (text.length > MAX_CATALOG_BYTES || utf8ByteLength(text) > MAX_CATALOG_BYTES) {
    return { ok: false, errors: [`$: text exceeds ${MAX_CATALOG_BYTES} bytes`] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, errors: ['$: invalid JSON'] };
  }
  return validateCatalog(parsed);
}

/** 検証済み設定と単一ファイル名からポスターURLを組む。条件を満たさなければnull（任意URLは作らない）。 */
export function buildPosterUrl(imageConfig: ImageConfig | null, posterPath: string | null): string | null {
  if (imageConfig === null || posterPath === null) return null;
  if (imageConfig.secureBaseUrl !== ALLOWED_IMAGE_BASE_URL) return null;
  if (!isPosterSize(imageConfig.posterSize) || !isPosterPath(posterPath)) return null;
  return `${ALLOWED_IMAGE_BASE_URL}${imageConfig.posterSize}${posterPath}`;
}
