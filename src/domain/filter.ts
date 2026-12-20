import { mediaTypeOfKey } from './key';
import type { Filter, MediaType, WorkKey } from './types';

/** TMDBジャンルID: ドラマ。 */
export const DRAMA_GENRE_ID = 18;
/** TMDBジャンルID: アニメーション。 */
export const ANIMATION_GENRE_ID = 16;
/**
 * ドラマ/アニメーション判定に使うID。架空デモのID（900000000台・実IDと衝突しない）も同じ意味で扱う。
 * demo/catalog.tsのDEMO_GENRE_IDSと一致すること（循環importを避けて値で持つ。テストで照合）。
 */
export const DRAMA_GENRE_IDS: readonly number[] = [DRAMA_GENRE_ID, 900_000_018];
export const ANIMATION_GENRE_IDS: readonly number[] = [ANIMATION_GENRE_ID, 900_000_016];

export interface FilterableItem {
  readonly key: WorkKey;
  /** 棚でメタデータが無い/不明ならnull/undefined → allと映画フィルターにだけ出る（アニメ・ドラマには出ない）。 */
  readonly isJapaneseAnime?: boolean | null | undefined;
  /** ジャンル不明ならnull/undefined → ドラマに含めない。 */
  readonly genreIds?: readonly number[] | null | undefined;
}

/**
 * ドラマ扱い: tvかつgenreIdsに18を含み16を含まない非アニメだけ。
 * TV全般をドラマとは呼ばない（内部filterは'tv'のまま）。
 */
export function isDrama(item: FilterableItem): boolean {
  return isDramaMeta(mediaTypeOfKey(item.key), item.isJapaneseAnime, item.genreIds);
}

/** isDramaの部品版（表示ラベル用）。 */
export function isDramaMeta(
  mediaType: MediaType,
  isJapaneseAnime: boolean | null | undefined,
  genreIds: readonly number[] | null | undefined,
): boolean {
  if (mediaType !== 'tv' || isJapaneseAnime !== false) return false;
  if (!Array.isArray(genreIds)) return false;
  return genreIds.some((g) => DRAMA_GENRE_IDS.includes(g)) && !genreIds.some((g) => ANIMATION_GENRE_IDS.includes(g));
}

/** 日本アニメ映画はmovieとanimeの両方に一致する。'tv'（表示名ドラマ）はドラマ該当作品だけ。 */
export function matchesFilter(item: FilterableItem, filter: Filter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'movie':
      return mediaTypeOfKey(item.key) === 'movie';
    case 'tv':
      return isDrama(item);
    case 'anime':
      return item.isJapaneseAnime === true;
  }
}

/** フィルター適用。keyで重複除去し、元の順序を保つ。 */
export function applyFilter<T extends FilterableItem>(items: readonly T[], filter: Filter): T[] {
  const seen = new Set<WorkKey>();
  const out: T[] = [];
  for (const item of items) {
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    if (matchesFilter(item, filter)) out.push(item);
  }
  return out;
}
