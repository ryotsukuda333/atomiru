// 日本のB映画（TMDB keyword 11034）枠の小さな独立記録。DO StoreTx の1キーだけを使い、
// 作品情報は持たない（movie:id と実取得時刻だけ）。通常カーソル・KV・長期DBの表は触らない。
import type { StoreTx } from './coordinator';

/** DO内の唯一のキー。 */
export const B_MOVIE_STATE_KEY = 'bmovie:state';
/** TMDBのB映画キーワードID。 */
export const B_MOVIE_KEYWORD_ID = 11034;
/** 記録の有効期間（実取得時刻から150日。再読込では延ばさない）。 */
export const B_MOVIE_TTL_MS = 150 * 24 * 60 * 60 * 1000;
/** 記録する最大件数（新しい取得順に残す）。 */
export const B_MOVIE_MAX = 2000;
/** Discoverのページ上限（越えたら1ページ目へ戻る）。 */
export const B_MOVIE_MAX_PAGE = 500;
/**
 * B映画を取得する枠。5分枠番号（UTCエポック起点）の48枠=4時間周期で、余り46・47の連続2枠だけ。
 * UTC 3/7/11/15/19/23時の50分・55分 = JST 0/4/8/12/16/20時の50分・55分（1日6組×2=12枠）。
 * 2枠ずつ置き換えるので、通常補充の映画/TV交互の偶奇は各組の前後で崩れない。KV公開枠（UTC分35）とは重ならない。
 */
export const B_MOVIE_SLOT_MOD = 48;
export const B_MOVIE_SLOT_REMAINDERS: readonly number[] = [46, 47];

export interface BMovieEntry {
  readonly key: string;
  readonly fetchedMs: number;
}
export interface BMovieState {
  readonly nextPage: number;
  readonly items: readonly BMovieEntry[];
}

const MOVIE_KEY = /^movie:[1-9]\d{0,15}$/;

export function isBMovieSlot(slot: number | undefined): boolean {
  return typeof slot === 'number' && Number.isSafeInteger(slot) && slot >= 0 && B_MOVIE_SLOT_REMAINDERS.includes(slot % B_MOVIE_SLOT_MOD);
}

function validPage(v: unknown): number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= B_MOVIE_MAX_PAGE ? v : 1;
}

function live(e: unknown, now: number): e is BMovieEntry {
  if (typeof e !== 'object' || e === null) return false;
  const { key, fetchedMs } = e as Partial<BMovieEntry>;
  return (
    typeof key === 'string' && MOVIE_KEY.test(key) &&
    typeof fetchedMs === 'number' && Number.isFinite(fetchedMs) && fetchedMs <= now && now - fetchedMs < B_MOVIE_TTL_MS
  );
}

/** 不正・期限切れを除いた記録（新しい順・重複なし・最大B_MOVIE_MAX）。書込みはしない。 */
export function readBMovieState(tx: StoreTx, now: number): BMovieState {
  const raw = tx.get(B_MOVIE_STATE_KEY) as Partial<BMovieState> | undefined;
  const list: unknown[] = Array.isArray(raw?.items) ? (raw.items as unknown[]) : [];
  const byKey = new Map<string, number>();
  if (Number.isFinite(now)) {
    for (const e of list) {
      if (!live(e, now)) continue;
      const prev = byKey.get(e.key);
      if (prev === undefined || e.fetchedMs > prev) byKey.set(e.key, e.fetchedMs);
    }
  }
  const items = [...byKey].map(([key, fetchedMs]) => ({ key, fetchedMs }));
  items.sort((a, b) => b.fetchedMs - a.fetchedMs);
  return { nextPage: validPage(raw?.nextPage), items: items.slice(0, B_MOVIE_MAX) };
}

/** 期限内のB映画キー（movie:id、新しい取得順、最大2000）。 */
export function readBMovieKeys(tx: StoreTx, now: number): string[] {
  return readBMovieState(tx, now).items.map((e) => e.key);
}

/** 次に取得するページ（1〜500。不正・未記録は1）。 */
export function bMovieNextPage(tx: StoreTx): number {
  return validPage((tx.get(B_MOVIE_STATE_KEY) as Partial<BMovieState> | undefined)?.nextPage);
}

/**
 * 取得結果を記録する。keysはmovie:idだけ採用し、fetchedMsは実取得時刻（未来・不正なら記録しない）。
 * 期限切れは消し、延長しない。終端（done）・上限越えなら次は1ページ目から。
 */
export function recordBMovies(
  tx: StoreTx,
  now: number,
  keys: readonly string[],
  fetchedMs: number | null,
  cursor: { readonly nextPage: number; readonly done: boolean },
): void {
  const cur = readBMovieState(tx, now);
  const merged = new Map(cur.items.map((e) => [e.key, e.fetchedMs] as const));
  if (fetchedMs !== null && Number.isFinite(fetchedMs) && fetchedMs <= now && now - fetchedMs < B_MOVIE_TTL_MS) {
    for (const k of keys) {
      if (typeof k !== 'string' || !MOVIE_KEY.test(k)) continue;
      const prev = merged.get(k);
      if (prev === undefined || fetchedMs > prev) merged.set(k, fetchedMs);
    }
  }
  const items = [...merged].map(([key, f]) => ({ key, fetchedMs: f })).sort((a, b) => b.fetchedMs - a.fetchedMs).slice(0, B_MOVIE_MAX);
  const nextPage = cursor.done || !Number.isSafeInteger(cursor.nextPage) || cursor.nextPage > B_MOVIE_MAX_PAGE ? 1 : validPage(cursor.nextPage);
  tx.put(B_MOVIE_STATE_KEY, { nextPage, items } satisfies BMovieState);
  // 記録が空の状態から始めた（新規導入）なら、旧条件からの移行パスは不要として完了扱いにする。
  if (cur.items.length === 0 && tx.get(B_MOVIE_UPGRADE_KEY) === undefined) tx.put(B_MOVIE_UPGRADE_KEY, { left: 0 } satisfies BMovieUpgrade);
}

/**
 * 旧条件（provider限定）の記録からJP全提供元条件への移行パス。旧記録に作品がある環境だけ、
 * 実Cronの DB専用枠を使って1ページ目から最大B_MOVIE_UPGRADE_PAGESページ（または終端）まで1枠1ページで取り直す。
 * 進捗は別キーに永続化し（再デプロイで最初からやり直さない）、left=0で完了・中止。以後は通常の1日12枠へ戻る。
 */
export const B_MOVIE_UPGRADE_KEY = 'bmovie:upgrade';
export const B_MOVIE_UPGRADE_PAGES = 6;

export interface BMovieUpgrade {
  /** 移行パスで残っている成功ページ数（0=完了・中止）。 */
  readonly left: number;
}

function upgradeLeft(v: unknown): number {
  const left = (v as Partial<BMovieUpgrade> | null | undefined)?.left;
  return typeof left === 'number' && Number.isSafeInteger(left) && left > 0 ? Math.min(left, B_MOVIE_UPGRADE_PAGES) : 0;
}

/**
 * この実Cron DB専用枠を移行パスに使うか。未開始で旧記録に作品があれば開始する
 * （旧IDは残したまま次ページを1に戻し、進捗キーを書く）。記録が無い・空なら何も書かずfalse。
 */
export function beginBMovieUpgrade(tx: StoreTx, now: number): boolean {
  const raw = tx.get(B_MOVIE_UPGRADE_KEY);
  if (raw !== undefined) return upgradeLeft(raw) > 0;
  if (tx.get(B_MOVIE_STATE_KEY) === undefined) return false;
  const cur = readBMovieState(tx, now);
  if (cur.items.length === 0) return false;
  tx.put(B_MOVIE_STATE_KEY, { nextPage: 1, items: cur.items } satisfies BMovieState);
  tx.put(B_MOVIE_UPGRADE_KEY, { left: B_MOVIE_UPGRADE_PAGES } satisfies BMovieUpgrade);
  return true;
}

/**
 * 移行パスの1枠の結果。成功は1ページ消化（終端なら完了）、送信後の失敗は中止（ページは進めず、
 * 以後は通常枠とバックオフに任せる）。送信前に断られた枠（予算等）は何も変えない。
 */
export function stepBMovieUpgrade(tx: StoreTx, step: 'success' | 'terminal' | 'failed'): void {
  const left = upgradeLeft(tx.get(B_MOVIE_UPGRADE_KEY));
  if (left === 0) return;
  const next = step === 'success' ? left - 1 : 0;
  tx.put(B_MOVIE_UPGRADE_KEY, { left: next } satisfies BMovieUpgrade);
}
