// ジャンル絞り込み（表示専用・端末内のみ）。Work.genreIdsだけを使い、保存・バックアップには書かない。
import { DEMO_GENRE_IDS } from '../demo/catalog';
import type { Work } from '../domain/index';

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

/** 今回のカタログに存在するジャンルの選択肢（日本語順）。選択中の値はカタログに無くても残して解除できるようにする。 */
export function genreOptions(works: Iterable<Pick<Work, 'genreIds'>>, selected: string = NO_GENRE): string[] {
  const set = new Set<string>();
  for (const w of works) for (const name of genreLabels(w.genreIds)) set.add(name);
  if (selected !== NO_GENRE) set.add(selected);
  return [...set].sort((a, b) => a.localeCompare(b, 'ja'));
}
