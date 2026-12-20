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

describe('スワイプ確定・保存中のヘッダ（種類・ジャンル）が点滅しない（回帰）', () => {
  it('操作ロックのdisabledでチップ・ジャンル欄を薄くしない', () => {
    expect(stylesCss).not.toMatch(/\.chip:has\(input:disabled\)/);
    expect(stylesCss).not.toMatch(/\.genre-field:has\(\.genre-select:disabled\)/);
  });

  it('透明なラジオ・selectは汎用disabledのopacity 0.5に負けず透明のまま（文字の二重表示を防ぐ）', () => {
    // 汎用ルール（詳細度0,1,1）より後ろ・高い詳細度で透明を指定する。
    const generic = stylesCss.indexOf('select:disabled {');
    expect(generic).toBeGreaterThan(-1);
    const chip = rule('.chip input:disabled,\n.chip input[disabled]');
    expect(chip).toContain('opacity: 0;');
    expect(chip).toContain('cursor: pointer');
    const sel = rule('.genre-field .genre-select:disabled,\n.genre-field .genre-select[disabled]');
    expect(sel).toContain('opacity: 0;');
    expect(sel).toContain('cursor: pointer');
    expect(stylesCss.indexOf('.chip input:disabled')).toBeGreaterThan(generic);
    expect(stylesCss.indexOf('.genre-field .genre-select:disabled')).toBeGreaterThan(generic);
  });

  it('操作ロック自体（data-lockのdisabled化）は維持する', () => {
    expect(appSource).toMatch(/querySelectorAll<[^>]+>\('\[data-lock\]'\)[\s\S]{0,80}el\.disabled = busy/);
    expect(appSource).toMatch(/class: 'genre-select'[^}]*'data-lock': true[^}]*disabled: this\.busy/);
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
    expect(appSource).toContain("h('span', { class: 'swipe-symbol' }, icon('heart'))");
    expect(appSource).toContain("h('span', { class: 'swipe-symbol' }, icon('cross'))");
  });

  it('スワイプ中のハートと×は文字でなく同じ寸法の自作SVG（カード上・背景とも）', () => {
    expect(appSource).not.toMatch(/h\('span', \{[^}]*\}, '[^']*[♥×]/);
    expect(appSource).not.toMatch(/'[^'\n]*[♥×][^'\n]*'\)/);
    expect(appSource).toContain("h('span', { class: 'swipe-bg-symbol' }, icon('cross'))");
    expect(appSource).toContain("h('span', { class: 'swipe-bg-symbol' }, icon('heart'))");
    // 両方とも同じ.iconの寸法を使う（記号ごとの個別サイズなし）。
    expect(stylesCss).toMatch(/\.swipe-symbol \.icon \{[^}]*width: 36px;[^}]*height: 36px;/);
    expect(stylesCss).toMatch(/\.swipe-bg-symbol \.icon \{[^}]*width: 18px;[^}]*height: 18px;/);
    expect(stylesCss).not.toMatch(/\.icon-(heart|cross)\s*\{/);
  });
});
