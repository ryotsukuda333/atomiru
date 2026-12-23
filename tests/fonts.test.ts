import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import appSource from '../src/ui/app.ts?raw';
import fontsSource from '../src/ui/fonts.ts?raw';
import infoSource from '../src/ui/info.ts?raw';
import settingsSource from '../src/ui/settings.ts?raw';
import * as fonts from '../src/ui/fonts';
import { BASE_FONT, CARD_TITLE_FONT, onFontsLoaded } from '../src/ui/fonts';

// vitestではCSSの?rawが空になるため、ファイルを直接読む。
const stylesCss = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf8');
const publicFile = (url: string): string => fileURLToPath(new URL(`../public${url}`, import.meta.url));

function fontFaceBlocks(): string[] {
  return stylesCss.match(/@font-face\s*\{[^}]*\}/g) ?? [];
}

function ruleBody(selector: string): string {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = stylesCss.match(new RegExp(`(?:^|\\n)${esc}\\s*\\{([^}]*)\\}`));
  return m?.[1] ?? '';
}

describe('固定書体', () => {
  it('本文はNoto Sans JP 500、探すカードの作品名はNoto Serif JP 700。どちらも同梱のwoff2（OFL同梱）', () => {
    expect(BASE_FONT).toEqual({ family: 'Noto Sans JP', url: '/fonts/noto-sans-jp/500.woff2', weight: 500 });
    expect(CARD_TITLE_FONT).toEqual({ family: 'Noto Serif JP', url: '/fonts/noto-serif-jp/700.woff2', weight: 700 });
    for (const f of [BASE_FONT, CARD_TITLE_FONT]) expect(existsSync(publicFile(f.url)), f.url).toBe(true);
    expect(existsSync(publicFile('/fonts/noto-serif-jp/OFL.txt'))).toBe(true);
  });

  it('styles.cssの@font-faceはこの2書体だけ（自サイト・swap）。他の書体・data-font・--site-fontは無い', () => {
    const faces = fontFaceBlocks();
    expect(faces).toHaveLength(2);
    for (const f of [BASE_FONT, CARD_TITLE_FONT]) {
      const face = faces.find((b) => b.includes(`font-family: '${f.family}'`));
      expect(face, f.family).toBeDefined();
      expect(face).toContain(`src: url('${f.url}') format('woff2')`);
      expect(face).toContain(`font-weight: ${f.weight}`);
      expect(face).toContain('font-display: swap');
    }
    for (const old of ['Shippori Mincho', 'Zen Kaku Gothic New', 'Zen Maru Gothic', 'BIZ UDPGothic', 'Kaisei Decol']) {
      expect(stylesCss, old).not.toContain(old);
    }
    expect(stylesCss).not.toMatch(/data-font|--site-font|font-trial|font-panel|font-picker|font-select|font-note/);
    expect(stylesCss).not.toMatch(/@import|https?:\/\/[^)'"\s]*\.woff2/);
  });

  it(':rootはNoto Sans JP 500（変数なし）。Noto Serif JPを参照するのは探すカードの作品名だけ', () => {
    const root = ruleBody(':root');
    expect(root).toContain("font-family: 'Noto Sans JP', system-ui");
    expect(root).toContain('font-weight: 500');
    expect(root).toContain('font-synthesis: none');
    const title = ruleBody('.ticket .card-title,\n.ticket-peek .card-title');
    expect(title).toContain("font-family: 'Noto Serif JP'");
    expect(title).toContain('font-weight: 700');
    // 参照は@font-faceとカード作品名の規則の2箇所だけ（他の要素には広げない）。
    expect(stylesCss.split("'Noto Serif JP'").length - 1).toBe(2);
    expect(stylesCss.split("'Noto Sans JP'").length - 1).toBe(2);
    // 700を使うのはカード作品名だけ。
    expect(stylesCss.match(/font-weight:\s*700/g)).toHaveLength(2);
  });

  it('書体の選択・切替・保存のAPIは無く、localStorageも使わない', () => {
    expect(Object.keys(fonts).sort()).toEqual(['BASE_FONT', 'CARD_TITLE_FONT', 'onFontsLoaded']);
    expect(fontsSource).not.toMatch(/localStorage|getItem|setItem|dataset|data-font|select/);
    for (const src of [appSource, settingsSource, infoSource]) {
      expect(src).not.toMatch(/localStorage|fontPicker|initFont|onFontChange|selectFont|applyFont|data-font|サイトの書体/);
    }
  });

  it('ヘッダーのAaと設定の書体選択は無い。ロゴはSVG画像のまま', () => {
    expect(appSource).not.toMatch(/fontTrial|font-trial|書体を試す|'Aa'/);
    expect(appSource).toContain("h('div', { class: 'header-actions' }, this.mode === 'shared' ? timelineLink() : null, this.noticesButton, this.settingsButton)");
    expect(appSource).toContain("h('img', { src: '/brand/atomiru.svg', alt: 'アトミル'");
    expect(settingsSource).not.toMatch(/fontPicker|display-title|書体/);
  });

  it('お知らせ・ポリシーに書体選択や端末保存の古い案内は無い', () => {
    expect(infoSource).not.toMatch(/サイトの書体|書体を選べます|localStorage/);
    expect(infoSource).toContain('書体について端末に保存する情報はありません');
  });

  it('書体の読み込み完了（loadingdone・ready）で、あらすじのはみ出しを測り直す', async () => {
    const listeners: Array<[string, () => void]> = [];
    let resolveReady!: () => void;
    const ready = new Promise<void>((r) => (resolveReady = r));
    const doc = {
      fonts: { addEventListener: (type: string, fn: () => void) => listeners.push([type, fn]), ready },
    } as unknown as Document;
    const fn = vi.fn();
    onFontsLoaded(fn, doc);
    expect(listeners.map(([t]) => t)).toEqual(['loadingdone']);
    listeners[0]![1]();
    expect(fn).toHaveBeenCalledTimes(1);
    resolveReady();
    await ready;
    await Promise.resolve();
    expect(fn).toHaveBeenCalledTimes(2);
    // document.fontsが無い環境でも例外を出さない。
    expect(() => onFontsLoaded(fn, {} as Document)).not.toThrow();
    expect(() => onFontsLoaded(fn, undefined)).not.toThrow();

    expect(appSource).toContain('onFontsLoaded(() => {');
    expect(appSource).toContain('requestAnimationFrame(() => this.measureOverview?.());');
    expect(appSource).toContain('this.measureOverview = measure;');
  });
});

describe('あとで観るからの削除（取り消し無し）', () => {
  const removeFn = appSource.slice(appSource.indexOf('private async removeSaved'), appSource.indexOf('private async changeFilter'));
  const confirmFn = appSource.slice(appSource.indexOf('private confirmRemove'), appSource.indexOf('private removeButton'));

  it('一覧/詳細のどちらから消しても取り消しの記録・ボタンを作らない', () => {
    expect(removeFn).toContain('await storage.removeSaved(entry.key, snap.mutationToken);');
    expect(removeFn).not.toMatch(/this\.undo\s*=\s*\{/);
    expect(removeFn).toContain('this.undo = null;');
    expect(removeFn).toContain('をあとで観るから外しました');
    expect(appSource).not.toMatch(/renderUndo|undoSlot|undo-slot|'取り消す'|取り消しました|data-fid': 'undo'/);
    expect(stylesCss).not.toMatch(/\.undo-slot|\.btn\.undo|:has\(\.undo\)/);
    // 取消の記録は探すの判断だけ（非表示の「戻る」用）。
    expect(appSource.match(/this\.undo = \{/g)).toHaveLength(1);
    expect(appSource).toContain('this.undo = { record: result.r.undo, label, restoreKey: key };');
  });

  it('消した作品はスキップ扱い。「スキップを見直す」の確認文に削除分も対象と明記する', () => {
    const reset = settingsSource.slice(settingsSource.indexOf('const resetBtn'), settingsSource.indexOf('const clearBtn'));
    expect(reset).toContain('（あとで観るから消した作品を含む）を未判断に戻し、再び候補に表示します。');
    expect(reset).toContain('ctx.storage.resetSkipped(snap.mutationToken)');
  });

  it('確認は「消さない」が初期focus、Escapeもキャンセル。キャンセルでは×へfocusを戻す', () => {
    expect(confirmFn).toContain("'消さない'");
    expect(confirmFn).toContain("'消す'");
    expect(confirmFn).toContain('あとで観るから消しますか？');
    expect(confirmFn).toContain("dialog.addEventListener('cancel'");
    expect(confirmFn).toContain('keep.focus();');
    expect(confirmFn).toContain('void this.removeSaved(entry, openerFid);');
    expect(confirmFn).toMatch(/querySelector<HTMLElement>\(`\[data-fid="\$\{CSS\.escape\(openerFid\)\}"\]`\)\?\.focus/);
  });

  it('削除後は次の作品→前の作品→空なら「作品を探す」/「すべてを見る」→見出しの順でfocus。失敗時は×へ', () => {
    expect(removeFn).toContain('const neighbors = [shown[index + 1], shown[index - 1]]');
    expect(removeFn).toContain("[...neighbors.map((e) => `shelf-${e.key}`), 'shelf-empty-discover', 'shelf-see-all', 'shelf-heading']");
    expect(removeFn).toContain('this.focusFid(openerFid);');
    expect(appSource).toContain("'data-fid': 'shelf-empty-discover'");
    expect(appSource).toContain("'data-fid': 'shelf-see-all'");
  });

  it('探すの非表示「戻る」は維持（直前の判断を取り消して前の作品へ）', () => {
    expect(appSource).toContain("class: 'act back', 'data-fid': 'back'");
    expect(appSource).toContain('onclick: () => void this.doUndo(),');
    expect(appSource).toContain('const canBack = this.undo !== null;');
    expect(appSource).toContain("this.announce('前の作品に戻りました');");
  });
});

describe('あとで観るの一覧・詳細の整理', () => {
  const shelfFn = appSource.slice(appSource.indexOf('private renderShelf'), appSource.indexOf('private overviewText'));
  const detailFn = appSource.slice(appSource.indexOf('private renderDetail'), appSource.indexOf('private renderActions'));

  it('上部の見出しは読み上げ用に残し、保存数・「この端末に保存」の行は視覚非表示', () => {
    expect(shelfFn).toContain("h('h2', { id: 'shelf-heading', class: 'screen-title visually-hidden', tabindex: -1, 'data-fid': 'shelf-heading' }, 'あとで観る')");
    expect(shelfFn).toMatch(/h\('p', \{ class: 'lead visually-hidden' \}, `\$\{all\.length\}作品 · この端末に保存`/);
    expect(stylesCss).not.toMatch(/\.shelf \.screen-title|\.shelf \.lead/);
  });

  it('一覧ではヘッダーと絞り込み・ランダムで選ぶを上部に追従（不透明な背景）', () => {
    expect(shelfFn).toContain("h('div', { class: 'shelf-sticky' }, this.filterGroup('shelf-filter'))");
    expect(shelfFn).toMatch(/sticky\.append\(\s*h\('div', \{ class: 'shelf-tools' \}/);
    expect(appSource).toContain("this.root.classList.toggle('shelf-list', this.view.querySelector('.shelf-sticky') !== null);");
    const top = stylesCss.match(/\.shelf-list \.top \{[^}]*\}/)![0];
    expect(top).toMatch(/position: sticky;[\s\S]*top: 0;[\s\S]*z-index: var\(--z-chrome\)[\s\S]*background: var\(--grain\), var\(--paper\)/);
    const tools = stylesCss.match(/\n\.shelf-sticky \{[^}]*\}/)![0];
    expect(tools).toMatch(/position: sticky;[\s\S]*top: var\(--top-h, 56px\);[\s\S]*z-index: var\(--z-sticky-tools\)[\s\S]*background: var\(--grain\), var\(--paper\)/);
  });

  it('一覧の×はセル内に閉じ、下部帯・上部の追従部分より必ず背面', () => {
    expect(stylesCss).toMatch(/--z-sticky-tools: 10;\s*--z-chrome: 20;/);
    expect(stylesCss).toMatch(/\.shelf-cell \{\s*isolation: isolate;/);
    expect(stylesCss).toMatch(/\.dock \{[^}]*z-index: var\(--z-chrome\)/);
    const remove = stylesCss.match(/\n\.poster-remove \{[^}]*\}/)![0];
    expect(remove).toMatch(/z-index: 1;/);
  });

  it('低い画面・文字拡大・キーボード表示では追従をやめ、追従中はfocus移動が帯に隠れない', () => {
    expect(appSource).toContain('topH + (sticky?.offsetHeight ?? 0) > window.innerHeight * 0.4');
    expect(appSource).toContain('html.scrollPaddingTop = pinned ?');
    expect(appSource).toContain('html.scrollPaddingBottom = dockPinned ?');
    expect(stylesCss).toMatch(
      /\.shelf-list\.chrome-tall \.top,\s*\.shelf-list\.viewport-squeezed \.top,\s*\.chrome-tall \.shelf-sticky,\s*\.viewport-squeezed \.shelf-sticky \{\s*position: static;/,
    );
  });

  it('詳細はポスター上の×を廃止し、下部の「あとで観るから消す」通常ボタンから確認ダイアログ', () => {
    expect(detailFn).not.toContain('this.removeButton(');
    expect(detailFn).toContain("class: 'btn detail-remove', 'data-fid': 'detail-remove'");
    expect(detailFn).toContain("onclick: () => this.confirmRemove(e, 'detail-remove')");
    expect(detailFn).toContain("'あとで観るから消す'");
    expect(detailFn.indexOf("'あとで観るから消す'")).toBeGreaterThan(detailFn.indexOf('tmdbUrl(e.key)'));
    // 一覧の×は維持。
    expect(shelfFn).toContain('this.removeButton(e, `remove-${e.key}`)');
  });

  it('TMDBの2ボタンの下に説明一行。外部サイトの文言なし', () => {
    expect(detailFn).toContain('this.detailLinksEl(e, title)');
    expect(detailFn).toContain("h('p', { class: 'note tmdb-about' }, 'TMDBは映画やドラマの情報を集めたデータベースです。')");
    expect(detailFn.indexOf('tmdb-about')).toBeGreaterThan(detailFn.indexOf('this.detailLinksEl(e, title)'));
    const tmdb = detailFn.slice(detailFn.indexOf('tmdbUrl(e.key)'), detailFn.indexOf('架空デモ作品'));
    expect(tmdb).not.toContain('外部サイト');
    expect(tmdb).not.toContain('配信の確認ではありません');
  });
});
