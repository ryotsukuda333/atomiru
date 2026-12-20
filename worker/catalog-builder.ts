// Discover結果から公開カタログ（本文JSONとKV metadata）を作る純粋な組立て。通信しない。
// 分類はdomainのclassifyJapaneseAnimeを再利用し、全枠を結合してから判定する。
import { classifyJapaneseAnime } from '../src/domain/classify';
import { makeWorkKey } from '../src/domain/key';
import { FRESH_MS, MAX_CATALOG_AGE_MS, toJstDate } from '../src/domain/time';
import {
  ALLOWED_IMAGE_BASE_URL,
  POSTER_SIZES,
  SCHEMA_VERSION,
  type Catalog,
  type ImageConfig,
  type MediaType,
  type PosterSize,
  type ProviderIds,
  type Work,
  type WorkKey,
} from '../src/domain/types';
import {
  MAX_CATALOG_BYTES,
  MAX_GENRE_IDS,
  INITIAL_MAX_ITEMS,
  MAX_ITEMS,
  MAX_OVERVIEW_CHARS,
  MAX_TITLE_CHARS,
  MAX_YEAR,
  MIN_YEAR,
  MAX_IMAGE_CONFIG_AGE_MS,
  isPosterPath,
  normalizeRating,
  parseCatalogJson,
  utf8ByteLength,
} from '../src/domain/validate';
import {
  MAX_KV_METADATA_BYTES,
  type CatalogKvMetadata,
  type DiscoverItem,
  type DiscoverPage,
  type TmdbConfiguration,
} from './types';

export type SlotName = 'movie' | 'tv' | 'animeMovie' | 'animeTv';

export const SLOT_MEDIA_TYPE: Readonly<Record<SlotName, MediaType>> = {
  movie: 'movie',
  tv: 'tv',
  animeMovie: 'movie',
  animeTv: 'tv',
};
const JP_ANIME_SLOTS: ReadonlySet<SlotName> = new Set(['animeMovie', 'animeTv']);

export interface SlotPages {
  readonly slot: SlotName;
  readonly pages: readonly DiscoverPage[];
}

export interface BuildCatalogInput {
  /** バッチ開始時刻（エポックms）。jobDateJstはこのJST日付と一致必須。 */
  readonly sourceFetchedAt: number;
  readonly publishPreparedAt: number;
  readonly jobDateJst: string;
  readonly providerIds: ProviderIds;
  readonly animationGenreId: number;
  readonly imageConfig: ImageConfig | null;
  readonly slots: readonly SlotPages[];
  /** 既定 INITIAL_MAX_ITEMS(200)。MAX_ITEMSを超えない。 */
  readonly maxItems?: number;
}

export interface ExclusionCounts {
  readonly duplicate: number;
  readonly adult: number;
  readonly unknownAnimation: number;
  readonly invalid: number;
  readonly overItemLimit: number;
  readonly overByteLimit: number;
}

export type BuildCatalogResult =
  | {
      readonly ok: true;
      readonly catalog: Catalog;
      /** KVへ書く本文そのもの。metadata.byteLengthはこのUTF-8長。 */
      readonly body: string;
      readonly metadata: CatalogKvMetadata;
      readonly excluded: ExclusionCounts;
    }
  | { readonly ok: false; readonly reason: 'empty' | 'invalid_input' | 'invalid_output'; readonly detail: string; readonly excluded?: ExclusionCounts };

// validate.tsと同じ禁止文字（検査に合わない作品は切り詰めず丸ごと除外）。
// eslint-disable-next-line no-control-regex
const TITLE_FORBIDDEN = /[\u0000-\u001F\u007F-\u009F]/u;
// eslint-disable-next-line no-control-regex
const OVERVIEW_FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u;
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;
const DATE_YEAR = /^(\d{4})-\d{2}-\d{2}$/;

function textOk(s: string, max: number, forbidden: RegExp): boolean {
  return [...s].length <= max && !LONE_SURROGATE.test(s) && !forbidden.test(s);
}

function toYear(date: string | null): number | null {
  if (date === null) return null;
  const m = DATE_YEAR.exec(date);
  if (!m) return null;
  const y = Number(m[1]);
  return y >= MIN_YEAR && y <= MAX_YEAR ? y : null;
}

/** 日本語がなければ原題、どちらもなければ空（表示側で「作品名未登録」）。 */
function pickTitle(item: DiscoverItem): string {
  if (item.title !== null && item.title.trim() !== '') return item.title;
  if (item.originalTitle !== null && item.originalTitle.trim() !== '') return item.originalTitle;
  return '';
}

function compareKeys(a: { mediaType: MediaType; id: number }, b: { mediaType: MediaType; id: number }): number {
  if (a.mediaType !== b.mediaType) return a.mediaType < b.mediaType ? -1 : 1;
  return a.id - b.id;
}

interface Merged {
  readonly item: DiscoverItem;
  /** 全出現のgenre IDの和集合（最初の出現順）。JP枠のAnimation根拠を捨てない。 */
  readonly genreIds: number[];
  /** どれか1つでもadult=trueなら除外。 */
  adult: boolean;
  fromJpAnimeSlot: boolean;
  originCountries: readonly string[] | null;
  conflict: boolean;
}

function sameCountries(a: readonly string[], b: readonly string[]): boolean {
  const sa = [...a].sort().join(',');
  const sb = [...b].sort().join(',');
  return sa === sb;
}

/**
 * configurationから画像設定を作る。secure_base_urlが許可ホスト/パスと完全一致し、
 * 希望サイズが一覧と列挙の両方にある場合だけ。それ以外はnull（ポスター非表示）。
 */
export function toImageConfig(
  config: TmdbConfiguration,
  fetchedAtMs: number,
  preferred: readonly PosterSize[] = ['w342', 'w500', 'w185'],
): ImageConfig | null {
  if (config.secureBaseUrl !== ALLOWED_IMAGE_BASE_URL) return null;
  const size = preferred.find(
    (s) => (POSTER_SIZES as readonly string[]).includes(s) && config.posterSizes.includes(s),
  );
  if (size === undefined || !Number.isFinite(fetchedAtMs)) return null;
  return {
    secureBaseUrl: ALLOWED_IMAGE_BASE_URL,
    posterSize: size,
    fetchedAt: new Date(fetchedAtMs).toISOString(),
    expiresAt: new Date(fetchedAtMs + MAX_IMAGE_CONFIG_AGE_MS).toISOString(),
  };
}

/**
 * 長期DBの期限前更新用: 同じ作品の新しい詳細を初回と同じ規則で1作品に正規化する。
 * 出自枠は不明なので保存済みの日本アニメ判定を出自として使い、判定不能なら保存値を保つ。
 * 種類・ID不一致・adult・不正文字・genre数超過はnull（更新しない）。
 */
export function normalizeRefreshedWork(item: DiscoverItem, prev: Work, animationGenreId: number): Work | null {
  if (item.mediaType !== prev.mediaType || item.id !== prev.id || item.adult) return null;
  const genreIds = [...new Set(item.genreIds)];
  if (genreIds.length > MAX_GENRE_IDS) return null;
  let anime: boolean | null = null;
  try {
    anime = classifyJapaneseAnime(
      { genreIds, originCountries: item.originCountries, fromJapaneseAnimeSlot: prev.isJapaneseAnime },
      { animationGenreId },
    );
  } catch {
    anime = null;
  }
  const title = pickTitle(item);
  const overview = item.overview ?? '';
  if (!textOk(title, MAX_TITLE_CHARS, TITLE_FORBIDDEN) || !textOk(overview, MAX_OVERVIEW_CHARS, OVERVIEW_FORBIDDEN)) return null;
  return {
    key: makeWorkKey(item.mediaType, item.id),
    id: item.id,
    mediaType: item.mediaType,
    title,
    overview,
    posterPath: isPosterPath(item.posterPath) ? item.posterPath : null,
    year: toYear(item.date),
    genreIds,
    isJapaneseAnime: anime ?? prev.isJapaneseAnime,
    ...normalizeRating(item.voteAverage, item.voteCount),
  };
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function buildCatalog(input: BuildCatalogInput): Promise<BuildCatalogResult> {
  const { sourceFetchedAt, publishPreparedAt, jobDateJst } = input;
  if (!Number.isFinite(sourceFetchedAt) || !Number.isFinite(publishPreparedAt) || publishPreparedAt < sourceFetchedAt) {
    return { ok: false, reason: 'invalid_input', detail: 'invalid timestamps' };
  }
  if (toJstDate(sourceFetchedAt) !== jobDateJst) {
    return { ok: false, reason: 'invalid_input', detail: 'jobDateJst must equal JST date of sourceFetchedAt' };
  }
  const expiresAtMs = sourceFetchedAt + MAX_CATALOG_AGE_MS;
  if (publishPreparedAt > expiresAtMs) {
    return { ok: false, reason: 'invalid_input', detail: 'publishPreparedAt is after expiresAt' };
  }

  const counts = { duplicate: 0, adult: 0, unknownAnimation: 0, invalid: 0, overItemLimit: 0, overByteLimit: 0 };

  // 1) 全枠を結合しkeyで重複除去（最初の出現の本文を採用。出自・国籍・genre・adultは全出現から統合）。
  //    genre IDのmovie/tv差異は後続coordinatorがgenre一覧で照合し、違えば停止する。
  const merged = new Map<WorkKey, Merged>();
  for (const { slot, pages } of input.slots) {
    const mt = SLOT_MEDIA_TYPE[slot];
    if (mt === undefined) return { ok: false, reason: 'invalid_input', detail: `unknown slot ${String(slot)}` };
    const fromJp = JP_ANIME_SLOTS.has(slot);
    for (const page of pages) {
      if (page.mediaType !== mt) return { ok: false, reason: 'invalid_input', detail: `slot ${slot} has ${page.mediaType} page` };
      for (const item of page.results) {
        if (item.mediaType !== mt) return { ok: false, reason: 'invalid_input', detail: `slot ${slot} has ${item.mediaType} item` };
        const key = makeWorkKey(item.mediaType, item.id);
        const prev = merged.get(key);
        if (prev === undefined) {
          merged.set(key, {
            item,
            genreIds: [...new Set(item.genreIds)],
            adult: item.adult,
            fromJpAnimeSlot: fromJp,
            originCountries: item.originCountries,
            conflict: false,
          });
          continue;
        }
        counts.duplicate++;
        prev.fromJpAnimeSlot ||= fromJp;
        prev.adult ||= item.adult;
        for (const g of item.genreIds) if (!prev.genreIds.includes(g)) prev.genreIds.push(g);
        if (item.originCountries !== null) {
          if (prev.originCountries === null) prev.originCountries = item.originCountries;
          else if (!sameCountries(prev.originCountries, item.originCountries)) prev.conflict = true;
        }
      }
    }
  }

  // 2) 分類・正規化。判定不能・不正な作品は丸ごと除外。
  const candidates: Work[] = [];
  for (const [key, m] of merged) {
    const { item } = m;
    if (m.adult) {
      counts.adult++;
      continue;
    }
    const genreIds = [...m.genreIds];
    if (genreIds.length > MAX_GENRE_IDS) {
      counts.invalid++;
      continue;
    }
    const anime = m.conflict
      ? null
      : classifyJapaneseAnime(
          { genreIds, originCountries: m.originCountries, fromJapaneseAnimeSlot: m.fromJpAnimeSlot },
          { animationGenreId: input.animationGenreId },
        );
    if (anime === null) {
      counts.unknownAnimation++;
      continue;
    }
    const title = pickTitle(item);
    const overview = item.overview ?? '';
    if (!textOk(title, MAX_TITLE_CHARS, TITLE_FORBIDDEN) || !textOk(overview, MAX_OVERVIEW_CHARS, OVERVIEW_FORBIDDEN)) {
      counts.invalid++;
      continue;
    }
    candidates.push({
      key,
      id: item.id,
      mediaType: item.mediaType,
      title,
      overview,
      posterPath: isPosterPath(item.posterPath) ? item.posterPath : null,
      year: toYear(item.date),
      genreIds,
      isJapaneseAnime: anime,
      ...normalizeRating(item.voteAverage, item.voteCount),
    });
  }
  candidates.sort(compareKeys);

  // 3) key順に詰める。件数上限・全体UTF-8 1MiBを越える作品は丸ごと除外。
  const envelope = {
    schemaVersion: SCHEMA_VERSION,
    version: 'x'.repeat(64), // 最長versionで見積もる（実versionは短いか同じ）
    jobDateJst,
    region: 'JP' as const,
    language: 'ja-JP' as const,
    providerIds: input.providerIds,
    sourceFetchedAt: new Date(sourceFetchedAt).toISOString(),
    publishPreparedAt: new Date(publishPreparedAt).toISOString(),
    freshUntil: new Date(sourceFetchedAt + FRESH_MS).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString(),
    imageConfig: input.imageConfig,
    items: [] as Work[],
  };
  let bytes = utf8ByteLength(JSON.stringify(envelope));
  const items: Work[] = [];
  for (const w of candidates) {
    if (items.length >= Math.min(input.maxItems ?? INITIAL_MAX_ITEMS, MAX_ITEMS)) {
      counts.overItemLimit++;
      continue;
    }
    const add = utf8ByteLength(JSON.stringify(w)) + (items.length > 0 ? 1 : 0);
    if (bytes + add > MAX_CATALOG_BYTES) {
      counts.overByteLimit++;
      continue;
    }
    bytes += add;
    items.push(w);
  }
  if (items.length === 0) return { ok: false, reason: 'empty', detail: 'no publishable items', excluded: counts };

  // 4) version = jobDate + 内容ハッシュ。本文とmetadataを同じ値から作る。
  const { version: _placeholder, ...withoutVersion } = { ...envelope, items };
  const hash = await sha256Hex(JSON.stringify(withoutVersion));
  const version = `jp-${jobDateJst}-${hash.slice(0, 32)}`;
  const catalog: Catalog = { ...envelope, version, items };
  const body = JSON.stringify(catalog);

  // 5) 公開前の最終確認：受取側と同じ検証に通り、metadataと本文が一致すること。
  const check = parseCatalogJson(body);
  if (!check.ok) return { ok: false, reason: 'invalid_output', detail: check.errors.join('; '), excluded: counts };
  const byteLength = utf8ByteLength(body);
  const metadata: CatalogKvMetadata = {
    schemaVersion: SCHEMA_VERSION,
    version: catalog.version,
    jobDateJst: catalog.jobDateJst,
    region: catalog.region,
    sourceFetchedAt: catalog.sourceFetchedAt,
    freshUntil: catalog.freshUntil,
    expiresAt: catalog.expiresAt,
    byteLength,
  };
  if (utf8ByteLength(JSON.stringify(metadata)) > MAX_KV_METADATA_BYTES || byteLength > MAX_CATALOG_BYTES) {
    return { ok: false, reason: 'invalid_output', detail: 'metadata or body exceeds limit', excluded: counts };
  }
  return { ok: true, catalog: check.catalog, body, metadata, excluded: counts };
}
