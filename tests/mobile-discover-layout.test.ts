import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SHOW_ACTIONS_CLASS, SHOW_ACTIONS_KEY, readShowActions, writeShowActions } from '../src/ui/action-pref';

const stylesCss = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf8');
const appTs = readFileSync(fileURLToPath(new URL('../src/ui/app.ts', import.meta.url)), 'utf8');
const settingsTs = readFileSync(fileURLToPath(new URL('../src/ui/settings.ts', import.meta.url)), 'utf8');

const MOBILE = '@media (hover: none) and (pointer: coarse) and (max-width: 600px) {';

function mobileBlock(): string {
  const start = stylesCss.indexOf(MOBILE);
  expect(start).toBeGreaterThan(-1);
  // ブロックの終わり（行頭の}）まで。
  const end = stylesCss.indexOf('\n}\n', start);
  return stylesCss.slice(start, end);
}

function memoryStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

describe('スマホの探す画面（狭いタッチ端末）', () => {
  it('ボタン常時表示の設定は既定でオフ、保存・解除・保存不可でも例外にしない', () => {
    const s = memoryStorage();
    expect(readShowActions(s)).toBe(false);
    writeShowActions(s, true);
    expect(s.map.get(SHOW_ACTIONS_KEY)).toBe('1');
    expect(readShowActions(s)).toBe(true);
    writeShowActions(s, false);
    expect(s.map.has(SHOW_ACTIONS_KEY)).toBe(false);
    expect(readShowActions(null)).toBe(false);
    const broken = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    };
    expect(readShowActions(broken)).toBe(false);
    expect(() => writeShowActions(broken, true)).not.toThrow();
  });

  it('ボタンは狭いタッチ端末だけで視覚的に隠し（DOM・読み上げには残す）、focus中と常時表示設定では出す', () => {
    const block = mobileBlock();
    expect(block).toContain(`#app:not(.${SHOW_ACTIONS_CLASS}) .discover .actions:not(:focus-within) {`);
    expect(block).toContain('clip-path: inset(50%)');
    // display:none（読み上げ・Tabから消える）では隠さない。
    expect(block).not.toMatch(/\.actions[^{]*\{[^}]*display:\s*none/);
    // メディア外（PCマウス）の.actionsは従来どおり表示のグリッド。
    expect(stylesCss).toMatch(/\n\.actions \{\n\s+display: grid;/);
  });

  it('下部帯は安全領域だけを足した低い帯、カードは100dvh基準で残りの高さと幅いっぱい（ポスターはcover）', () => {
    const block = mobileBlock();
    expect(block).toContain('padding: 0 12px env(safe-area-inset-bottom, 0px);');
    expect(block).toMatch(/#app\.discover-fit \{\s+min-height: 100dvh;/);
    expect(block).toMatch(/#app\.discover-fit \.swipe-stage \{[^}]*flex: 1 0 auto;[^}]*max-width: none;/);
    expect(block).toMatch(/#app\.discover-fit \.swipe-stage \.card-poster \{[^}]*aspect-ratio: auto;/);
    expect(block).toMatch(/#app\.discover-fit \.swipe-stage \.card-poster img \{[^}]*position: absolute;/);
    expect(stylesCss).toMatch(/\.card-poster img \{\s+object-fit: cover;/);
  });

  it('discover-fitは探すで折りたたみ中のカードがある時だけ（展開中は外して縦スクロールの従来表示）', () => {
    expect(appTs).toContain("'discover-fit',");
    expect(appTs).toContain("this.view.querySelector('.ticket-body.expanded') === null");
    expect(appTs).toContain("this.screen === 'discover'");
  });

  it('展開中も幅・左右余白・カード左位置は折りたたみ時と同じ（discover-wideは展開に依存しない）', () => {
    const block = mobileBlock();
    expect(appTs).toContain("'discover-wide',");
    const wide = appTs.slice(appTs.indexOf("'discover-wide',"), appTs.indexOf("'discover-fit',"));
    expect(wide).not.toContain('expanded');
    expect(block).toMatch(/#app\.discover-wide > \.view \{\s+padding: 6px 10px 8px;/);
    expect(block).toMatch(/#app\.discover-wide \.swipe-stage \{\s+max-width: none;/);
    expect(block).toMatch(/#app\.discover-wide \.swipe-stage \.ticket \{\s+max-width: none;/);
    expect(block).toMatch(/#app\.discover-wide \.card-wrap \{\s+align-items: stretch;/);
    // 余白はdiscover-fit側に置かない（展開で外れて幅が縮むため）。
    expect(block).not.toMatch(/#app\.discover-fit > \.view \{[^}]*padding/);
  });

  it('メニューにボタン常時表示のチェックボックスがある', () => {
    expect(settingsTs).toContain("id: 'show-actions'");
    expect(settingsTs).toContain('スキップ・あとで観るボタンを常に表示');
    expect(appTs).toContain('actionButtons: {');
  });
});
