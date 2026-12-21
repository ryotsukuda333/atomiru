import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import indexHtml from '../index.html?raw';
import appSource from '../src/ui/app.ts?raw';

// vitestではCSSの?rawが空になるため、ファイルを直接読む。
const stylesCss = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf8');

// 最小smoke: テスト基盤が動くことと入口の必須表示のみ確認する。
// ドメインの試験は後続タスクで追加する。
describe('smoke', () => {
  it('入口に必須表示がある', () => {
    expect(indexHtml).toContain('アトミル');
    expect(indexHtml).not.toContain('みるスワイプ');
    // 初期HTMLは起動時の読み込み中と短い説明だけ（開発用表示・ヘッダーは出さない）。noscriptは維持。
    expect(indexHtml).not.toContain('開発用・架空データ');
    expect(indexHtml).toContain('<div id="app" class="booting">');
    expect(indexHtml).toContain('<div class="boot">');
    expect(indexHtml).toContain('<p class="boot-text" role="status">読み込み中</p>');
    expect(indexHtml).toContain('<noscript>JavaScriptを有効にしてください。</noscript>');
    expect(indexHtml).not.toContain('<header');
    expect(indexHtml).not.toContain('候補を読み込んでいます');
    expect(appSource).toContain("h('p', { class: 'boot-text', role: 'status' }, '読み込み中')");
    const boot = stylesCss.match(/\.boot \{[^}]*\}/)?.[0] ?? '';
    expect(boot).toContain('gap: 16px;');
    expect(stylesCss).toMatch(/\.boot-logo \{[^}]*width: 90px;[^}]*aspect-ratio: 240 \/ 256;/);
  });

  it('上部ロゴは黒猫＋アトミルのSVG（幅140・縦横比維持・負マージンなし）。共有画像はPNGのまま', () => {
    const svg = readFileSync(fileURLToPath(new URL('../public/brand/atomiru.svg', import.meta.url)), 'utf8');
    expect(svg).toContain('viewBox="0 0 1040 256"');
    expect(svg).not.toMatch(/<script|<image|href=|url\(/i);
    expect(appSource).toContain("h('img', { src: '/brand/atomiru.svg', alt: 'アトミル', width: 140, height: 34");
    expect(indexHtml + appSource).not.toContain('/brand/atomiru.png');
    expect(indexHtml).toContain('<meta property="og:image" content="/brand/atomiru-share.png" />');
    const logoRule = stylesCss.match(/\.logo img\s*\{[^}]*\}/)?.[0] ?? '';
    expect(logoRule).toContain('width: 140px;');
    expect(logoRule).toContain('max-width: 100%;');
    expect(logoRule).toContain('height: auto;');
    expect(logoRule).toContain('aspect-ratio: 1040 / 256;');
    expect(logoRule).not.toContain('margin');
    // 高さ140×256/1040≈34px＋開発用表示でも、ヘッダー（min-height 56px）を超えない。
    expect(Math.round((140 * 256) / 1040)).toBeLessThanOrEqual(34);
  });
});
