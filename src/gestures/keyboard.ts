// キーボード判断の純粋ロジック。専用操作要素そのものにfocusがある時だけ←/→で判断する。
import type { SwipeDecision } from './swipe';

export interface KeyInput {
  readonly key: string;
  readonly repeat: boolean;
  readonly isComposing: boolean;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  /** event.targetが専用操作要素そのものか（子要素は不可。focus-withinで判定しない）。 */
  readonly targetIsControl: boolean;
  /** document.activeElementが専用操作要素そのものか。 */
  readonly activeIsControl: boolean;
  /** 文字選択中か（選択範囲が空でない）。 */
  readonly hasTextSelection: boolean;
  /** 保存中・dialog表示中など。 */
  readonly disabled: boolean;
}

export function keyToDecision(k: KeyInput): SwipeDecision | null {
  if (k.disabled || k.repeat || k.isComposing) return null;
  if (k.altKey || k.ctrlKey || k.metaKey || k.shiftKey) return null;
  if (!k.targetIsControl || !k.activeIsControl) return null;
  if (k.hasTextSelection) return null;
  if (k.key === 'ArrowLeft') return 'skip';
  if (k.key === 'ArrowRight') return 'save';
  return null;
}
