// あとで観る「ランダムで選ぶ」のカードくじ（全画面dialog）。
// 開く度に表示中の作品を1回だけシャッフルし、1作品1枚で循環する。裏面は全カード共通（作品名を含めない）。
// DOMは最大5枚の固定スロットだけを使い回し、表面は選んだ中央カードにだけ生成する。記録・上流APIは一切触らない。
import { h } from './dom';
import { icon } from './icons';
import { flingTarget, reelAt, reelDuration, releaseVelocity, slotOpacity, splitReel, type PointerSample } from './draw-reel';

export interface DrawItem<K extends string = string> {
  readonly key: K;
}

export interface DrawOptions<K extends string> {
  readonly items: readonly DrawItem<K>[];
  /** 選んだ時だけ呼ばれ、表面（ポスター＋作品名）を作る。 */
  readonly renderFront: (key: K) => { readonly face: HTMLElement; readonly title: string };
  /** 表面を押した時（dialogを閉じ、履歴を戻し終えた後に呼ぶ）。 */
  readonly onPick: (key: K) => void;
  /** 選ばずに閉じた時（フォーカス復帰用）。 */
  readonly onClose: () => void;
  readonly reducedMotion: boolean;
  readonly random?: () => number;
}

/** Fisher–Yatesで1回だけ混ぜた新しい配列（入力は変更しない）。 */
export function shuffled<T>(items: readonly T[], random: () => number = Math.random): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.min(i, Math.floor(random() * (i + 1)));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** 循環する位置（負数も0..n-1へ）。 */
export function wrapIndex(i: number, n: number): number {
  return n <= 0 ? 0 : ((i % n) + n) % n;
}

/** 描くスロットの相対位置。1件は中央だけ、2件は両脇に相手、3件以上は左右2枚ずつ（件数によらず最大5枚）。 */
export function slotOffsets(n: number): number[] {
  if (n <= 1) return [0];
  if (n === 2) return [-1, 0, 1];
  return [-2, -1, 0, 1, 2];
}

/** 指を離した時の送り（-1/0/1）。距離か速さのどちらかで決める。 */
export function snapStep(dx: number, step: number, velocity: number): -1 | 0 | 1 {
  if (Math.abs(dx) > step * 0.22 || (Math.abs(velocity) > 0.45 && Math.abs(dx) > 12)) return dx < 0 ? 1 : -1;
  return 0;
}

const SNAP_MS = 260;
const FLIP_MS = 560;
const AXIS_LOCK_PX = 8;
const CLICK_GUARD_MS = 450;

export function openDraw<K extends string>(opts: DrawOptions<K>): void {
  if (document.querySelector('dialog.draw') || opts.items.length === 0) return;
  const random = opts.random ?? Math.random;
  const order = shuffled(opts.items, random).map((i) => i.key);
  const n = order.length;
  const offsets = slotOffsets(n);
  const motion = !opts.reducedMotion;
  let index = 0;
  let flipped = false;
  let animating = false;
  let closed = false;
  let clickGuardUntil = 0;
  let reelRaf = 0;
  let drag: {
    id: number; x: number; y: number; t: number; axis: 'x' | 'y' | null; dx: number; dy: number; step: number;
    samples: PointerSample[];
  } | null = null;

  const counter = h('p', { class: 'draw-count', 'aria-live': 'polite' });
  const closeBtn = h('button', { type: 'button', class: 'btn draw-close', 'data-fid': 'draw-close' }, icon('cross'), '閉じる');
  const track = h('div', { class: 'draw-track' });
  const stage = h('div', { class: 'draw-stage' }, track);
  const hint = h('p', { class: 'draw-hint' });
  const prev = h('button', { type: 'button', class: 'btn draw-nav', 'aria-label': '前のカード', 'data-fid': 'draw-prev' }, '‹');
  const next = h('button', { type: 'button', class: 'btn draw-nav', 'aria-label': '次のカード', 'data-fid': 'draw-next' }, '›');
  const flipBtn = h('button', { type: 'button', class: 'btn primary draw-flip', 'data-fid': 'draw-flip' });
  const dialog = h(
    'dialog',
    { class: 'draw', 'aria-label': 'ランダムで選ぶ' },
    h('div', { class: 'draw-head' }, closeBtn, counter),
    stage,
    hint,
    h('div', { class: 'draw-actions' }, prev, flipBtn, next),
  );
  if (n === 1) {
    prev.hidden = true;
    next.hidden = true;
  }

  const back = (): HTMLElement =>
    h('div', { class: 'draw-face draw-back', 'aria-hidden': 'true' },
      h('span', { class: 'draw-back-frame' }),
      h('span', { class: 'draw-back-star s1' }, '★'),
      h('span', { class: 'draw-back-star s2' }, '★'),
      h('span', { class: 'draw-back-star s3' }, '✦'),
      h('span', { class: 'draw-back-star s4' }, '✦'),
      h('span', { class: 'draw-back-logo' }),
      h('span', { class: 'draw-back-label' }, 'ADMIT ONE'),
    );
  const slots = offsets.map((off) => {
    const inner = h('div', { class: 'draw-inner' }, back());
    const el = h('div', { class: 'draw-card', 'data-slot': off }, inner);
    return { off, el, inner };
  });
  track.append(...slots.map((s) => s.el));
  const center = slots.find((s) => s.off === 0)!;

  const stepPx = (): number => center.el.offsetWidth + 14;

  /** 各スロットを相対位置posへ置く（posは指の追従で小数になる）。 */
  const place = (shift: number, lift = 0): void => {
    const step = stepPx();
    for (const s of slots) {
      const pos = s.off + shift;
      const a = Math.min(Math.abs(pos), 1.6);
      const y = s.off === 0 ? lift : 0;
      s.el.style.transform = `translate(-50%, -50%) translate(${pos * step}px, ${y}px) scale(${1 - 0.1 * Math.min(a, 1)}) rotate(${pos * 1.5}deg)`;
      s.el.style.opacity = String(slotOpacity(pos));
      s.el.style.zIndex = String(10 - Math.round(Math.abs(pos) * 2));
    }
  };

  let front: HTMLElement | null = null;
  const renderState = (): void => {
    counter.textContent = `${index + 1}枚目 / ${n}枚`;
    hint.textContent = flipped
      ? 'カードを押すと詳細を開きます'
      : n > 1
        ? '左右にめくって、気になる1枚を上へスワイプ'
        : '上へスワイプでカードをめくります';
    flipBtn.textContent = flipped ? 'この作品の詳細へ' : 'このカードをめくる';
    center.el.classList.toggle('flipped', flipped);
  };

  const removeFront = (): void => {
    front?.remove();
    front = null;
    flipped = false;
    center.inner.style.transition = '';
  };

  const flip = (): void => {
    if (animating || flipped || closing) return;
    const key = order[index]!;
    const { face, title } = opts.renderFront(key);
    front = h('button', { type: 'button', class: 'draw-face draw-front', 'data-fid': 'draw-front', 'aria-label': `『${title}』の詳細を開く` }, face, h('span', { class: 'draw-front-title' }, title));
    front.addEventListener('click', () => pick());
    center.inner.append(front);
    flipped = true;
    animating = motion;
    place(0);
    renderState();
    const done = (): void => {
      animating = false;
      if (dialog.contains(document.activeElement) && document.activeElement !== closeBtn) front?.focus({ preventScroll: true });
    };
    if (motion) setTimeout(done, FLIP_MS);
    else done();
  };

  const move = (dir: -1 | 1): void => {
    if (animating || closing || n <= 1) return;
    const wasFocusedFront = document.activeElement === front;
    removeFront();
    renderState();
    const finish = (): void => {
      track.classList.remove('snapping');
      index = wrapIndex(index + dir, n);
      place(0);
      animating = false;
      renderState();
      if (wasFocusedFront) flipBtn.focus({ preventScroll: true });
    };
    if (!motion) {
      finish();
      return;
    }
    animating = true;
    track.classList.add('snapping');
    place(-dir);
    setTimeout(finish, SNAP_MS);
  };

  /**
   * 高速フリック：from（カード単位の小数）から整数targetまで、rAFで減速しながら流す。
   * 裏面は全スロット共通なので、整数を跨ぐ度にスロットのずらし量だけを戻して使い回す（端が無い）。
   * 停止時にindexとカウンタを同時に確定する。
   */
  const fling = (from: number, target: number, velocityPx: number, step: number): void => {
    if (animating || closing || closed || n <= 1 || target === 0) return;
    const wasFocusedFront = document.activeElement === front;
    removeFront();
    const start = index;
    const settle = (): void => {
      reelRaf = 0;
      track.classList.remove('reeling');
      index = wrapIndex(start + target, n);
      place(0);
      animating = false;
      renderState();
      if (wasFocusedFront) flipBtn.focus({ preventScroll: true });
    };
    if (!motion) {
      settle();
      return;
    }
    animating = true;
    track.classList.remove('snapping');
    track.classList.add('reeling');
    renderState();
    const duration = reelDuration(from, target, velocityPx, step);
    let t0 = -1;
    const tick = (now: number): void => {
      reelRaf = 0;
      if (closed) return;
      if (t0 < 0) t0 = now;
      const elapsed = now - t0;
      if (elapsed >= duration) {
        settle();
        return;
      }
      place(splitReel(reelAt(from, target, duration, elapsed)).shift);
      reelRaf = requestAnimationFrame(tick);
    };
    place(splitReel(from).shift);
    reelRaf = requestAnimationFrame(tick);
  };

  const snapBack = (): void => {
    if (motion) {
      track.classList.add('snapping');
      setTimeout(() => track.classList.remove('snapping'), SNAP_MS);
    }
    place(0);
  };

  // ---------- 指・マウス（追従→スナップ） ----------
  stage.addEventListener('pointerdown', (e) => {
    if (drag || animating || closing || (e.pointerType === 'mouse' && e.button !== 0)) return;
    // 捕捉は方向が決まってから（ただのタップは表面ボタンのclickにそのまま届ける）。
    const t = performance.now();
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, t, axis: null, dx: 0, dy: 0, step: stepPx(), samples: [{ x: e.clientX, t }] };
  });
  dialog.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    const now = performance.now();
    drag.samples.push({ x: e.clientX, t: now });
    // 速度は直近だけで測る（長いドラッグでも配列を増やし続けない）。
    while (drag.samples.length > 2 && now - drag.samples[0]!.t > 200) drag.samples.shift();
    if (!drag.axis) {
      if (Math.hypot(dx, dy) < AXIS_LOCK_PX) return;
      drag.axis = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y';
      track.classList.remove('snapping');
      try {
        stage.setPointerCapture(e.pointerId);
      } catch {
        // 既に離れた指などは捕捉しない（pointerup/cancelで片付く）。
      }
    }
    e.preventDefault();
    if (drag.axis === 'x') {
      drag.dx = n > 1 ? Math.max(-drag.step * 1.1, Math.min(drag.step * 1.1, dx)) : 0;
      place(drag.dx / drag.step);
    } else if (!flipped) {
      // 上にだけ持ち上がる（下へは少しだけ抵抗）。
      drag.dy = dy < 0 ? dy : dy * 0.15;
      place(0, Math.max(-stage.clientHeight * 0.3, drag.dy));
    }
  });
  const endDrag = (e: PointerEvent, cancelled: boolean): void => {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag;
    drag = null;
    if (stage.hasPointerCapture?.(e.pointerId)) stage.releasePointerCapture(e.pointerId);
    if (!d.axis) return;
    // 指を離した直後のsynthetic clickで表面・詳細へ進まないようにする。
    clickGuardUntil = performance.now() + CLICK_GUARD_MS;
    if (cancelled) {
      snapBack();
      return;
    }
    if (d.axis === 'x') {
      const now = performance.now();
      // 高速フリックは直近の指速度と向きで数枚〜十数枚を慣性で流す。遅い指は従来どおり1枚。
      const v = releaseVelocity([...d.samples, { x: e.clientX, t: now }], now);
      const from = -d.dx / d.step;
      const target = n > 1 ? flingTarget(from, v, d.step) : null;
      if (target !== null) {
        fling(from, target, v, d.step);
        return;
      }
      const dir = n > 1 ? snapStep(d.dx, d.step, d.dx / Math.max(1, now - d.t)) : 0;
      if (dir === 0) snapBack();
      else move(dir);
    } else if (!flipped && d.dy < -Math.min(80, stage.clientHeight * 0.12)) {
      flip();
    } else snapBack();
  };
  dialog.addEventListener('pointerup', (e) => endDrag(e, false));
  dialog.addEventListener('pointercancel', (e) => endDrag(e, true));
  // タッチでは子（表面ボタン等）が暗黙に捕捉しており、stageへ移す際に子のlostpointercaptureがバブルしてくる。
  // stage自身が捕捉を失ったときだけ中断扱いにする。
  stage.addEventListener('lostpointercapture', (e) => {
    if (e.target === stage) endDrag(e, true);
  });
  dialog.addEventListener(
    'click',
    (e) => {
      // スワイプ直後の合成clickはカード面（stage内）だけ止める。実際のボタン（めくる・前後・閉じる）は遮らない。
      if (performance.now() < clickGuardUntil && e.target instanceof Node && stage.contains(e.target)) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true,
  );
  // 背景（スクロール）へのタッチ伝播を止める。
  dialog.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });
  dialog.addEventListener('wheel', (e) => e.preventDefault(), { passive: false });

  // ---------- ボタン・キー ----------
  prev.addEventListener('click', () => move(-1));
  next.addEventListener('click', () => move(1));
  flipBtn.addEventListener('click', () => (flipped ? pick(true) : flip()));
  closeBtn.addEventListener('click', () => close(null));
  dialog.addEventListener('keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === 'ArrowLeft') move(-1);
    else if (e.key === 'ArrowRight') move(1);
    else if (e.key === 'ArrowUp') flip();
    else return;
    e.preventDefault();
  });
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    close(null);
  });

  // ---------- 開閉・端末の戻る ----------
  const html = document.documentElement;
  const scrollY = window.scrollY;
  let pushed = false;
  let pickedKey: K | null = null;
  let closing = false;
  const onPop = (): void => {
    pushed = false;
    if (!closing) {
      // 端末の戻る（選ばずに閉じる）。
      closing = true;
      pickedKey = null;
    }
    finalize();
  };

  /** 表面のタップはめくりアニメ後のみ。ボタン（明示操作）は表になった時点で受け付ける（押下が黙って無視されないように）。 */
  function pick(fromButton = false): void {
    if (!flipped || closing || (animating && !fromButton)) return;
    close(order[index]!);
  }

  /** 閉じる・Escape・選択。履歴を戻し終えてから（popstate）片付け、詳細の履歴追加と競合させない。 */
  function close(key: K | null): void {
    if (closing || closed) return;
    closing = true;
    pickedKey = key;
    if (pushed) {
      pushed = false;
      history.back();
      setTimeout(finalize, 700);
    } else finalize();
  }

  function finalize(): void {
    if (closed) return;
    closed = true;
    if (reelRaf) cancelAnimationFrame(reelRaf);
    reelRaf = 0;
    window.removeEventListener('popstate', onPop);
    html.classList.remove('draw-open');
    if (dialog.open) dialog.close();
    dialog.remove();
    window.scrollTo(0, scrollY);
    if (pickedKey !== null) opts.onPick(pickedKey);
    else opts.onClose();
  }

  document.body.append(dialog);
  html.classList.add('draw-open');
  history.pushState({ ...(history.state as object | null), miruDraw: true }, '');
  pushed = true;
  window.addEventListener('popstate', onPop);
  dialog.showModal();
  place(0);
  renderState();
  flipBtn.focus({ preventScroll: true });
}
