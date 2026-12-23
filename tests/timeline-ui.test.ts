import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  TIMELINE_API,
  TIMELINE_PREF_KEY,
  TIMELINE_PREF_NOTE,
  postTimelineEvent,
  readTimelinePref,
  shouldPostTimeline,
  timelineLink,
  writeTimelinePref,
} from '../src/ui/timeline';

function memStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

const broken = {
  getItem: () => { throw new Error('denied'); },
  setItem: () => { throw new Error('quota'); },
  removeItem: () => { throw new Error('denied'); },
};

describe('タイムライン参加設定', () => {
  it('既定オフで、"1"の時だけオン', () => {
    const s = memStorage();
    expect(readTimelinePref(s)).toBe(false);
    expect(readTimelinePref(null)).toBe(false);
    s.map.set(TIMELINE_PREF_KEY, 'true');
    expect(readTimelinePref(s)).toBe(false);
    expect(writeTimelinePref(s, true)).toBe(true);
    expect(s.map.get('atomiru-timeline-v1')).toBe('1');
    expect(readTimelinePref(s)).toBe(true);
    expect(writeTimelinePref(s, false)).toBe(true);
    expect(s.map.has(TIMELINE_PREF_KEY)).toBe(false);
  });

  it('保存不可なら参加にならない（例外を出さない）', () => {
    expect(readTimelinePref(broken)).toBe(false);
    expect(writeTimelinePref(broken, true)).toBe(false);
    expect(writeTimelinePref(broken, false)).toBe(false);
    expect(writeTimelinePref(null, true)).toBe(false);
  });

  it('説明文は公開・7日・匿名・削除されないこと・送らない物を明記する', () => {
    for (const w of ['作品ID', '受信時刻', '公開', '7日', '匿名', 'スキップ', '履歴', '同期', '消えません']) {
      expect(TIMELINE_PREF_NOTE).toContain(w);
    }
  });
});

describe('送信の条件', () => {
  it('shared・新しい保存・参加中の時だけ', () => {
    expect(shouldPostTimeline({ mode: 'shared', status: 'saved', enabled: true })).toBe(true);
    expect(shouldPostTimeline({ mode: 'shared', status: 'saved', enabled: false })).toBe(false);
    expect(shouldPostTimeline({ mode: 'shared', status: 'skipped', enabled: true })).toBe(false);
    expect(shouldPostTimeline({ mode: 'demo', status: 'saved', enabled: true })).toBe(false);
  });

  it('appは探すの保存成功後にだけ送る（取り込み・削除・取消・設定からは送らない）', () => {
    const src = readFileSync(new URL('../src/ui/app.ts', import.meta.url), 'utf8');
    const calls = [...src.matchAll(/postTimelineEvent\(/g)];
    expect(calls).toHaveLength(1);
    const at = calls[0]!.index!;
    const decideStart = src.indexOf('private async decide(');
    const okBranch = src.indexOf('if (result.ok) {', decideStart);
    const failBranch = src.indexOf('} else {', okBranch);
    expect(at).toBeGreaterThan(okBranch);
    expect(at).toBeLessThan(failBranch);
    expect(src.slice(okBranch, at)).toContain('shouldPostTimeline({ mode: this.mode, status');
  });
});

describe('postTimelineEvent', () => {
  it('同一オリジンへ作品IDだけを、Cookie・参照元なしのkeepaliveで1回送る', () => {
    const fetchPort = vi.fn(() => Promise.resolve({ ok: true, status: 204 } as Response));
    postTimelineEvent(fetchPort, 'movie:603');
    expect(fetchPort).toHaveBeenCalledTimes(1);
    const [url, init] = fetchPort.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(TIMELINE_API);
    expect(url.startsWith('/')).toBe(true);
    expect(init).toMatchObject({ method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer', keepalive: true });
    expect(JSON.parse(init.body as string)).toEqual({ key: 'movie:603' });
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
  });

  it('失敗しても例外を出さず再送しない', async () => {
    const rejecting = vi.fn(() => Promise.reject(new TypeError('offline')));
    expect(() => postTimelineEvent(rejecting, 'tv:1')).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    expect(rejecting).toHaveBeenCalledTimes(1);
    const throwing = vi.fn(() => { throw new Error('no fetch'); });
    expect(() => postTimelineEvent(throwing, 'tv:1')).not.toThrow();
    expect(throwing).toHaveBeenCalledTimes(1);
  });
});

describe('ヘッダーのリンク', () => {
  it('/timelineへの名前付き44pxアイコンリンク', () => {
    expect(typeof timelineLink).toBe('function');
    const src = readFileSync(new URL('../src/ui/timeline.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/h\(\s*'a',\s*\{ href: TIMELINE_PATH, class: 'header-button'.*'aria-label': 'みんなのタイムライン'/s);
    expect(src).toContain("icon('timeline')");
    expect(src).toContain("TIMELINE_PATH = '/timeline'");
  });

  it('sharedだけ、ベルの左に置く', () => {
    const src = readFileSync(new URL('../src/ui/app.ts', import.meta.url), 'utf8');
    expect(src).toContain("this.mode === 'shared' ? timelineLink() : null, this.noticesButton, this.settingsButton");
  });
});
