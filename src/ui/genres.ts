// ジャンル絞り込み（表示専用・端末内のみ）。Work.genreIdsだけを使い、保存・バックアップには書かない。
import { DEMO_GENRE_IDS } from '../demo/catalog';
import type { Filter, Work } from '../domain/index';
import { ANIMATION_GENRE_ID, matchesFilter } from '../domain/filter';
import { B_MOVIE_GENRE_ID } from '../catalog-client/library';

/** B級映画（端末専用の仮想ジャンル。映画・すべてでだけ選べる）。 */
export const B_MOVIE_GENRE_LABEL = 'B級映画';

/** ジャンル指定なし。 */
export const NO_GENRE = '';
export const NO_GENRE_LABEL = 'ジャンル指定なし';

/**
 * ジャンルの表示名（同じ表示名のIDは1つの選択肢にまとめる）。
 * Animation(16)は既存の「アニメ」種類フィルター（日本アニメ判定）と重複するため選択肢・タグに出さない。
 */
const GENRE_NAMES: ReadonlyMap<number, string> = new Map([
  [28, 'アクション'],
  [12, 'アドベンチャー'],
  [10759, 'アクション・アドベンチャー'],
  [35, 'コメディ'],
  [80, '犯罪'],
  [99, 'ドキュメンタリー'],
  [18, 'ドラマ'],
  [10751, 'ファミリー'],
  [14, 'ファンタジー'],
  [36, '歴史'],
  [27, 'ホラー'],
  [10402, '音楽'],
  [9648, 'ミステリー'],
  [10749, '恋愛'],
  [878, 'SF'],
  [10765, 'SF・ファンタジー'],
  [10770, 'テレビ映画'],
  [53, 'スリラー'],
  [10752, '戦争'],
  [10768, '戦争・政治'],
  [37, '西部劇'],
  [10762, 'キッズ'],
  [10763, 'ニュース'],
  [10764, 'リアリティ'],
  [10766, 'ソープ'],
  [10767, 'トーク'],
  // 端末専用の仮想ID（長期DBのB映画印から付与。サーバーへは送らない）。
  [B_MOVIE_GENRE_ID, B_MOVIE_GENRE_LABEL],
  // 架空デモ用ID（実IDと衝突しない範囲）。
  [DEMO_GENRE_IDS.drama, 'ドラマ'],
  [DEMO_GENRE_IDS.comedy, 'コメディ'],
  [DEMO_GENRE_IDS.mystery, 'ミステリー'],
  [DEMO_GENRE_IDS.family, 'ファミリー'],
]);

/** ジャンルIDの日本語名。アニメーション・未知のIDはnull。 */
export function genreName(id: number): string | null {
  return GENRE_NAMES.get(id) ?? null;
}

/** 作品のジャンル名（重複除去・元の順）。 */
export function genreLabels(genreIds: readonly number[] | undefined): string[] {
  const out: string[] = [];
  for (const id of genreIds ?? []) {
    const name = genreName(id);
    if (name !== null && !out.includes(name)) out.push(name);
  }
  return out;
}

/** 選択値（表示名そのもの）。NO_GENREなら全作品が対象。 */
export function matchesGenre(genreIds: readonly number[] | undefined | null, genre: string): boolean {
  if (genre === NO_GENRE) return true;
  if (!genreIds) return false;
  return genreLabels(genreIds).includes(genre);
}

/** TMDBの映画ジャンルID（16は選択肢に出さないため除外）。 */
const MOVIE_GENRE_IDS: ReadonlySet<number> = new Set([28, 12, 35, 80, 99, 18, 10751, 14, 36, 27, 10402, 9648, 10749, 878, 10770, 53, 10752, 37]);
/** TMDBのTVジャンルID（16は除外）。 */
const TV_GENRE_IDS: ReadonlySet<number> = new Set([10759, 35, 80, 99, 18, 10751, 10762, 9648, 10763, 10764, 10765, 10766, 10767, 10768, 37]);
const DEMO_IDS: ReadonlySet<number> = new Set(Object.values(DEMO_GENRE_IDS));

/** 表示名に対応する実TMDBジャンルID（デモ・16を除く）。 */
function realIdsOf(genre: string): number[] {
  const out: number[] = [];
  for (const [id, name] of GENRE_NAMES) if (name === genre && !DEMO_IDS.has(id) && id !== ANIMATION_GENRE_ID && id !== B_MOVIE_GENRE_ID) out.push(id);
  return out;
}

/** その種類で成り立つジャンルか（映画にTV専用のリアリティ等を出さない）。all/アニメは映画・TVどちらでもよい。 */
export function genreAllowedFor(genre: string, filter: Filter): boolean {
  if (genre === NO_GENRE) return true;
  if (genre === B_MOVIE_GENRE_LABEL) return filter === 'movie' || filter === 'all';
  const ids = realIdsOf(genre);
  if (filter === 'movie') return ids.some((id) => MOVIE_GENRE_IDS.has(id));
  if (filter === 'tv') return ids.some((id) => TV_GENRE_IDS.has(id));
  return ids.length > 0;
}

/**
 * 自動追加で送るジャンルID（X-Catalog-Genre）。種類に合う実TMDBの数字ID 1個だけ。
 * 指定なし・未知・不適合はnull（ヘッダを付けない）。
 */
export function genreRefillId(genre: string, filter: Filter): number | null {
  if (genre === NO_GENRE || genre === B_MOVIE_GENRE_LABEL) return null; // 仮想IDは送らない
  const ids = realIdsOf(genre).filter((id) =>
    filter === 'movie' ? MOVIE_GENRE_IDS.has(id) : filter === 'tv' ? TV_GENRE_IDS.has(id) : true,
  );
  return ids.length === 1 ? ids[0]! : null;
}

type GenreItem = Pick<Work, 'genreIds' | 'key'> & { readonly isJapaneseAnime?: boolean | null };

/**
 * 今回のカタログで選択中の種類に一致する作品（判断済みも含む）にあるジャンルの選択肢（日本語順）。
 * 選択中の値は種類に合う場合だけ残して解除できるようにする。filter省略時は全作品（従来どおり）。
 */
export function genreOptions(works: Iterable<GenreItem>, selected: string = NO_GENRE, filter: Filter = 'all'): string[] {
  const set = new Set<string>();
  for (const w of works) {
    if (filter !== 'all' && !matchesFilter(w, filter)) continue;
    for (const name of genreLabels(w.genreIds)) if (genreAllowedFor(name, filter)) set.add(name);
  }
  if (selected !== NO_GENRE && genreAllowedFor(selected, filter)) set.add(selected);
  return [...set].sort((a, b) => a.localeCompare(b, 'ja'));
}

/** 種類を変えたあとも選択中のジャンルを残せるか（新しい種類の作品にそのジャンルがあり、種類に合う）。 */
export function genreKeptAfterKindChange(works: Iterable<GenreItem>, genre: string, filter: Filter): boolean {
  if (genre === NO_GENRE) return true;
  return genreOptions(works, NO_GENRE, filter).includes(genre);
}
