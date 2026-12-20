import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { shuffled, slotOffsets, snapStep, wrapIndex } from '../src/ui/draw';
import drawSource from '../src/ui/draw.ts?raw';
import appSource from '../src/ui/app.ts?raw';

const stylesCss = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf8');

function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('カードくじの並び（開く度に1回シャッフル・1作品1枚）', () => {
  it('シャッフルは全件をちょうど1回ずつ含み、入力を変更しない', () => {
    const items = Array.from({ length: 50 }, (_, i) => `movie:${i}`);
    const before = [...items];
    for (const seed of [1, 2, 3, 99]) {
      const out = shuffled(items, seeded(seed));
      expect(out).toHaveLength(items.length);
      expect(new Set(out)).toEqual(new Set(items));
    }
    expect(items).toEqual(before);
    expect(shuffled(items, seeded(1))).not.toEqual(items);
  });

  it('random()が1を返しても範囲外にならない', () => {
    expect(new Set(shuffled(['a', 'b', 'c'], () => 0.9999999999))).toEqual(new Set(['a', 'b', 'c']));
    expect(shuffled([], Math.random)).toEqual([]);
  });

  it('位置は循環する（左端の前は末尾、末尾の次は先頭。2件も循環）', () => {
    expect(wrapIndex(-1, 5)).toBe(4);
    expect(wrapIndex(5, 5)).toBe(0);
    expect(wrapIndex(-7, 5)).toBe(3);
    expect(wrapIndex(1, 2)).toBe(1);
    expect(wrapIndex(2, 2)).toBe(0);
    expect(wrapIndex(-1, 2)).toBe(1);
    expect(wrapIndex(3, 1)).toBe(0);
  });

  it('DOMのスロット数は件数によらず一定（1件は中央だけ、2件は両脇に相手、それ以上は5枚）', () => {
    expect(slotOffsets(1)).toEqual([0]);
    expect(slotOffsets(2)).toEqual([-1, 0, 1]);
    expect(slotOffsets(3)).toEqual([-2, -1, 0, 1, 2]);
    expect(slotOffsets(10_000)).toEqual([-2, -1, 0, 1, 2]);
  });

  it('離した位置か速さで1枚だけ送り、少しの移動は元へ戻す', () => {
    expect(snapStep(-100, 300, 0)).toBe(1);
    expect(snapStep(100, 300, 0)).toBe(-1);
    expect(snapStep(-30, 300, 0)).toBe(0);
    expect(snapStep(-30, 300, -1)).toBe(1);
    expect(snapStep(-5, 300, -2)).toBe(0);
  });
});

describe('カードくじの実装上の約束', () => {
  it('ランダムは直接詳細へ行かず、くじから選んだ時だけopenDetail(key, shelf-random)', () => {
    expect(appSource).toContain("openDraw<WorkKey>(");
    expect(appSource).not.toMatch(/shown\[Math\.floor\(Math\.random\(\)/);
    expect(appSource).toMatch(/onPick:[\s\S]{0,120}this\.openDetail\(key, 'shelf-random'\)/);
    expect(appSource).toMatch(/onClose: \(\) => this\.focusFid\('shelf-random'\)/);
  });

  it('裏面は作品名を持たず、表面は選んだ時（flip）にだけ生成する', () => {
    const back = drawSource.slice(drawSource.indexOf('const back = ()'), drawSource.indexOf('const slots ='));
    expect(back).not.toMatch(/title|renderFront|key/);
    expect(drawSource.match(/opts\.renderFront\(/g)).toHaveLength(1);
    const flip = drawSource.slice(drawSource.indexOf('const flip = ()'), drawSource.indexOf('const move = ('));
    expect(flip).toContain('opts.renderFront(');
  });

  it('上スワイプ直後のsynthetic click・指キャンセル・端末の戻るを扱う', () => {
    expect(drawSource).toContain('clickGuardUntil');
    expect(drawSource).toContain("'pointercancel'");
    expect(drawSource).toContain("'popstate'");
    expect(drawSource).toContain('history.pushState');
    expect(drawSource).toContain("e.key === 'ArrowUp'");
    expect(drawSource).toContain('このカードをめくる');
  });

  it('全画面・背景スクロール防止・reduced motion・既存ロゴの裏面', () => {
    expect(stylesCss).toMatch(/dialog\.draw \{[^}]*height: 100dvh/);
    expect(stylesCss).toMatch(/html\.draw-open,\s*html\.draw-open body \{[^}]*overflow: hidden/);
    expect(stylesCss).toMatch(/\.draw-stage \{[^}]*touch-action: none/);
    expect(stylesCss).toContain("url('/brand/atomiru.svg')");
    expect(stylesCss).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.draw-track\.snapping \.draw-card,\s*\.draw-inner \{\s*transition: none;/);
  });
});
