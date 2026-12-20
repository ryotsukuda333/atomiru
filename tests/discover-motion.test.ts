import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildQueue, reshuffleQueue, resolveCurrentKey, type WorkKey } from '../src/domain/index';
import { FLY_OUT_DURATION_MS, FLY_OUT_EASING, flyOutPlan } from '../src/ui/app';
import appSource from '../src/ui/app.ts?raw';

const stylesCss = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf8');

function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const k = (s: string): WorkKey => s as WorkKey;

describe('reshuffleQueue（種類・ジャンルの実変更時の引き直し）', () => {
  const order = ['movie:1', 'movie:2', 'tv:1', 'movie:3', 'tv:2', 'movie:4'].map(k);

  it('未判断候補だけを先頭に並べ替え、残りは元の順で後ろに続く（長さ・集合は不変、入力は変更しない）', () => {
    const queue = ['movie:2', 'movie:3', 'movie:4'].map(k);
    const before = [...order];
    const out = reshuffleQueue(order, queue, null, seeded(7));
    expect(order).toEqual(before);
    expect(out).toHaveLength(order.length);
    expect(new Set(out)).toEqual(new Set(order));
    expect(new Set(out.slice(0, 3))).toEqual(new Set(queue));
    expect(out.slice(3)).toEqual(['movie:1', 'tv:1', 'tv:2']);
  });

  it('別候補があれば必ず現在の作品と異なる先頭になる（映画→アニメのように両方に入る作品でも）', () => {
    const queue = ['movie:1', 'movie:2', 'movie:3'].map(k);
    for (let seed = 0; seed < 200; seed++) {
      const out = reshuffleQueue(order, queue, k('movie:2'), seeded(seed));
      expect(out[0]).not.toBe('movie:2');
      expect(queue).toContain(out[0]);
      expect(new Set(out.slice(0, 3))).toEqual(new Set(queue));
    }
    // 乱数が常に先頭へ現在の作品を戻す場合でも入れ替える。
    const out = reshuffleQueue(order, ['movie:1', 'movie:2'].map(k), k('movie:1'), () => 0.99);
    expect(out[0]).toBe('movie:2');
  });

  it('候補が2件なら毎回もう一方から始まる', () => {
    for (let seed = 0; seed < 50; seed++) {
      expect(reshuffleQueue(order, ['tv:1', 'tv:2'].map(k), k('tv:2'), seeded(seed))[0]).toBe('tv:1');
    }
  });

  it('1件ならその作品のまま（現在の作品でも維持）、0件なら順列は変わらない', () => {
    expect(reshuffleQueue(order, [k('tv:1')], k('tv:1'), seeded(1))[0]).toBe('tv:1');
    expect(reshuffleQueue(order, [], k('tv:1'), seeded(1))).toEqual(order);
  });

  it('現在の作品が新しい候補に無ければ先頭はそのまま候補のどれか', () => {
    const out = reshuffleQueue(order, ['tv:1', 'tv:2'].map(k), k('movie:1'), seeded(3));
    expect(['tv:1', 'tv:2']).toContain(out[0]);
  });

  it('引き直した順列でも判断済みは出ず、判断後は引き直した順に次へ進む', () => {
    const works = order.map((key) => ({ key, isJapaneseAnime: false, genreIds: null }));
    const decided = new Set([k('movie:3')]);
    const queue = buildQueue({ orderKeys: order, works, filter: 'movie', decidedKeys: decided });
    const deck = reshuffleQueue(order, queue, k('movie:1'), seeded(11));
    const q2 = buildQueue({ orderKeys: deck, works, filter: 'movie', decidedKeys: decided });
    expect(q2).not.toContain('movie:3');
    expect(q2).toEqual(deck.slice(0, queue.length));
    const first = q2[0]!;
    const afterDecide = buildQueue({ orderKeys: deck, works, filter: 'movie', decidedKeys: new Set([...decided, first]) });
    expect(resolveCurrentKey(deck, afterDecide, first)).toBe(q2[1]);
    // 再描画（同じ入力）では順番は変わらない。
    expect(buildQueue({ orderKeys: deck, works, filter: 'movie', decidedKeys: decided })).toEqual(q2);
  });

  it('不正な乱数は拒否する', () => {
    expect(() => reshuffleQueue(order, ['movie:1', 'movie:2'].map(k), k('movie:1'), () => 1)).toThrow();
  });
});

describe('flyOutPlan（投げるような送り出し）', () => {
  const base = { rectWidth: 320, cardWidth: 320, cardHeight: 520, viewportWidth: 390 } as const;

  function finalBox(plan: ReturnType<typeof flyOutPlan>, restLeft: number): { left: number; right: number } {
    const rad = (Math.abs(plan.toRotate) * Math.PI) / 180;
    const half = (base.cardWidth / 2) * Math.cos(rad) + (base.cardHeight / 2) * Math.sin(rad);
    const center = restLeft + base.cardWidth / 2 + plan.targetX;
    return { left: center - half, right: center + half };
  }

  it('約350ms・初速あり後半加速のcubic-bezier（加速カーブは維持）', () => {
    const p = flyOutPlan({ ...base, dir: 1, offset: 0, rectLeft: 35 });
    expect(p.duration).toBe(FLY_OUT_DURATION_MS);
    expect(FLY_OUT_DURATION_MS).toBe(350);
    expect(p.easing).toBe(FLY_OUT_EASING);
    expect(FLY_OUT_EASING.replace(/\s/g, '')).toBe('cubic-bezier(.35,.16,.65,.65)');
  });

  it('指を離した位置と傾きから始め、傾きを少し増しつつ軽く上へ抜ける', () => {
    const offset = 150;
    const p = flyOutPlan({ ...base, dir: 1, offset, rectLeft: 35 + offset });
    expect(p.from).toBe(`translate(${offset}px, 0px) rotate(2.5deg)`);
    expect(p.toRotate).toBeGreaterThan(p.fromRotate);
    expect(p.toRotate).toBeLessThanOrEqual(24);
    expect(p.targetY).toBeLessThan(0);
    expect(p.targetY).toBeGreaterThanOrEqual(-64);
    const left = flyOutPlan({ ...base, dir: -1, offset: -150, rectLeft: 35 - 150 });
    expect(left.toRotate).toBeLessThan(left.fromRotate);
    expect(left.targetY).toBeLessThan(0);
  });

  for (const [dir, offset] of [
    [1, 0],
    [1, 160],
    [-1, 0],
    [-1, -160],
  ] as const) {
    it(`画面外へ実際に抜ける距離＋少しだけ動く（dir=${dir}, offset=${offset}）`, () => {
      const restLeft = 35;
      const p = flyOutPlan({ ...base, dir, offset, rectLeft: restLeft + offset });
      expect(Math.sign(p.targetX - offset)).toBe(dir);
      const box = finalBox(p, restLeft);
      if (dir > 0) {
        expect(box.left).toBeGreaterThanOrEqual(base.viewportWidth);
        expect(box.left - base.viewportWidth).toBeLessThanOrEqual(24);
      } else {
        expect(box.right).toBeLessThanOrEqual(0);
        expect(-box.right).toBeLessThanOrEqual(24);
      }
    });
  }
});

describe('探す画面の操作ボタン', () => {
  it('スキップボタンは×記号なしで文字を中央に置く。あとで観るのハートとパンの×は維持', () => {
    const skipBlock = appSource.slice(appSource.indexOf("class: 'act skip'"), appSource.indexOf("class: 'act save'"));
    expect(skipBlock).not.toContain("icon('cross')");
    expect(skipBlock).not.toContain('act-symbol');
    expect(skipBlock).toContain("'スキップ'");
    expect(appSource).toContain("h('span', { class: 'act-symbol', 'aria-hidden': 'true' }, icon('heart')), 'あとで観る'");
    // カード上のスキップ札（×バッジ）・背景の×・棚の×は残す。
    expect(appSource).toContain("h('span', { class: 'swipe-symbol' }, '×')");
    expect(appSource).toContain("'× スキップ'");
    expect(appSource).toContain("'poster-remove-dot', 'aria-hidden': 'true' }, icon('cross')");
    expect(stylesCss).toMatch(/\.act\.skip\s*\{[^}]*justify-content:\s*center/);
  });

  it('右上の評価はD案: 帯・枠・背景なしで星だけを水平に、21px・間隔4px・銅銀金・濃い細い影', () => {
    const block = (sel: string): string => stylesCss.match(new RegExp(`\\n${sel.replace(/[.]/g, '\\.')} \\{[^}]*\\}`))![0];
    const ribbon = block('.rating-ribbon');
    expect(ribbon).toMatch(/top: 18px;/);
    expect(ribbon).toMatch(/right: 18px;/);
    expect(ribbon).toMatch(/background: none;/);
    expect(ribbon).toMatch(/border: 0;/);
    expect(ribbon).toMatch(/pointer-events: none;/);
    expect(ribbon).not.toMatch(/rotate|transform|right: -/);
    expect(stylesCss).not.toMatch(/--ribbon-bg|--ribbon-line/);
    const stars = block('.rating-ribbon .stars');
    expect(stars).toMatch(/--star-color: #e49b73;/);
    expect(stars).toMatch(/gap: 4px;/);
    expect(stars).toMatch(/filter: drop-shadow\(0 0 0\.75px rgba\(10, 8, 6, 0\.95\)\)/);
    expect(block('.rating-ribbon .stars-silver')).toMatch(/--star-color: #e3eaf1;/);
    expect(block('.rating-ribbon .stars-gold')).toMatch(/--star-color: #ffce57;/);
    expect(block('.rating-ribbon .star')).toMatch(/width: 21px;\s*height: 21px;/);
    // 読み上げ（星の数と銅銀金）と詳細の点数・件数は保持。
    const fn = appSource.slice(appSource.indexOf('private ratingRibbon('), appSource.indexOf('private netflixAnchor('));
    expect(fn).toContain("role: 'img'");
    expect(fn).toContain("'aria-label': r.starLabel");
    expect(appSource).toContain("sec.append(this.ratingEl('p', rating, 'rating detail-rating'))");
  });

  it('カードの通常枠線・評価による内枠／角装飾は無く、右上の星・focus・スワイプ色は維持', () => {
    expect(appSource).not.toMatch(/tierFrame|tier-frame|tier-corner|tier-\$\{/);
    expect(stylesCss).not.toMatch(/\.tier-|tier-ink/);
    const ticket = stylesCss.match(/\n\.ticket \{[^}]*\}/)![0];
    expect(ticket).toMatch(/border:\s*0;/);
    expect(ticket).toMatch(/outline:\s*1px solid transparent/);
    expect(stylesCss).toMatch(/\.ticket\[data-lean='save'\] \{\s*outline-color: var\(--save\)/);
    expect(stylesCss).toMatch(/\.ticket\[data-lean='skip'\] \{\s*outline-color: var\(--skip\)/);
    expect(stylesCss).toContain('.ticket:focus-visible::after');
    expect(stylesCss).toMatch(/\.ticket:focus-visible \{[^}]*outline-style: solid/);
    expect(stylesCss).not.toMatch(/\.ticket:focus-visible \{[^}]*outline: none/);
    expect(appSource).toContain('private ratingRibbon(');
    expect(stylesCss).toContain('.rating-ribbon {');
  });

  it('送り出しは減速モーション設定では使わず、busy中の再操作を止める', () => {
    expect(appSource).toContain('!prefersReducedMotion()');
    expect(appSource).toMatch(/if \(this\.busy \|\| !storage \|\| !snap \|\| !key/);
  });

  it('種類・ジャンルの実変更時だけ引き直す（同じ値の再選択では引き直さない）', () => {
    const filterFn = appSource.slice(appSource.indexOf('private async changeFilter'), appSource.indexOf('private changeGenre'));
    expect(filterFn).toMatch(/filter === this\.filter\) return;[\s\S]*this\.reshuffleDeck\(\)/);
    const genreFn = appSource.slice(appSource.indexOf('private changeGenre'), appSource.indexOf('private resetFilters'));
    expect(genreFn).toMatch(/genre === this\.genre\) return;[\s\S]*this\.reshuffleDeck\(\)/);
  });
});
