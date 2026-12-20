import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  FLING_MAX_CARDS,
  REEL_MAX_MS,
  REEL_MIN_MS,
  easeOutCubic,
  flingTarget,
  reelAt,
  reelDuration,
  releaseVelocity,
  slotOpacity,
  splitReel,
} from '../src/ui/draw-reel';
import { wrapIndex } from '../src/ui/draw';
import drawSource from '../src/ui/draw.ts?raw';

const stylesCss = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf8');
const STEP = 300;

describe('リール：直近の指速度', () => {
  it('直近100msの移動だけで測り、古い動きは無視する', () => {
    const samples = [
      { x: 0, t: 0 },
      { x: 10, t: 200 },
      { x: 110, t: 250 },
      { x: 210, t: 300 },
    ];
    expect(releaseVelocity(samples, 300)).toBeCloseTo(2, 5);
  });

  it('離す直前に止まっていた・サンプル不足・時間差0は0', () => {
    expect(releaseVelocity([{ x: 0, t: 0 }, { x: 300, t: 50 }], 200)).toBe(0);
    expect(releaseVelocity([], 0)).toBe(0);
    expect(releaseVelocity([{ x: 5, t: 10 }], 10)).toBe(0);
    expect(releaseVelocity([{ x: 0, t: 10 }, { x: 50, t: 10 }], 10)).toBe(0);
  });

  it('左へ払うと負、右へ払うと正', () => {
    expect(releaseVelocity([{ x: 300, t: 0 }, { x: 0, t: 100 }], 100)).toBeLessThan(0);
    expect(releaseVelocity([{ x: 0, t: 0 }, { x: 300, t: 100 }], 100)).toBeGreaterThan(0);
  });
});

describe('リール：着地点（整数・向き・枚数）', () => {
  it('遅い指はnull（従来のゆっくり1枚に任せる）', () => {
    expect(flingTarget(0.2, -0.5, STEP)).toBeNull();
    expect(flingTarget(-0.2, 0.3, STEP)).toBeNull();
    expect(flingTarget(0, Number.NaN, STEP)).toBeNull();
    expect(flingTarget(0, -3, 0)).toBeNull();
  });

  it('左へ速く払うと次方向（正）、右へ払うと前方向（負）に複数枚', () => {
    const left = flingTarget(0.3, -1.2, STEP)!;
    const right = flingTarget(-0.3, 1.2, STEP)!;
    expect(left).toBeGreaterThanOrEqual(2);
    expect(right).toBeLessThanOrEqual(-2);
  });

  it('速いほど多く流れ、十数枚で頭打ち。常に整数', () => {
    const counts = [1, 2, 3, 5, 10, 100].map((v) => flingTarget(0.2, -v, STEP)!);
    for (let i = 1; i < counts.length; i++) expect(counts[i]!).toBeGreaterThanOrEqual(counts[i - 1]!);
    expect(counts[2]!).toBeGreaterThanOrEqual(6);
    expect(counts.at(-1)).toBe(FLING_MAX_CARDS);
    for (const c of counts) expect(Number.isInteger(c)).toBe(true);
  });
});

describe('リール：滑らかな減速とピタッと停止', () => {
  it('ease-out：0で0、1で1、単調増加、終端の傾きは0', () => {
    expect(easeOutCubic(0)).toBe(0);
    expect(easeOutCubic(1)).toBe(1);
    expect(easeOutCubic(-1)).toBe(0);
    expect(easeOutCubic(2)).toBe(1);
    let prev = 0;
    for (let u = 0.05; u <= 1; u += 0.05) {
      const y = easeOutCubic(u);
      expect(y).toBeGreaterThanOrEqual(prev);
      prev = y;
    }
    expect(easeOutCubic(1) - easeOutCubic(0.999)).toBeLessThan(1e-6);
  });

  it('所要時間は短時間の範囲に収まる', () => {
    expect(reelDuration(0, 14, 100, STEP)).toBe(REEL_MIN_MS);
    expect(reelDuration(0, 14, 0, STEP)).toBe(REEL_MAX_MS);
    const d = reelDuration(0.3, 6, -2, STEP);
    expect(d).toBeGreaterThanOrEqual(REEL_MIN_MS);
    expect(d).toBeLessThanOrEqual(REEL_MAX_MS);
  });

  it('途中は始点と終点の間を単調に進み、終了時刻以降は整数ちょうど', () => {
    const from = 0.4;
    const to = 9;
    const dur = 800;
    let prev = from;
    for (let t = 0; t < dur; t += 16) {
      const p = reelAt(from, to, dur, t);
      expect(p).toBeGreaterThanOrEqual(prev);
      expect(p).toBeLessThanOrEqual(to);
      prev = p;
    }
    expect(reelAt(from, to, dur, dur)).toBe(to);
    expect(reelAt(from, to, dur, dur + 500)).toBe(to);
    expect(reelAt(from, -7, 0, 0)).toBe(-7);
  });

  it('連続位置は中央整数＋ずらし量に分かれ、停止位置ではずらし0（中央1枚）', () => {
    expect(splitReel(3)).toEqual({ base: 3, shift: 0 });
    expect(splitReel(-2)).toEqual({ base: -2, shift: 0 });
    for (const p of [0.1, 0.49, 0.51, 4.7, -3.3, -0.6]) {
      const { base, shift } = splitReel(p);
      expect(Number.isInteger(base)).toBe(true);
      expect(Math.abs(shift)).toBeLessThanOrEqual(0.5);
      expect(base - shift).toBeCloseTo(p, 10);
    }
  });

  it('停止時の選択（index）は着地点で循環し、カウンタと一致する', () => {
    // 停止時：index = wrapIndex(start + target, n)、カウンタは index + 1。
    expect(wrapIndex(3 + 14, 5)).toBe(2);
    expect(wrapIndex(0 - 9, 4)).toBe(3);
    expect(wrapIndex(1 + 13, 2)).toBe(0);
    expect(drawSource).toMatch(/index = wrapIndex\(start \+ target, n\);[\s\S]{0,80}renderState\(\);/);
    expect(drawSource).toContain('counter.textContent = `${index + 1}枚目 / ${n}枚`');
  });

  it('端の不透明度は連続（静止時は±1が見え、±2は隠れる）', () => {
    expect(slotOpacity(0)).toBe(1);
    expect(slotOpacity(1)).toBe(1);
    expect(slotOpacity(-2)).toBe(0);
    expect(slotOpacity(1.6)).toBeGreaterThan(0);
    expect(slotOpacity(1.6)).toBeLessThan(1);
  });
});

describe('リール：実装上の約束（副作用・破棄）', () => {
  const fling = drawSource.slice(drawSource.indexOf('const fling = ('), drawSource.indexOf('const snapBack = ('));

  it('rAFで回し、閉じた後は止める（cancelAnimationFrame・closedチェック）', () => {
    expect(fling).toContain('requestAnimationFrame(tick)');
    expect(fling).toContain('if (closed) return;');
    const finalize = drawSource.slice(drawSource.indexOf('function finalize()'));
    expect(finalize).toMatch(/cancelAnimationFrame\(reelRaf\)/);
  });

  it('裏面は再利用し、流す間に表面を作らない（DOMを増やさない）', () => {
    expect(fling).not.toContain('renderFront');
    expect(fling).not.toMatch(/\bh\(|append|createElement/);
    expect(fling).toContain('removeFront()');
  });

  it('reduced motionではrAFを使わず即座に着地', () => {
    expect(fling).toMatch(/if \(!motion\) \{\s*settle\(\);\s*return;/);
  });

  it('遅い指は従来の1枚送り（snapStep）に残す', () => {
    expect(drawSource).toMatch(/if \(target !== null\) \{[\s\S]{0,80}fling\(/);
    expect(drawSource).toContain('snapStep(d.dx, d.step');
  });

  it('慣性中はCSS transitionを挟まない', () => {
    expect(stylesCss).toMatch(/\.draw-track\.reeling \.draw-card \{[^}]*transition: none/);
  });
});
