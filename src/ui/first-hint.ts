// 初回訪問時だけ、最初の操作できるカードに重ねる短いスワイプ案内。
// 表示専用：pointer-eventsなし・カードのtransformや判断・保存・補充には触れない（カードの小さな揺れはCSSの個別translate/rotateのみ）。
import { h } from './dom';
import { icon } from './icons';

export const FIRST_HINT_DURATION_MS = 4200;
/** 意味の区切りで2行（360px幅でも1文字だけの孤立や題名との重なりを出さない）。 */
export const FIRST_HINT_LINES = ['気になる作品は右にスワイプ', '「あとで観る」に追加'] as const;
export const FIRST_HINT_TEXT = FIRST_HINT_LINES.join('');

type KV = Pick<Storage, 'getItem' | 'setItem'>;

/**
 * 案内の見た目（カードほぼ全面の暗幕に、大きな右矢印の上をハートが右へ動く＋短い文）。
 * 記号は文字でなく自作SVG。読み上げはカードの説明（card-hint）が担うのでaria-hidden。reducedなら静止表示だけ。
 */
export function firstHintElement(reduced: boolean): HTMLElement {
  return h(
    'div',
    { class: reduced ? 'first-hint still' : 'first-hint', 'aria-hidden': 'true', 'data-first-hint': '' },
    h(
      'span',
      { class: 'first-hint-track' },
      h('span', { class: 'first-hint-arrow' }, icon('arrow')),
      h('span', { class: 'first-hint-mark' }, h('span', { class: 'first-hint-heart' }, icon('heart'))),
    ),
    h('span', { class: 'first-hint-text' }, ...FIRST_HINT_LINES.map((line) => h('span', { class: 'first-hint-line' }, line))),
  );
}

export function firstHintKey(mode: string): string {
  return `atomiru:first-swipe-hint:${mode}`;
}

/** 既定のlocalStorage。参照自体が例外になる環境（保存不可）ではnull。 */
export function defaultHintStorage(): KV | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** 見た記録があるか。読めない（保存不可）ならnull。 */
export function readHintSeen(storage: KV | null, mode: string): boolean | null {
  if (!storage) return null;
  try {
    return storage.getItem(firstHintKey(mode)) !== null;
  } catch {
    return null;
  }
}

export function markHintSeen(storage: KV | null, mode: string): void {
  if (!storage) return;
  try {
    storage.setItem(firstHintKey(mode), '1');
  } catch {
    // 保存不可でも表示はこのページ内で1回だけ（インスタンス側で管理）。
  }
}

export interface FirstHintOptions {
  readonly mode: string;
  readonly storage?: KV | null;
  readonly now?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (id: unknown) => void;
  /** 入力で即解除するための購読先（既定はdocument）。 */
  readonly target?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> | null;
  readonly duration?: number;
  /** 表示が終わった時（時間切れ・入力）に1回だけ呼ぶ。案内中は止めていた処理の再開用。 */
  readonly onDone?: () => void;
}

const DISMISS_EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;

/**
 * 1ページにつき最大1回。開始判定（offer）は最初の操作できるカードの描画時に呼ぶ。
 * 再描画（初回syncや書体の読み込み）では同じ要素を付け直し、経過時間からアニメーションを続ける。
 */
export class FirstSwipeHint {
  private state: 'idle' | 'active' | 'done' = 'idle';
  private startedAt = 0;
  private timer: unknown = null;
  private el: HTMLElement | null = null;
  private readonly storage: KV | null;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (id: unknown) => void;
  private readonly target: FirstHintOptions['target'];
  readonly duration: number;
  private readonly onInput = (): void => this.dismiss();

  constructor(private readonly opts: FirstHintOptions) {
    this.storage = opts.storage === undefined ? defaultHintStorage() : opts.storage;
    this.now = opts.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>));
    this.target = opts.target === undefined ? (typeof document !== 'undefined' ? document : null) : opts.target;
    this.duration = opts.duration ?? FIRST_HINT_DURATION_MS;
  }

  get active(): boolean {
    return this.state === 'active';
  }

  /**
   * 操作できるカードを描画するたびに呼ぶ。表示すべきならtrue（その後attachで要素を得る）。
   * hasDecisionsがtrue（既存利用者）なら表示せずに既読にする。
   */
  offer(hasDecisions: boolean): boolean {
    if (this.state === 'active') return true;
    if (this.state === 'done') return false;
    const seen = readHintSeen(this.storage, this.opts.mode);
    if (seen || hasDecisions) {
      if (!seen) markHintSeen(this.storage, this.opts.mode);
      this.state = 'done';
      return false;
    }
    this.state = 'active';
    this.startedAt = this.now();
    markHintSeen(this.storage, this.opts.mode);
    this.timer = this.setTimer(() => this.dismiss(), this.duration);
    for (const t of DISMISS_EVENTS) this.target?.addEventListener(t, this.onInput, { capture: true, passive: true });
    return true;
  }

  /** 経過時間（再描画でアニメーションを最初からやり直さないためのdelay用）。 */
  elapsed(): number {
    return this.state === 'active' ? Math.max(0, this.now() - this.startedAt) : 0;
  }

  /** 表示要素（毎回同じ要素）。activeでなければnull。 */
  element(create: () => HTMLElement): HTMLElement | null {
    if (this.state !== 'active') return null;
    this.el ??= create();
    this.el.style.setProperty('--hint-elapsed', `-${Math.round(this.elapsed())}ms`);
    return this.el;
  }

  dismiss(): void {
    if (this.state === 'done') return;
    const wasActive = this.state === 'active';
    this.state = 'done';
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    for (const t of DISMISS_EVENTS) this.target?.removeEventListener(t, this.onInput, { capture: true });
    this.el?.remove();
    this.el = null;
    if (wasActive) this.opts.onDone?.();
  }
}
