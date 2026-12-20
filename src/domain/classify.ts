// 日本アニメ判定。ジャンルIDは呼出側がgenre一覧で確認した値を渡す（16等の定数を検証済みとして内蔵しない）。

export interface AnimeClassificationInput {
  readonly genreIds: readonly number[];
  /**
   * 応答のorigin_country。undefined/null/空配列は「国籍不明」。
   * 1件以上あれば明示された国籍として扱う。
   */
  readonly originCountries?: readonly string[] | null | undefined;
  /** その日のJPアニメ取得枠（Animation AND origin_country=JP）に同じkeyがあったか。 */
  readonly fromJapaneseAnimeSlot: boolean;
}

export interface AnimeClassificationOptions {
  /** genre一覧で照合済みのAnimationジャンルID。 */
  readonly animationGenreId: number;
}

/**
 * true=日本アニメ、false=日本アニメではない、null=判定不能（公開候補から除外）。
 * 原語・吹替・配信地域は判定に使わない。
 */
export function classifyJapaneseAnime(
  input: AnimeClassificationInput,
  options: AnimeClassificationOptions,
): boolean | null {
  const { animationGenreId } = options;
  if (!Number.isSafeInteger(animationGenreId) || animationGenreId <= 0) {
    throw new RangeError('animationGenreId must be a positive safe integer');
  }
  if (!input.genreIds.includes(animationGenreId)) return false;

  const countries = Array.isArray(input.originCountries) ? input.originCountries : null;
  const known = countries !== null && countries.length > 0;
  if (!known) {
    // 国籍不明: JP枠に出自があれば日本アニメ、無ければ断定しない。
    return input.fromJapaneseAnimeSlot ? true : null;
  }
  const hasJp = countries.includes('JP');
  if (input.fromJapaneseAnimeSlot && !hasJp) return null; // JP枠と明示国籍が矛盾
  return hasJp;
}
