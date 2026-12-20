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
