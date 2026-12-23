// タイムライン詳細の「あとで観るに追加」（実fake IDB）。通信はしない。
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { openMiruStorage, METADATA_TTL_MS } from '../src/storage/store';
import { initTimelineSave, readSource, saveToShelf } from '../src/timeline-save';

const NOW = Date.parse('2026-12-23T05:00:00Z');
const SRC_AT = '2026-12-20T03:00:00.000Z';

// Vitestはnode環境（documentなし）なので、使う分だけの最小スタブ。
class StubButton {
  dataset: Record<string, string> = {};
  textContent = '';
  disabled = false;
  hidden = false;
  attrs = new Map<string, string>();
  classes = new Set<string>();
  classList = { add: (c: string) => void this.classes.add(c), contains: (c: string) => this.classes.has(c) };
  private listeners: Array<() => void> = [];
  addEventListener(type: string, fn: () => void): void {
    if (type === 'click') this.listeners.push(fn);
  }
  click(): void {
    if (this.disabled) return;
    for (const fn of this.listeners) fn();
  }
  setAttribute(k: string, v: string): void { this.attrs.set(k, v); }
  removeAttribute(k: string): void { this.attrs.delete(k); }
  getAttribute(k: string): string | null { return this.attrs.get(k) ?? null; }
}

let current: { btn: StubButton; status: { textContent: string } } | null = null;
const document = {
  querySelector(sel: string): unknown {
    if (!current) return null;
    if (sel === 'button.tl-save') return current.btn;
    if (sel === '.tl-save-status') return current.status;
    return null;
  },
} as unknown as Document;

function button(extra: Record<string, string> = {}): HTMLElement {
  const b = new StubButton();
  const data: Record<string, string> = {
    key: 'movie:550', title: 'ファイト・クラブ', posterPath: '/abc123.jpg', mediaType: 'movie', year: '1999',
    overview: 'あらすじ', anime: '0', sourceFetchedAt: SRC_AT, ...extra,
  };
  Object.assign(b.dataset, data);
  b.textContent = 'あとで観るに追加';
  current = { btn: b, status: { textContent: '' } };
  return b as unknown as HTMLElement;
}

const open = () => openMiruStorage({ indexedDB: new IDBFactory(), dbName: 'miru-swipe-shared', now: () => NOW });

describe('timeline-save', () => {
  it('data属性からWorkと元取得時刻を作る（不正はnull）', () => {
    const s = readSource(button())!;
    expect(s.sourceFetchedAt).toBe(SRC_AT);
    expect(s.work).toMatchObject({ key: 'movie:550', id: 550, mediaType: 'movie', title: 'ファイト・クラブ', posterPath: '/abc123.jpg', year: 1999, isJapaneseAnime: false });
    expect(readSource(button({ mediaType: 'tv' }))).toBeNull();
    expect(readSource(button({ sourceFetchedAt: 'x' }))).toBeNull();
    expect(readSource(button({ anime: '' }))).toBeNull();
    expect(readSource(button({ posterPath: '//evil/x.jpg' }))!.work.posterPath).toBeNull();
  });

  it('未判断→保存。metadata期限は元取得時刻から（延長しない）。2回目は書かない', async () => {
    const st = await open();
    const src = readSource(button())!;
    expect(await saveToShelf(st, src)).toBe('saved');
    const snap = await st.readSnapshot();
    const m = snap.savedMetadata.get('movie:550')!;
    expect(m.sourceFetchedAt).toBe(SRC_AT);
    expect(m.expiresAt).toBe(new Date(Date.parse(SRC_AT) + METADATA_TTL_MS).toISOString());
    const decide = vi.spyOn(st, 'decide');
    expect(await saveToShelf(st, src)).toBe('already');
    expect(decide).not.toHaveBeenCalled();
    expect((await st.readSnapshot()).mutationToken).toBe(snap.mutationToken);
  });

  it('スキップ済みもsavedへ変える', async () => {
    const st = await open();
    const { mutationToken } = await st.readDecisions();
    await st.decide('movie:550', 'skipped', mutationToken);
    expect(await saveToShelf(st, readSource(button())!)).toBe('saved');
    const { decisions } = await st.readDecisions();
    expect(decisions.find((d) => d.key === 'movie:550')?.status).toBe('saved');
  });

  it('表示時は書き込まず、クリックで保存・保存済み表示、fetchしない。失敗は案内して再試行できる', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const st = await open();
    const decide = vi.spyOn(st, 'decide');
    const b = button() as HTMLButtonElement;
    await initTimelineSave(document, async () => st);
    expect(decide).not.toHaveBeenCalled();
    expect(b.disabled).toBe(false);
    b.click();
    await vi.waitFor(() => expect(b.disabled).toBe(true));
    expect(decide).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.tl-save-status')!.textContent).toContain('追加しました');
    // 再読込相当: すでに保存済みなら最初から保存済み表示
    const b2 = button() as HTMLButtonElement;
    await initTimelineSave(document, async () => st);
    expect(b2.disabled).toBe(true);
    expect(b2.textContent).toContain('追加済み');

    const b3 = button() as HTMLButtonElement;
    let fail = true;
    await initTimelineSave(document, async () => {
      if (fail) throw new Error('boom');
      return open();
    });
    b3.click();
    await vi.waitFor(() => expect(document.querySelector('.tl-save-status')!.textContent).toContain('保存できませんでした'));
    expect(b3.disabled).toBe(false);
    fail = false;
    b3.click();
    await vi.waitFor(() => expect(b3.disabled).toBe(true));
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
