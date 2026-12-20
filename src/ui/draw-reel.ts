// カードくじのリール計算（DOMに触れない純粋関数）。
// 位置はすべて「カード枚数」単位。正は次のカード（指を左へ払う向き）。

export interface PointerSample {
  readonly x: number;
  readonly t: number;
}

/** 直近の速度を測る窓（これより古い指の動きは無視する）。 */
export const VELOCITY_WINDOW_MS = 100;
/** 離す直前にこれ以上止まっていたら慣性なし。 */
export const IDLE_BEFORE_RELEASE_MS = 60;
/** これ以上の指速度（px/ms）で離したら複数枚を慣性で流す。 */
export const FLING_MIN_VELOCITY = 0.9;
/** 指速度（カード/ms）→ 惰性で進む枚数の係数。 */
export const FLING_GAIN_MS = 850;
/** 一度に流す最大枚数（十数枚）。 */
export const FLING_MAX_CARDS = 14;
export const REEL_MIN_MS = 320;
export const REEL_MAX_MS = 1200;

/** 直近の指速度（px/ms、右向きが正）。離す直前に止まっていた・サンプル不足なら0。 */
export function releaseVelocity(samples: readonly PointerSample[], now: number): number {
  const last = samples[samples.length - 1];
  if (!last || now - last.t > IDLE_BEFORE_RELEASE_MS) return 0;
  let first = last;
  for (let i = samples.length - 1; i >= 0; i--) {
    const s = samples[i]!;
    if (last.t - s.t > VELOCITY_WINDOW_MS) break;
    first = s;
  }
  const dt = last.t - first.t;
  if (dt <= 0) return 0;
  const v = (last.x - first.x) / dt;
  return Number.isFinite(v) ? v : 0;
}

/**
 * 指を離した時の着地点（整数のカード数、現在位置からの相対）。
 * from: 離した時点の位置（カード単位、指で引いた分の小数）。velocityPx: 指速度（px/ms）。
 * 遅い指はnull（従来の1枚送り／戻すを使う）。速い指は向きに合わせて少なくとも2枚、最大FLING_MAX_CARDS枚。
 */
export function flingTarget(from: number, velocityPx: number, stepPx: number): number | null {
  if (!(stepPx > 0) || !Number.isFinite(velocityPx) || Math.abs(velocityPx) < FLING_MIN_VELOCITY) return null;
  const dir = velocityPx < 0 ? 1 : -1; // 指を左へ払う＝次のカード
  const cardsPerMs = Math.abs(velocityPx) / stepPx;
  const projected = Math.abs(from) * (Math.sign(from) === dir ? 1 : -1) + cardsPerMs * FLING_GAIN_MS;
  const count = Math.max(2, Math.min(FLING_MAX_CARDS, Math.round(projected)));
  return dir * count;
}

/** 慣性の所要時間。初速が指速度に近くなるよう（ease-out cubicの初速＝3×距離/時間）、短時間に収める。 */
export function reelDuration(from: number, to: number, velocityPx: number, stepPx: number): number {
  const dist = Math.abs(to - from);
  const cardsPerMs = stepPx > 0 ? Math.abs(velocityPx) / stepPx : 0;
  const ideal = cardsPerMs > 0 ? (3 * dist) / cardsPerMs : REEL_MAX_MS;
  return Math.round(Math.max(REEL_MIN_MS, Math.min(REEL_MAX_MS, ideal)));
}

/** 減速カーブ（ease-out cubic）。0→0、1→1で、終端の速度は0。 */
export function easeOutCubic(u: number): number {
  const c = Math.max(0, Math.min(1, u));
  return 1 - (1 - c) ** 3;
}

/** 経過時間elapsedでの位置。duration以降はちょうどto（整数）を返す。 */
export function reelAt(from: number, to: number, duration: number, elapsed: number): number {
  if (!(duration > 0) || elapsed >= duration) return to;
  return from + (to - from) * easeOutCubic(elapsed / duration);
}

/** 連続位置posを、中心の整数カード（base）とスロットのずらし量（shift∈(-0.5,0.5]）に分ける。 */
export function splitReel(pos: number): { base: number; shift: number } {
  const base = Math.round(pos);
  const shift = base - pos;
  return { base, shift: shift === 0 ? 0 : shift };
}

/** 端の不透明度（±1.3枚までは不透明、±1.9枚で消える）。流れる時に端でパッと消えないよう連続にする。 */
export function slotOpacity(pos: number): number {
  const a = Math.abs(pos);
  if (a <= 1.3) return 1;
  if (a >= 1.9) return 0;
  return Math.round(((1.9 - a) / 0.6) * 1000) / 1000;
}
