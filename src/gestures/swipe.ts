// スワイプ判定の純粋ロジック。DOM・時刻・アニメーションに依存しない。
// docs/ui.md §4: 12pxまで未確定、縦優先、横は|dx|>1.5|dy|、保存閾値は開始時カード幅の25%、pointerupで1回だけ判断。

export type SwipeDecision = 'skip' | 'save';

export interface SwipeConfig {
  /** 方向確定までの移動量(px)。 */
  readonly lockPx: number;
  /** 横確定に必要な|dx|/|dy|比。 */
  readonly horizontalRatio: number;
  /** 判断に必要な移動量（開始時カード幅に対する比）。 */
  readonly commitRatio: number;
  /** 画面端から除外する幅(px)。OSの戻る操作に配慮。 */
  readonly edgePx: number;
  /** 速い斜め操作: 初回判定で|dx|がこれ以上なら緩い比率で横を認める(px)。 */
  readonly fastPx: number;
  /** 速い斜め操作で横確定に必要な|dx|/|dy|比。 */
  readonly fastRatio: number;
}

export const DEFAULT_SWIPE_CONFIG: SwipeConfig = {
  lockPx: 12,
  horizontalRatio: 1.5,
  commitRatio: 0.25,
  edgePx: 18,
  fastPx: 28,
  fastRatio: 1.15,
};

export type SwipePhase = 'idle' | 'pending' | 'horizontal' | 'vertical' | 'done';

export interface SwipeState {
  readonly phase: SwipePhase;
  readonly pointerId: number | null;
  readonly startX: number;
  readonly startY: number;
  readonly dx: number;
  readonly dy: number;
  /** 開始時に測ったカード幅。閾値はこれだけを基準にする。 */
  readonly cardWidth: number;
}

export const IDLE: SwipeState = {
  phase: 'idle',
  pointerId: null,
  startX: 0,
  startY: 0,
  dx: 0,
  dy: 0,
  cardWidth: 0,
};

export type SwipeEvent =
  | { readonly type: 'down'; readonly pointerId: number; readonly x: number; readonly y: number; readonly cardWidth: number }
  | { readonly type: 'move'; readonly pointerId: number; readonly x: number; readonly y: number }
  | { readonly type: 'up'; readonly pointerId: number; readonly x: number; readonly y: number }
  /** pointercancel / lost capture / 複数指 / 画面非表示 / 倍率変更 など。判断しない。 */
  | { readonly type: 'abort' };

export interface SwipeResult {
  readonly state: SwipeState;
  /** pointerupで閾値を越えたときだけ1回返る。 */
  readonly decision: SwipeDecision | null;
}

export interface StartCheck {
  readonly isPrimary: boolean;
  /** マウスなら0（主ボタン）以外は不可。 */
  readonly button: number;
  readonly x: number;
  readonly viewportWidth: number;
  /** visualViewport.scale。確認できない環境はnull → スワイプ無効。 */
  readonly scale: number | null;
  /** 保存中・判断不可などで操作を止めているか。 */
  readonly disabled: boolean;
  /** 既に別のpointerで進行中か。 */
  readonly active: boolean;
}

const SCALE_EPSILON = 0.01;

/** 通常倍率か（倍率不明はfalse）。 */
export function isUnzoomed(scale: number | null): boolean {
  return scale !== null && Number.isFinite(scale) && scale <= 1 + SCALE_EPSILON;
}

/** ポスター領域のtouch-action。拡大中・倍率不明はブラウザーのパン/ズームを優先する。 */
export function posterTouchAction(scale: number | null): 'pan-y pinch-zoom' | 'auto' {
  return isUnzoomed(scale) ? 'pan-y pinch-zoom' : 'auto';
}

/** pointerdownでジェスチャーを開始してよいか。pointerdownでは判断しない。 */
export function canStartSwipe(c: StartCheck, config: SwipeConfig = DEFAULT_SWIPE_CONFIG): boolean {
  if (c.disabled || c.active || !c.isPrimary || c.button !== 0) return false;
  if (!isUnzoomed(c.scale)) return false;
  if (!Number.isFinite(c.x) || c.x < config.edgePx || c.x > c.viewportWidth - config.edgePx) return false;
  return true;
}

/** 進行中（pending/horizontal）か。 */
export function isTracking(state: SwipeState): boolean {
  return state.phase === 'pending' || state.phase === 'horizontal';
}

/** 開始時カード幅に対する判断閾値(px)。 */
export function commitDistance(cardWidth: number, config: SwipeConfig = DEFAULT_SWIPE_CONFIG): number {
  return cardWidth * config.commitRatio;
}

function lockDirection(dx: number, dy: number, config: SwipeConfig): 'pending' | 'horizontal' | 'vertical' {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  // 明確に横（|dx|>比率×|dy|）なら、同じイベントで縦12pxを越えていても横（速い斜めスワイプ）。
  if (ax >= config.lockPx && ax > config.horizontalRatio * ay) return 'horizontal';
  // 速く大きく動いた初回判定では、やや斜めでも横を認める。
  if (ax >= config.fastPx && ax > config.fastRatio * ay) return 'horizontal';
  // それ以外のあいまいな動きは縦優先。
  if (ay >= config.lockPx) return 'vertical';
  return 'pending';
}

/** 状態遷移。入力stateは変更しない。 */
export function reduceSwipe(
  state: SwipeState,
  event: SwipeEvent,
  config: SwipeConfig = DEFAULT_SWIPE_CONFIG,
): SwipeResult {
  const none = (s: SwipeState): SwipeResult => ({ state: s, decision: null });
  switch (event.type) {
    case 'down': {
      if (isTracking(state)) return none(state); // 2本目以降のdownは呼出側がabortを送る
      if (!(event.cardWidth > 0) || !Number.isFinite(event.cardWidth)) return none(IDLE);
      return none({
        phase: 'pending',
        pointerId: event.pointerId,
        startX: event.x,
        startY: event.y,
        dx: 0,
        dy: 0,
        cardWidth: event.cardWidth,
      });
    }
    case 'move': {
      if (!isTracking(state) || event.pointerId !== state.pointerId) return none(state);
      const dx = event.x - state.startX;
      const dy = event.y - state.startY;
      if (state.phase === 'horizontal') return none({ ...state, dx, dy });
      const dir = lockDirection(dx, dy, config);
      // 縦固定は以後何もしない（横へ変更しない）。ブラウザーの縦スクロールに任せる。
      return none({ ...state, phase: dir, dx, dy });
    }
    case 'up': {
      if (!isTracking(state) || event.pointerId !== state.pointerId) return none(state);
      const dx = event.x - state.startX;
      const dy = event.y - state.startY;
      // 判断を返す前に終端状態へ移す（後続のlost capture等で二重判定しない）。
      const done: SwipeState = { ...state, phase: 'done', dx, dy };
      if (state.phase !== 'horizontal') return none(done);
      if (Math.abs(dx) < commitDistance(state.cardWidth, config)) return none(done);
      return { state: done, decision: dx > 0 ? 'save' : 'skip' };
    }
    case 'abort': {
      if (!isTracking(state)) return none(state.phase === 'vertical' ? { ...state, phase: 'done' } : state);
      return none({ ...state, phase: 'done' });
    }
  }
}

/** ドラッグ追従の表示用オフセット。横固定中だけ。reduced motionでは0。 */
export function dragOffset(state: SwipeState, reducedMotion: boolean): number {
  if (reducedMotion || state.phase !== 'horizontal') return 0;
  return state.dx;
}

export interface SwipeFeedback {
  /** 傾き方向。横固定中で移動がある時だけ。 */
  readonly lean: SwipeDecision | null;
  /** 閾値に対する進み具合 0..1。 */
  readonly strength: number;
  /** 今離すと判断される状態か。 */
  readonly armed: boolean;
}

/** 色・記号表示用の進み具合。戻せば弱まり、反転すれば反対側になる。 */
export function swipeFeedback(state: SwipeState, config: SwipeConfig = DEFAULT_SWIPE_CONFIG): SwipeFeedback {
  if (state.phase !== 'horizontal' || state.dx === 0) return { lean: null, strength: 0, armed: false };
  const dist = commitDistance(state.cardWidth, config);
  const ratio = dist > 0 ? Math.abs(state.dx) / dist : 0;
  return { lean: state.dx > 0 ? 'save' : 'skip', strength: Math.min(1, ratio), armed: ratio >= 1 };
}

/** カード内の操作要素。ここからはスワイプを始めない。 */
export const INTERACTIVE_SELECTOR =
  'button, a[href], input, select, textarea, label, summary, [contenteditable=""], [contenteditable="true"], [role="button"], [role="link"], [data-no-swipe]';
