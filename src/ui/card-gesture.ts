// チケット全体（余白・ポスター・題名・タグ・あらすじ）にスワイプ判定（src/gestures/swipe.ts）を接続する。
// 操作要素（続きを表示などのボタン/リンク/入力）からは開始しない。判断はpointerupで1回だけ。
import {
  IDLE,
  INTERACTIVE_SELECTOR,
  canStartSwipe,
  dragOffset,
  isTracking,
  posterTouchAction,
  reduceSwipe,
  swipeFeedback,
  type SwipeDecision,
  type SwipeEvent,
  type SwipeState,
} from '../gestures/swipe';
import { prefersReducedMotion, viewportScale } from './dom';

export interface CardGestureOptions {
  /** ジェスチャー開始領域かつ追従させるカード。幅もこれで測る。 */
  readonly card: HTMLElement;
  /** カードの背後で色が満ちる静止した背景（data-lean / --swipe-strength を反映）。 */
  readonly stage: HTMLElement;
  readonly isDisabled: () => boolean;
  /** offsetは離した瞬間のカードの横位置(px)。確定時は位置・傾き・色を保ったまま呼ぶ（中央へ戻さない）。 */
  readonly onDecide: (decision: SwipeDecision, offset: number) => void;
}

/** 接続を解除する関数を返す。 */
export function bindCardGesture(opts: CardGestureOptions): () => void {
  const { card, stage } = opts;
  let state: SwipeState = IDLE;
  let capturedId: number | null = null;

  const applyTouchAction = (): void => {
    // 通常倍率では縦スクロールとピンチをブラウザーに任せ、横だけをスワイプにする。
    card.style.touchAction = posterTouchAction(viewportScale());
  };
  applyTouchAction();

  const setFeedback = (): void => {
    const fb = swipeFeedback(state);
    for (const el of [card, stage]) {
      if (fb.lean) {
        el.dataset['lean'] = fb.lean;
        el.style.setProperty('--swipe-strength', fb.strength.toFixed(3));
        if (fb.armed) el.dataset['armed'] = 'true';
        else delete el.dataset['armed'];
      } else {
        delete el.dataset['lean'];
        delete el.dataset['armed'];
        el.style.removeProperty('--swipe-strength');
      }
    }
  };

  let lastOffset = 0;

  const resetVisual = (): void => {
    card.style.transform = '';
    lastOffset = 0;
    card.classList.remove('dragging');
    stage.classList.remove('dragging');
    setFeedback();
  };

  const releaseCapture = (): void => {
    const id = capturedId;
    capturedId = null;
    if (id !== null && card.hasPointerCapture(id)) card.releasePointerCapture(id);
  };

  const dispatch = (event: SwipeEvent): void => {
    const before = state.phase;
    const r = reduceSwipe(state, event);
    state = r.state;
    if (before === 'pending' && state.phase === 'horizontal' && event.type === 'move') {
      // 横確定後にだけカード自身へcaptureする（子要素の暗黙captureの喪失は無視する）。
      try {
        card.setPointerCapture(event.pointerId);
        capturedId = event.pointerId;
      } catch {
        /* captureできなくても判定は続行 */
      }
      // 横ドラッグ中の文字選択を防ぐ（縦スクロール・通常の選択は妨げない）。
      window.getSelection()?.removeAllRanges();
      card.classList.add('dragging');
      stage.classList.add('dragging');
    }
    if (state.phase === 'horizontal') {
      const offset = dragOffset(state, prefersReducedMotion());
      lastOffset = offset;
      card.style.transform = offset ? `translateX(${offset}px) rotate(${offset / 60}deg)` : '';
      setFeedback();
    }
    if (!isTracking(state)) {
      // 終端化してからcaptureを解放する（lost captureは終端状態では無視される）。
      releaseCapture();
      if (r.decision) {
        // 確定時は離した位置・傾き・色を保ったまま渡し、アプリ側で画面外へ送り出す。
        const offset = lastOffset;
        lastOffset = 0;
        card.classList.remove('dragging');
        stage.classList.remove('dragging');
        opts.onDecide(r.decision, offset);
      } else {
        resetVisual();
      }
    }
  };

  const startsOnControl = (target: EventTarget | null): boolean =>
    target instanceof Element && target !== card && target.closest(INTERACTIVE_SELECTOR) !== null && card.contains(target);

  const onDown = (e: PointerEvent): void => {
    if (isTracking(state)) {
      dispatch({ type: 'abort' }); // 複数指はズーム優先で中断
      return;
    }
    if (startsOnControl(e.target)) return;
    applyTouchAction();
    const ok = canStartSwipe({
      isPrimary: e.isPrimary,
      button: e.button,
      x: e.clientX,
      viewportWidth: document.documentElement.clientWidth || window.innerWidth,
      scale: viewportScale(),
      disabled: opts.isDisabled(),
      active: false,
    });
    if (!ok) return;
    dispatch({ type: 'down', pointerId: e.pointerId, x: e.clientX, y: e.clientY, cardWidth: card.getBoundingClientRect().width });
  };
  const onMove = (e: PointerEvent): void => {
    if (!isTracking(state)) return;
    dispatch({ type: 'move', pointerId: e.pointerId, x: e.clientX, y: e.clientY });
    if (state.phase === 'horizontal' && e.cancelable) e.preventDefault(); // マウスの文字選択を抑止
  };
  const onUp = (e: PointerEvent): void => {
    if (isTracking(state)) dispatch({ type: 'up', pointerId: e.pointerId, x: e.clientX, y: e.clientY });
  };
  const onAbort = (): void => {
    if (isTracking(state)) dispatch({ type: 'abort' });
  };
  const onCancel = (e: PointerEvent): void => {
    if (isTracking(state) && e.pointerId === state.pointerId) onAbort();
  };
  // カード自身のcaptureが失われた時だけ中断する（子要素から伝播したlostpointercaptureは無視）。
  const onLostCapture = (e: PointerEvent): void => {
    if (e.target !== card || capturedId === null || e.pointerId !== capturedId) return;
    capturedId = null;
    onAbort();
  };
  // 別の場所に2本目の指が触れた場合も中断する。
  const onWindowDown = (e: PointerEvent): void => {
    if (isTracking(state) && e.pointerId !== state.pointerId) dispatch({ type: 'abort' });
  };
  const onVisibility = (): void => {
    if (document.visibilityState !== 'visible') onAbort();
  };
  const onViewport = (): void => {
    applyTouchAction();
    onAbort(); // 倍率変更中は進行中の判断も破棄
  };
  const onDragStart = (e: Event): void => e.preventDefault(); // 画像のネイティブdrag抑止（スクロールには影響しない）
  const onSelectStart = (e: Event): void => {
    if (state.phase === 'horizontal') e.preventDefault();
  };

  // move/up/cancelはwindowで受ける（カード外へ出ても、captureされていてもバブリングで届く）。
  card.addEventListener('pointerdown', onDown);
  card.addEventListener('lostpointercapture', onLostCapture);
  card.addEventListener('dragstart', onDragStart);
  card.addEventListener('selectstart', onSelectStart);
  window.addEventListener('pointerdown', onWindowDown, true);
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onCancel);
  window.addEventListener('blur', onAbort);
  document.addEventListener('visibilitychange', onVisibility);
  window.visualViewport?.addEventListener('resize', onViewport);

  return () => {
    onAbort();
    card.removeEventListener('pointerdown', onDown);
    card.removeEventListener('lostpointercapture', onLostCapture);
    card.removeEventListener('dragstart', onDragStart);
    card.removeEventListener('selectstart', onSelectStart);
    window.removeEventListener('pointerdown', onWindowDown, true);
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    window.removeEventListener('blur', onAbort);
    document.removeEventListener('visibilitychange', onVisibility);
    window.visualViewport?.removeEventListener('resize', onViewport);
  };
}
