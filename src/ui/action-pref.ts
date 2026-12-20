// スマホ（狭いタッチ端末）で通常は隠す「スキップ」「あとで観る」ボタンを常に表示するかの設定。
// この端末のlocalStorageだけに保存（保存不可ならこのページ内だけ有効）。
type KV = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export const SHOW_ACTIONS_KEY = 'atomiru:show-actions';
/** 有効時に#appへ付けるclass。CSSはこのclassがある時だけ狭いタッチ端末でもボタンを表示する。 */
export const SHOW_ACTIONS_CLASS = 'show-actions';

/** 既定のlocalStorage。参照自体が例外になる環境（保存不可）ではnull。 */
export function defaultPrefStorage(): KV | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function readShowActions(storage: KV | null): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(SHOW_ACTIONS_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeShowActions(storage: KV | null, on: boolean): void {
  if (!storage) return;
  try {
    if (on) storage.setItem(SHOW_ACTIONS_KEY, '1');
    else storage.removeItem(SHOW_ACTIONS_KEY);
  } catch {
    // 保存不可でも表示の切替はこのページ内で有効。
  }
}

// 探すの現在カードのポスターをゆっくり拡大する「寄る」の設定（標準オン）。オフの時だけ'0'を保存する。
export const POSTER_ZOOM_KEY = 'atomiru:poster-zoom';

export function readPosterZoom(storage: KV | null): boolean {
  if (!storage) return true;
  try {
    return storage.getItem(POSTER_ZOOM_KEY) !== '0';
  } catch {
    return true;
  }
}

export function writePosterZoom(storage: KV | null, on: boolean): void {
  if (!storage) return;
  try {
    if (on) storage.removeItem(POSTER_ZOOM_KEY);
    else storage.setItem(POSTER_ZOOM_KEY, '0');
  } catch {
    // 保存不可でも切替はこのページ内で有効。
  }
}

// YouTube予告編の自動再生（既定always）。既定以外の時だけ値を保存する。拡大設定とは独立。
export type TrailerMode = 'always' | 'wifi' | 'off';
export const TRAILER_MODE_KEY = 'atomiru:trailer-mode';
/** メニューで変更した時にdocumentへ通知するCustomEvent名（detail: { mode }）。 */
export const TRAILER_MODE_EVENT = 'atomiru-trailer-mode';

export function isTrailerMode(v: unknown): v is TrailerMode {
  return v === 'always' || v === 'wifi' || v === 'off';
}

export function readTrailerMode(storage: KV | null): TrailerMode {
  if (!storage) return 'always';
  try {
    const v = storage.getItem(TRAILER_MODE_KEY);
    return isTrailerMode(v) ? v : 'always';
  } catch {
    return 'always';
  }
}

export function writeTrailerMode(storage: KV | null, mode: TrailerMode): void {
  if (!storage) return;
  try {
    if (mode === 'always') storage.removeItem(TRAILER_MODE_KEY);
    else storage.setItem(TRAILER_MODE_KEY, mode);
  } catch {
    // 保存不可でも切替はこのページ内で有効。
  }
}

/**
 * 自動再生してよいか。off・データセーバー（saveData=true）時は不可。
 * wifiはNetwork Informationのtype==='wifi'と判定できた時だけ可（不明・非対応は不可）。effectiveTypeは使わない。
 */
export function canAutoplayTrailer(
  mode: TrailerMode,
  connection?: { readonly type?: string; readonly saveData?: boolean } | null,
): boolean {
  if (mode === 'off') return false;
  if (connection?.saveData === true) return false;
  if (mode === 'wifi') return connection?.type === 'wifi';
  return mode === 'always';
}
