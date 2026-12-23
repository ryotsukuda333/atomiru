// 本番公開向け: お知らせ3件・問い合わせ先・規約/ポリシー、スワイプ色がタグへ被らない回帰テスト。
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import infoSource from '../src/ui/info.ts?raw';
import appSource from '../src/ui/app.ts?raw';
import settingsSource from '../src/ui/settings.ts?raw';
import iconsSource from '../src/ui/icons.ts?raw';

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
  it('お知らせは2026-12-23のタイムライン、2026-12-21のアクセス解析と、2026-12-20の予告編設定・リリースの4件だけ（予告編がリリースより先）', () => {
    const block = infoSource.match(/export const NOTICES: readonly Notice\[\] = \[([\s\S]*?)\n\];/)![1]!;
    expect(block.match(/\bdate:/g)).toHaveLength(4);
    expect(block).toMatch(/date: '2026-12-23',\n\s*title: '「みんなのタイムライン」を始めました'/);
    expect(block).toMatch(/自動で名前を付けずに「みんなのタイムライン」に最大7日間公開されます。参加・不参加を選ぶ設定はありません。/);
    expect(block).toMatch(/date: '2026-12-21',\n\s*title: 'アクセス解析（Google Analytics）を追加しました'/);
    expect(block.match(/date: '2026-12-20'/g)).toHaveLength(2);
    expect(block).toContain("title: 'アトミルをリリースしました'");
    expect(block).toContain("title: '予告編の自動再生を追加しました'");
    expect(block.indexOf('予告編の自動再生を追加しました')).toBeLessThan(block.indexOf('アトミルをリリースしました'));
    for (const old of ['画面をリニューアルしました', '名称を「アトミル」に変更しました', 'ジャンルで絞り込めます', 'カードのスワイプ演出', '種類の分け方と評価の星を変更しました']) {
      expect(infoSource).not.toContain(old);
    }
  });

  it('予告編のお知らせは初期オン・3秒後に音声なし・YouTubeへの通信・変更方法・規約等の更新を明記する', () => {
    const block = infoSource.match(/title: '予告編の自動再生を追加しました',\n\s*body: \[([\s\S]*?)\n\s*\],/)![1]!;
    for (const t of [
      '一部の作品では、カードを表示して3秒後にYouTubeの予告編を音声なしで自動再生します。',
      '初期設定ではオン',
      '右上のメニュー',
      '「Wi-Fi接続時のみ」「オフ」に変更できます。',
      'YouTube（Google）へ通信',
      '利用規約とプライバシーポリシーを更新しました',
      'メニューで「オフ」を選んでください',
    ]) {
      expect(block).toContain(t);
    }
    // 一般向けの文言（内部用語・旧見出しを使わない）。
    expect(infoSource).not.toContain('動画キー');
    expect(infoSource).not.toContain('YouTube予告編の自動再生の設定を追加しました');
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

  it('メニューの項目一覧に問い合わせリンクを直接置く（案内ページを経由しない）', () => {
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

describe('ナビゲーション: ロゴで探すTOP・メニュー・データ管理画面（T68）', () => {
  it('ヘッダーのロゴはボタン（クリック/Enter）で goHome を呼び、名前は「アトミル」のまま', () => {
    expect(appSource).toMatch(/h\(\s*'button',\s*\{ type: 'button', class: 'logo-button'[^}]*onclick: \(\) => this\.goHome\(\) \},\s*h\('img', \{ src: '\/brand\/atomiru\.svg', alt: 'アトミル'/);
    expect(stylesCss).toMatch(/\.logo-button:focus-visible \{[^}]*outline:/);
  });

  it('goHome は処理中なら何もせず、探す・種類すべて・ジャンル解除・先頭スクロール。記録は変更しない', () => {
    const fn = appSource.match(/private goHome\(\): void \{[\s\S]*?\n  \}\n/)![0];
    expect(fn).toMatch(/if \(this\.busy\) return;/);
    expect(fn).toContain("this.screen = 'discover';");
    expect(fn).toContain('this.genre = NO_GENRE;');
    expect(fn).toContain("this.changeFilter('all')");
    expect(fn).toContain('window.scrollTo(0, 0);');
    expect(fn).not.toMatch(/storage\.(clear|reset|put|delete|apply|save|skip)/i);
  });

  it('goHome は移動の通知（「探すのトップに戻りました」）を出さない。実エラーの通知は絞り込み側に残す', () => {
    const fn = appSource.match(/private goHome\(\): void \{[\s\S]*?\n  \}\n/)![0];
    expect(appSource).not.toContain('探すのトップに戻りました');
    expect(fn).not.toMatch(/this\.announce\(/);
    // 消すのは取消対象の判断結果文だけ（エラー文は残す）。
    expect(fn).toContain('if (this.undo && this.notice === this.undo.label) this.notice = \'\';');
    const filter = appSource.match(/private async changeFilter\(filter: Filter\)[\s\S]*?\n  \}\n/)![0];
    expect(filter).toContain("this.announce('絞り込みを端末に保存できませんでした（この画面では適用中）')");
    // 読み上げ領域自体は維持。
    expect(appSource).toContain("h('p', { class: 'live', 'aria-live': 'polite', role: 'status' })");
  });

  it('右上はハンバーガー（3本線）の「メニュー」。歯車・「設定」ラベルは残さない', () => {
    expect(iconsSource).toContain("menu: [['path', { d: 'M4 6h16M4 12h16M4 18h16' }]]");
    expect(iconsSource).not.toMatch(/gear/);
    expect(appSource).toContain("'aria-label': 'メニュー', title: 'メニュー'");
    expect(appSource).toContain("icon('menu')");
    expect(appSource).not.toContain("'aria-label': '設定'");
    expect(appSource + infoSource + settingsSource).not.toMatch(/設定→データ管理|← 設定に戻る|設定・データ管理|設定の「/);
  });

  it('メニューは項目一覧（データ管理＋案内）で、データ管理は同じdialog内の独立画面（戻る・Escape・ロック）', () => {
    expect(settingsSource).toContain("h('h2', { id: 'settings-title' }, 'メニュー')");
    expect(settingsSource).toMatch(/'data-menu-item': 'data' \}, 'データ管理'\)/);
    expect(settingsSource).toContain("'← メニューに戻る'");
    expect(settingsSource).toMatch(/'data-screen': 'data'[^)]*hidden: true/);
    // 書き出し・復元・見直し・消去はデータ管理画面にだけ置く。
    const data = settingsSource.slice(settingsSource.indexOf("const dataScreen"), settingsSource.indexOf('const onData'));
    for (const el of ['exportBtn', 'fileInput', 'resetBtn', 'clearBtn', 'work']) expect(data).toContain(el);
    const menu = settingsSource.slice(settingsSource.indexOf('const menuScreen'), settingsSource.indexOf('const backBtn'));
    for (const el of ['exportBtn', 'fileInput', 'resetBtn', 'clearBtn']) expect(menu).not.toContain(el);
    // Escape: 処理中は閉じない→確認を閉じる→データ管理ならメニューへ。
    const cancel = settingsSource.match(/addEventListener\('cancel'[\s\S]*?\n {2}\}\);/)![0];
    expect(cancel.indexOf('ctx.isBusy()')).toBeLessThan(cancel.indexOf('work.firstChild'));
    expect(cancel.indexOf('work.firstChild')).toBeLessThan(cancel.indexOf('showMenu()'));
    expect(settingsSource).toMatch(/'data-dlock': true, 'data-menu-item'/);
    expect(appSource).toContain("this.openSettings('data') }, 'スキップを見直す')");
    expect(infoSource).toContain("'← メニューに戻る'");
  });
});

describe('「アトミルとは」はメニューから既存の案内dialogで開く（T117）', () => {
  it('メニューの案内項目の先頭に「アトミルとは」。上部はsharedのタイムラインリンク・お知らせ・設定だけ', () => {
    expect(settingsSource).toContain("const INFO_PAGES: readonly InfoPage[] = ['about', 'notices', 'credits', 'terms', 'privacy'];");
    expect(infoSource).toContain("about: 'アトミルとは',");
    const header = appSource.slice(appSource.indexOf("'header',"), appSource.indexOf('this.view,'));
    expect(header).toContain("h('div', { class: 'header-actions' }, this.mode === 'shared' ? timelineLink() : null, this.noticesButton, this.settingsButton)");
    expect(header.match(/'header-button'/g) ?? []).toHaveLength(0);
    expect(appSource.match(/class: 'header-button'/g)).toHaveLength(2);
  });

  it('既存の案内dialog（戻る・閉じる・Escape・focus復帰）で本文を表示する', () => {
    expect(infoSource).toMatch(/page === 'about'\s*\?\s*renderAbout\(\)/);
    expect(infoSource).toContain("const PAGE_ORDER: readonly InfoPage[] = ['about', 'notices', 'credits', 'terms', 'privacy'];");
    const fn = infoSource.match(/function renderAbout\(\)[\s\S]*?\n\}/)![0];
    expect(fn).toContain('ABOUT_LEAD');
    expect(fn).toContain('ABOUT_PARAGRAPHS.map');
    // 戻る（メニューへ）・閉じる・Escape・focus復帰は全ページ共通の処理。
    expect(infoSource).toContain("'← メニューに戻る'");
    expect(infoSource).toMatch(/addEventListener\('cancel'/);
    expect(infoSource).toMatch(/addEventListener\('close', \(\) => \{\s*dialog\.remove\(\);\s*if \(closeAll && ctx\.onCloseAll\) ctx\.onCloseAll\(\);\s*else ctx\.opener\.focus\(\);/);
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
