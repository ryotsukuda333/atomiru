import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  FIRST_HINT_DURATION_MS,
  FIRST_HINT_TEXT,
  FirstSwipeHint,
  firstHintKey,
  markHintSeen,
  readHintSeen,
} from '../src/ui/first-hint';
import appSource from '../src/ui/app.ts?raw';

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
    expect(stylesCss).not.toMatch(/\.ticket[^{]*\.first-hint|\.first-hint[^{]*\.ticket/);
  });
});
