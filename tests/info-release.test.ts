// 本番公開向け: お知らせ1件・問い合わせ先・規約/ポリシー、スワイプ色がタグへ被らない回帰テスト。
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import infoSource from '../src/ui/info.ts?raw';
import appSource from '../src/ui/app.ts?raw';

const stylesCss = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf8');

/** 行頭から始まる単独セレクタのルール本体（最初の1つ）。 */
function rule(sel: string): string {
  const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = stylesCss.match(new RegExp(`(?:^|\\n)${esc} \\{([^}]*)\\}`));
  expect(m, sel).not.toBeNull();
  return m![1]!;
}

function zIndex(body: string): number {
  const m = body.match(/z-index:\s*(\d+)/);
  expect(m).not.toBeNull();
  return Number(m![1]);
}

describe('お知らせ（本番公開）', () => {
  it('お知らせは2026-12-20の「アトミルをリリースしました」1件だけ', () => {
    const block = infoSource.match(/export const NOTICES: readonly Notice\[\] = \[([\s\S]*?)\n\];/)![1]!;
    expect(block.match(/\bdate:/g)).toHaveLength(1);
    expect(block).toContain("date: '2026-12-20'");
    expect(block).toContain("title: 'アトミルをリリースしました'");
    for (const old of ['画面をリニューアルしました', '名称を「アトミル」に変更しました', 'ジャンルで絞り込めます', 'カードのスワイプ演出', '種類の分け方と評価の星を変更しました']) {
      expect(infoSource).not.toContain(old);
    }
  });
});

describe('問い合わせ先・利用規約等', () => {
  it('問い合わせ先はXのURLで、新しいタブ・noopener・no-referrerで直接開く', () => {
    expect(infoSource).toContain("export const CONTACT_URL = 'https://x.com/tsukuda_ryo';");
    const fn = infoSource.match(/export function contactLink[\s\S]*?\n\}/)![0];
    expect(fn).toContain('href: CONTACT_URL');
    expect(fn).toContain("target: '_blank'");
    expect(fn).toContain("rel: 'noopener noreferrer'");
    expect(fn).toContain("referrerpolicy: 'no-referrer'");
    expect(fn).toContain('新しいタブ');
  });

  it('設定の「このアプリについて」に問い合わせリンクを直接置く（案内ページを経由しない）', () => {
    expect(appSource).toMatch(/openSettings\(\{[\s\S]*?\}\);\s*this\.addSettingsContact\(\);/);
    expect(appSource).toContain(".settings-links');");
    expect(appSource).toContain("contactLink('btn settings-link settings-contact')");
    expect(stylesCss).toMatch(/a\.settings-contact \{[^}]*min-height: 44px/);
  });

  it('利用規約・プライバシーポリシーにお問い合わせ節と制定日があり、ドラフト表記は無い', () => {
    expect(infoSource).toContain("contactSection('9. お問い合わせ')");
    expect(infoSource).toContain("contactSection('5. お問い合わせ')");
    expect(infoSource).toContain("POLICY_EFFECTIVE_DATE = '2026-12-20'");
    expect(infoSource).not.toMatch(/ドラフト|草案|draftBadge/);
    expect(stylesCss).not.toContain('.draft-badge');
    expect(infoSource).toContain('お問い合わせ先のXなど外部サイトへのリンクを押したときだけ');
  });
});

describe('スワイプ時の判断色がタグへ被らない（回帰）', () => {
  it('判断色のオーバーレイはポスター段だけを覆い、本文（タイトル・タグ）とジャンル札はその前面', () => {
    const badge = rule('.ticket .swipe-badge');
    expect(badge).toContain('grid-area: 1 / 1');
    const badgeZ = zIndex(badge);
    expect(zIndex(rule('.ticket .ticket-body'))).toBeGreaterThan(badgeZ);
    expect(zIndex(rule('.poster-genres'))).toBeGreaterThan(badgeZ);
  });

  it('カードのタグとジャンル札の地は不透明（下の色が透けない）で、文字色を明示する', () => {
    const tag = rule('.ticket .tag');
    expect(tag).toMatch(/background: #[0-9a-f]{6};/);
    expect(tag).toContain('color: var(--paper)');
    expect(rule('.ticket .tag-rating')).toMatch(/background: #[0-9a-f]{6};/);
    const genre = rule('.poster-genre');
    expect(genre).toContain('background: var(--ink)');
    expect(genre).toContain('color: var(--paper)');
  });

  it('上部の種類・ジャンル行は傾いたカードより前面で、紙の地で覆う', () => {
    const row = rule('.filter-row');
    expect(row).toContain('position: relative');
    expect(zIndex(row)).toBeGreaterThan(zIndex(rule('.swipe-stage > .ticket:not(.ticket-peek)')));
    expect(row).toContain('var(--paper)');
    // 判断色を付けるセレクタが種類・ジャンル・タグを対象にしていない。
    for (const line of stylesCss.split('\n').filter((l) => /data-lean|data-armed/.test(l))) {
      expect(line).not.toMatch(/\.chip|\.filter|\.genre|\.tag|\.poster-genre/);
    }
  });

  it('カードの色変化・記号演出自体は維持', () => {
    expect(stylesCss).toMatch(/\.ticket\[data-lean='save'\] \.swipe-badge \{[^}]*var\(--save\)/);
    expect(stylesCss).toMatch(/\.ticket\[data-lean='skip'\] \.swipe-badge \{[^}]*var\(--skip\)/);
    expect(stylesCss).toMatch(/\.swipe-stage\[data-lean='save'\] \.swipe-bg \{[^}]*var\(--save-tint\)/);
    expect(appSource).toContain("h('span', { class: 'swipe-symbol' }, '♥')");
    expect(appSource).toContain("h('span', { class: 'swipe-symbol' }, '×')");
  });
});
