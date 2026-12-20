import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  FIRST_HINT_DURATION_MS,
  FIRST_HINT_LINES,
  FIRST_HINT_TEXT,
  FirstSwipeHint,
  firstHintKey,
  markHintSeen,
  readHintSeen,
} from '../src/ui/first-hint';
import appSource from '../src/ui/app.ts?raw';
import hintSource from '../src/ui/first-hint.ts?raw';
import iconsSource from '../src/ui/icons.ts?raw';

const stylesCss = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf8');

function memStorage(init: Record<string, string> = {}): Storage & { data: Map<string, string> } {
  const data = new Map(Object.entries(init));
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  } as unknown as Storage & { data: Map<string, string> };
}

const broken = {
  getItem: () => {
    throw new Error('denied');
  },
  setItem: () => {
    throw new Error('denied');
  },
};

function harness(storage: Pick<Storage, 'getItem' | 'setItem'> | null, mode = 'shared') {
  let t = 1000;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let nextId = 1;
  const listeners = new Map<string, Set<() => void>>();
  const target = {
    addEventListener: (type: string, fn: () => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => void listeners.get(type)?.delete(fn),
  } as unknown as EventTarget;
  const hint = new FirstSwipeHint({
    mode,
    storage,
    now: () => t,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer: (id) => void timers.delete(id as number),
    target,
  });
  let removed = 0;
  const props = new Map<string, string>();
  const fakeEl = { style: { setProperty: (k: string, v: string) => void props.set(k, v) }, remove: () => void removed++ } as unknown as HTMLElement;
  let created = 0;
  const create = (): HTMLElement => {
    created++;
    return fakeEl;
  };
  return {
    hint,
    timers,
    listeners,
    props,
    create,
    get created() {
      return created;
    },
    get removed() {
      return removed;
    },
    advance: (ms: number) => {
      t += ms;
    },
    fire: (type: string) => [...(listeners.get(type) ?? [])].forEach((fn) => fn()),
    fireTimers: () => [...timers.values()].forEach((x) => x.fn()),
  };
}

describe('初回スワイプ案内', () => {
  it('初めてのブラウザでは1回だけ表示し、モード別の既読フラグを書く', () => {
    const s = memStorage();
    const x = harness(s, 'shared');
    expect(x.hint.offer(false)).toBe(true);
    expect(s.data.get(firstHintKey('shared'))).toBe('1');
    expect(s.data.has(firstHintKey('demo'))).toBe(false);
    // 次の訪問（新しいインスタンス）では出ない。
    expect(harness(s, 'shared').hint.offer(false)).toBe(false);
    // 別モードは独立。
    expect(harness(s, 'demo').hint.offer(false)).toBe(true);
  });

  it('既に判断がある利用者は既存扱い（表示せず既読にする）', () => {
    const s = memStorage();
    const x = harness(s);
    expect(x.hint.offer(true)).toBe(false);
    expect(s.data.get(firstHintKey('shared'))).toBe('1');
    expect(x.listeners.get('pointerdown')?.size ?? 0).toBe(0);
    expect(x.timers.size).toBe(0);
  });

  it('再描画（初回sync・書体読み込み）でも消えず、同じ要素を経過時間付きで付け直す', () => {
    const x = harness(memStorage());
    expect(x.hint.offer(false)).toBe(true);
    const a = x.hint.element(x.create);
    x.advance(1500);
    expect(x.hint.offer(false)).toBe(true);
    const b = x.hint.element(x.create);
    expect(b).toBe(a);
    expect(x.created).toBe(1);
    expect(x.props.get('--hint-elapsed')).toBe('-1500ms');
    expect(x.timers.size).toBe(1);
  });

  it('数秒で自動終了し、以後は表示しない', () => {
    const x = harness(memStorage());
    x.hint.offer(false);
    x.hint.element(x.create);
    expect([...x.timers.values()][0]!.ms).toBe(FIRST_HINT_DURATION_MS);
    expect(FIRST_HINT_DURATION_MS).toBeGreaterThanOrEqual(2000);
    expect(FIRST_HINT_DURATION_MS).toBeLessThanOrEqual(6000);
    x.fireTimers();
    expect(x.hint.active).toBe(false);
    expect(x.removed).toBe(1);
    expect(x.hint.offer(false)).toBe(false);
    expect(x.hint.element(x.create)).toBeNull();
  });

  it.each(['pointerdown', 'keydown', 'wheel', 'touchstart'])('入力（%s）で即解除し、購読とタイマーを片付ける', (type) => {
    const x = harness(memStorage());
    x.hint.offer(false);
    x.hint.element(x.create);
    x.fire(type);
    expect(x.hint.active).toBe(false);
    expect(x.removed).toBe(1);
    expect(x.timers.size).toBe(0);
    for (const set of x.listeners.values()) expect(set.size).toBe(0);
  });

  it('ストレージ不可でも例外にならず、このページ内で1回だけ', () => {
    expect(readHintSeen(broken, 'shared')).toBeNull();
    expect(() => markHintSeen(broken, 'shared')).not.toThrow();
    const x = harness(broken);
    expect(x.hint.offer(false)).toBe(true);
    x.hint.dismiss();
    expect(x.hint.offer(false)).toBe(false);
    const y = harness(null);
    expect(y.hint.offer(false)).toBe(true);
  });

  it('文言は短く「右にスワイプ」「あとで観る」を含む', () => {
    expect(FIRST_HINT_TEXT).toContain('右にスワイプ');
    expect(FIRST_HINT_TEXT).toContain('あとで観る');
    expect(FIRST_HINT_TEXT.length).toBeLessThanOrEqual(30);
  });

  it('文言は意味の区切りで2行（「」のカギ括弧）、各行は短い', () => {
    expect(FIRST_HINT_LINES).toEqual(['気になる作品は右にスワイプ', '「あとで観る」に追加']);
    expect(FIRST_HINT_TEXT).toBe(FIRST_HINT_LINES.join(''));
    // 360px幅（ステージ内側約312px・15px字）でも1行に収まる長さ。
    for (const line of FIRST_HINT_LINES) expect(line.length).toBeLessThanOrEqual(14);
    expect(FIRST_HINT_TEXT).not.toMatch(/[『』]/);
  });
});

describe('初回案内の組み込み（回帰）', () => {
  it('操作できるカードのときだけ、判断の有無を渡して案内を出す', () => {
    expect(appSource).toMatch(/!this\.busy && !this\.limitReached && this\.canExplore\(\) && this\.firstHint\.offer\(\(this\.snap\?\.counts\.total \?\? 0\) > 0\)/);
    // カード（transformを持つ要素）ではなくステージに重ねる。
    expect(appSource).toMatch(/if \(hint\) stage\.append\(hint\)/);
  });

  it('CSS: pointer-eventsなし・カードの外側の層・reduced motionは静止', () => {
    const block = stylesCss.match(/\.first-hint \{[^}]*\}/)?.[0] ?? '';
    expect(block).toContain('pointer-events: none');
    expect(block).toContain('position: absolute');
    expect(block).toContain('var(--hint-elapsed)');
    expect(stylesCss).toMatch(/@keyframes first-hint-lean[\s\S]*?rotate\(10deg\)/);
    expect(stylesCss).toMatch(/\.first-hint\.still,\s*\.first-hint\.still \.first-hint-mark \{\s*animation: none;/);
    expect(stylesCss).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.first-hint,\s*\.first-hint \.first-hint-mark \{\s*animation: none;/);
    // 案内の層自体はカードの中に置かない（カードを動かすのは下の:hasセレクタだけ）。
    expect(stylesCss).not.toMatch(/\.ticket[^{]*\.first-hint/);
  });

  it('ハートと矢印は文字でなく自作SVG（同じ24のviewBox）', () => {
    expect(hintSource).not.toMatch(/[♥→]'/);
    expect(hintSource).toContain("icon('arrow')");
    expect(hintSource).toContain("icon('heart')");
    expect(iconsSource).toMatch(/arrow: \[\['path', \{ d: 'M3 12h17M14 5\.5l6\.5 6\.5-6\.5 6\.5' \}\]\]/);
    expect(iconsSource).toContain("svg.setAttribute('viewBox', '0 0 24 24')");
  });

  it('CSS: カードほぼ全面の見やすい暗幕と、大きな矢印・ハート・案内文', () => {
    const block = stylesCss.match(/\.first-hint \{[^}]*\}/)?.[0] ?? '';
    expect(block).toContain('inset-inline: 0');
    expect(block).toMatch(/background: rgb\(12 12 12 \/ 0\.7\)/);
    expect(block).toContain('border-radius: var(--card-radius)');
    expect(stylesCss).toMatch(/\.first-hint-arrow \.icon \{[^}]*width: 84px;/);
    expect(stylesCss).toMatch(/\.first-hint-mark \{[^}]*width: 68px;/);
    expect(stylesCss).toMatch(/\.first-hint-text \{[^}]*font-size: 1\.125rem;/);
    // ハートは右へ（矢印の先端まで）大きく動く。
    expect(stylesCss).toMatch(/@keyframes first-hint-lean[\s\S]*?translateX\(116px\) rotate\(10deg\)/);
  });

  it('CSS: 案内はカードの上下中央付近、行は語の途中で折らない（「る」の孤立・題名との重なり回帰）', () => {
    const block = stylesCss.match(/\.first-hint \{[^}]*\}/)?.[0] ?? '';
    expect(block).toContain('inset-block: 0');
    expect(block).toContain('justify-content: center');
    expect(block).not.toMatch(/bottom:/);
    const line = stylesCss.match(/\.first-hint-line \{[^}]*\}/)?.[0] ?? '';
    expect(line).toContain('display: block');
    expect(line).toContain('word-break: keep-all');
    expect(line).toContain('overflow-wrap: anywhere');
  });

  it('CSS: 実カードも右へ少し動いて戻る（個別translate/rotate・transform不使用・動きを減らす設定では無し）', () => {
    const media = stylesCss.match(/@media \(prefers-reduced-motion: no-preference\) \{[\s\S]*?\n\}/)?.[0] ?? '';
    const sel = '.swipe-stage:has(> .first-hint:not(.still)) > .ticket';
    expect(media).toContain(`${sel}:not(.ticket-peek):not(.dragging):not(.leaving) {\n    animation: first-hint-card-nudge 1400ms ease-in-out 300ms 2 both;`);
    // 入場アニメーションを上書きで消さない。
    expect(media).toContain(`${sel}.enter:not(.ticket-peek):not(.dragging):not(.leaving) {\n    animation: ticket-enter 120ms ease-out, first-hint-card-nudge`);
    // 揺れのルールはこのmedia内だけ。
    expect(stylesCss.replace(media, '')).not.toMatch(/animation:[^;]*first-hint-card-nudge/);
    const kf = stylesCss.match(/@keyframes first-hint-card-nudge \{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(kf).not.toContain('transform');
    const xs = [...kf.matchAll(/translate: (-?\d+)px 0/g)].map((m) => Number(m[1]));
    expect(xs.length).toBeGreaterThan(0);
    for (const x of xs) expect(x).toBeGreaterThanOrEqual(0);
    for (const x of xs) expect(x).toBeLessThanOrEqual(12);
    for (const m of kf.matchAll(/rotate: (-?[\d.]+)deg/g)) expect(Math.abs(Number(m[1]))).toBeLessThanOrEqual(1);
    expect(kf).toMatch(/0%,\s*100% \{\s*translate: 0 0;\s*rotate: 0deg;/);
    // 横スクロールを出さない。
    expect(stylesCss).toContain('overflow-x: clip');
  });
});

describe('初回案内の終了通知（T92回帰）', () => {
  const mk = (onDone: () => void, seen = false) => {
    const timers: (() => void)[] = [];
    const listeners = new Map<string, () => void>();
    const hint = new FirstSwipeHint({
      mode: 'shared',
      storage: memStorage(seen ? { [firstHintKey('shared')]: '1' } : {}),
      setTimer: (fn) => timers.push(fn),
      clearTimer: () => undefined,
      target: {
        addEventListener: (t: string, fn: () => void) => void listeners.set(t, fn),
        removeEventListener: () => undefined,
      } as unknown as EventTarget,
      onDone,
    });
    return { hint, timers, listeners };
  };

  it('時間切れ・入力で1回だけonDoneを呼ぶ（予告編の待機を自動で始めるため）', () => {
    let n = 0;
    const a = mk(() => n++);
    expect(a.hint.offer(false)).toBe(true);
    a.timers[0]!();
    a.hint.dismiss();
    expect(n).toBe(1);
    let m = 0;
    const b = mk(() => m++);
    b.hint.offer(false);
    b.listeners.get('pointerdown')!();
    expect(m).toBe(1);
  });

  it('表示しなかった（既読）時は呼ばない', () => {
    let n = 0;
    const a = mk(() => n++, true);
    expect(a.hint.offer(false)).toBe(false);
    a.hint.dismiss();
    expect(n).toBe(0);
  });

  it('appは案内終了で予告編を再評価する', () => {
    expect(appSource).toMatch(/new FirstSwipeHint\(\{[^}]*onDone: \(\) => this\.trailer\.evaluate\(\)/);
  });
});
