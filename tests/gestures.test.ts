import { describe, expect, it } from 'vitest';
import {
  IDLE,
  canStartSwipe,
  commitDistance,
  dragOffset,
  posterTouchAction,
  reduceSwipe,
  swipeFeedback,
  type SwipeEvent,
  type SwipeResult,
  type SwipeState,
} from '../src/gestures/swipe';
import { keyToDecision, type KeyInput } from '../src/gestures/keyboard';

function run(events: SwipeEvent[], from: SwipeState = IDLE): { state: SwipeState; decisions: (string | null)[] } {
  let state = from;
  const decisions: (string | null)[] = [];
  for (const e of events) {
    const r: SwipeResult = reduceSwipe(state, e);
    state = r.state;
    if (r.decision) decisions.push(r.decision);
  }
  return { state, decisions };
}

const down = (x = 100, y = 100, cardWidth = 328, pointerId = 1): SwipeEvent => ({ type: 'down', pointerId, x, y, cardWidth });
const move = (x: number, y: number, pointerId = 1): SwipeEvent => ({ type: 'move', pointerId, x, y });
const up = (x: number, y: number, pointerId = 1): SwipeEvent => ({ type: 'up', pointerId, x, y });

describe('reduceSwipe', () => {
  it('pointerdownだけでは判断しない', () => {
    const r = run([down()]);
    expect(r.state.phase).toBe('pending');
    expect(r.decisions).toEqual([]);
  });

  it('12px未満の移動は未確定', () => {
    expect(run([down(), move(111, 100)]).state.phase).toBe('pending');
    expect(run([down(), move(100, 111)]).state.phase).toBe('pending');
  });

  it('横12px以上かつ|dx|>1.5|dy|で横固定', () => {
    expect(run([down(), move(112, 100)]).state.phase).toBe('horizontal');
    expect(run([down(), move(116, 110)]).state.phase).toBe('horizontal'); // 16 > 15
  });

  it('斜め（比率不足）は未確定のまま、縦12pxで縦固定', () => {
    const r = run([down(), move(115, 110)]); // 15 = 1.5*10 → 横にしない
    expect(r.state.phase).toBe('pending');
    expect(run([down(), move(115, 110), move(118, 112)]).state.phase).toBe('vertical');
  });

  it('明確に横なら同じイベントで縦12pxを越えても横（速い斜め）', () => {
    expect(run([down(), move(200, 112)]).state.phase).toBe('horizontal');
    expect(run([down(), move(130, 125)]).state.phase).toBe('horizontal'); // 30 > 1.15*25
  });

  it('あいまいな斜めは縦優先', () => {
    expect(run([down(), move(118, 115)]).state.phase).toBe('vertical'); // 18 < 1.5*15
    expect(run([down(), move(130, 128)]).state.phase).toBe('vertical'); // 30 < 1.15*28
    expect(run([down(), move(100, 140)]).state.phase).toBe('vertical');
  });

  it('縦固定から横へ変更せず、pointerupでも判断しない', () => {
    const r = run([down(), move(100, 130), move(300, 130), up(300, 130)]);
    expect(r.decisions).toEqual([]);
    expect(r.state.phase).toBe('vertical'); // 追跡を終え、以後のmove/upは無視
    expect(run([down(50, 50, 300, 2)], r.state).state.phase).toBe('pending'); // 次の操作は新規開始
  });

  it('開始時カード幅の25%以上でpointerupしたときだけ判断', () => {
    expect(commitDistance(328)).toBe(82);
    expect(run([down(), move(120, 100), up(182, 100)]).decisions).toEqual(['save']);
    expect(run([down(), move(80, 100), up(18, 100)]).decisions).toEqual(['skip']);
    expect(run([down(), move(120, 100), up(181, 100)]).decisions).toEqual([]);
  });

  it('閾値はポスター幅ではなく開始時のカード幅で決まる', () => {
    // cardWidth 200 → 50px
    expect(run([down(100, 100, 200), move(120, 100), up(150, 100)]).decisions).toEqual(['save']);
    expect(run([down(100, 100, 400), move(120, 100), up(150, 100)]).decisions).toEqual([]);
  });

  it('速度だけでは判断しない（moveで閾値を越えても戻せば判断なし）', () => {
    expect(run([down(), move(120, 100), move(300, 100), up(110, 100)]).decisions).toEqual([]);
  });

  it('pointerup後のlost capture/cancel/再upで二重判断しない', () => {
    const r = run([down(), move(120, 100), up(200, 100), { type: 'abort' }, up(300, 100)]);
    expect(r.decisions).toEqual(['save']);
    expect(r.state.phase).toBe('done');
  });

  it('abort（cancel/複数指/非表示）は判断せず終端化し、その後のupも無視', () => {
    const r = run([down(), move(200, 100), { type: 'abort' }, up(300, 100)]);
    expect(r.decisions).toEqual([]);
    expect(r.state.phase).toBe('done');
  });

  it('別pointerのmove/upは無視', () => {
    const r = run([down(), move(200, 100, 2), up(300, 100, 2)]);
    expect(r.state.phase).toBe('pending');
    expect(r.decisions).toEqual([]);
  });

  it('進行中の2本目のdownでは開始し直さない', () => {
    const r = run([down(), move(130, 100), down(10, 10, 328, 2)]);
    expect(r.state.pointerId).toBe(1);
    expect(r.state.phase).toBe('horizontal');
  });

  it('終端後の新しいdownは新規開始', () => {
    const r = run([down(), up(100, 100), down(50, 50, 300, 3)]);
    expect(r.state).toMatchObject({ phase: 'pending', pointerId: 3, cardWidth: 300 });
  });

  it('カード幅が不正なら開始しない', () => {
    expect(run([down(100, 100, 0)]).state.phase).toBe('idle');
    expect(run([down(100, 100, Number.NaN)]).state.phase).toBe('idle');
  });

  it('入力stateを変更しない', () => {
    const s = run([down()]).state;
    const copy = { ...s };
    reduceSwipe(s, move(150, 100));
    expect(s).toEqual(copy);
  });

  it('dragOffsetは横固定中だけ、reduced motionでは0', () => {
    const h = run([down(), move(140, 100)]).state;
    expect(dragOffset(h, false)).toBe(40);
    expect(dragOffset(h, true)).toBe(0);
    expect(dragOffset(run([down(), move(105, 100)]).state, false)).toBe(0);
  });
});

describe('swipeFeedback', () => {
  it('横固定前・縦・移動なしは表示なし', () => {
    expect(swipeFeedback(IDLE)).toEqual({ lean: null, strength: 0, armed: false });
    expect(swipeFeedback(run([down(), move(105, 100)]).state).lean).toBeNull();
    expect(swipeFeedback(run([down(), move(100, 140)]).state).lean).toBeNull();
  });
  it('閾値に比例して強くなり、閾値でarmed', () => {
    const half = swipeFeedback(run([down(), move(120, 100), move(141, 100)]).state);
    expect(half.lean).toBe('save');
    expect(half.strength).toBeCloseTo(0.5, 5);
    expect(half.armed).toBe(false);
    expect(swipeFeedback(run([down(), move(120, 100), move(182, 100)]).state)).toEqual({ lean: 'save', strength: 1, armed: true });
    expect(swipeFeedback(run([down(), move(120, 100), move(400, 100)]).state).strength).toBe(1);
  });
  it('反転で反対側、戻すと弱まる、終端で消える', () => {
    expect(swipeFeedback(run([down(), move(120, 100), move(182, 100), move(10, 100)]).state)).toMatchObject({ lean: 'skip', armed: true });
    expect(swipeFeedback(run([down(), move(120, 100), move(182, 100), move(110, 100)]).state).armed).toBe(false);
    expect(swipeFeedback(run([down(), move(120, 100), move(182, 100), { type: 'abort' }]).state).lean).toBeNull();
    expect(swipeFeedback(run([down(), move(120, 100), up(182, 100)]).state).lean).toBeNull();
  });
});

describe('canStartSwipe / posterTouchAction', () => {
  const base = { isPrimary: true, button: 0, x: 100, viewportWidth: 360, scale: 1, disabled: false, active: false };
  it('通常条件で開始できる', () => {
    expect(canStartSwipe(base)).toBe(true);
  });
  it('拡大中・倍率不明・非主pointer・副ボタン・保存中・進行中は開始しない', () => {
    expect(canStartSwipe({ ...base, scale: 1.5 })).toBe(false);
    expect(canStartSwipe({ ...base, scale: null })).toBe(false);
    expect(canStartSwipe({ ...base, isPrimary: false })).toBe(false);
    expect(canStartSwipe({ ...base, button: 2 })).toBe(false);
    expect(canStartSwipe({ ...base, disabled: true })).toBe(false);
    expect(canStartSwipe({ ...base, active: true })).toBe(false);
  });
  it('画面端18pxは除外', () => {
    expect(canStartSwipe({ ...base, x: 17 })).toBe(false);
    expect(canStartSwipe({ ...base, x: 18 })).toBe(true);
    expect(canStartSwipe({ ...base, x: 343 })).toBe(false);
  });
  it('touch-actionは通常倍率でpan-y pinch-zoom、拡大中/不明はauto', () => {
    expect(posterTouchAction(1)).toBe('pan-y pinch-zoom');
    expect(posterTouchAction(1.2)).toBe('auto');
    expect(posterTouchAction(null)).toBe('auto');
  });
});

describe('keyToDecision', () => {
  const k: KeyInput = {
    key: 'ArrowRight',
    repeat: false,
    isComposing: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    targetIsControl: true,
    activeIsControl: true,
    hasTextSelection: false,
    disabled: false,
  };
  it('専用操作要素そのものにfocusがあるとき←/→で判断', () => {
    expect(keyToDecision(k)).toBe('save');
    expect(keyToDecision({ ...k, key: 'ArrowLeft' })).toBe('skip');
  });
  it('子ボタン/リンク/入力など（targetやactiveが専用要素でない）では奪わない', () => {
    expect(keyToDecision({ ...k, targetIsControl: false })).toBeNull();
    expect(keyToDecision({ ...k, activeIsControl: false })).toBeNull();
  });
  it('repeat・IME変換中・修飾キー・選択中・無効中は判断しない', () => {
    expect(keyToDecision({ ...k, repeat: true })).toBeNull();
    expect(keyToDecision({ ...k, isComposing: true })).toBeNull();
    expect(keyToDecision({ ...k, shiftKey: true })).toBeNull();
    expect(keyToDecision({ ...k, hasTextSelection: true })).toBeNull();
    expect(keyToDecision({ ...k, disabled: true })).toBeNull();
  });
  it('Enter/Space/上下は判断しない（通常buttonに任せる）', () => {
    for (const key of ['Enter', ' ', 'ArrowUp', 'ArrowDown']) expect(keyToDecision({ ...k, key })).toBeNull();
  });
});
