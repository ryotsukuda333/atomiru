// T106: 探すTOPの作品数を廃し、メニューの「設定」（独立した子画面）へ作品数と表示設定を集約した回帰テスト。
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import appSource from '../src/ui/app.ts?raw';
import settingsSource from '../src/ui/settings.ts?raw';
import { workCountRows } from '../src/ui/settings';

const stylesCss = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf8');

describe('設定画面の作品数（workCountRows）', () => {
  it('長期DB・絞り込みなし: 全体・読み込み済み・読み込み済みの未判断を区別し、条件の行は出さない', () => {
    const { rows, note } = workCountRows({ state: 'ready', library: true, total: 12000, loaded: 500, remaining: 480, scope: null, remainingInScope: 480 });
    expect(rows).toEqual([
      ['全体（候補データベース）', '12,000作品'],
      ['読み込み済み', '500作品'],
      ['読み込み済みのうち未判断', '480件'],
    ]);
    expect(note).toContain('各配信サービスの全作品数ではありません');
    expect(note).toContain('絞り込みはしていません');
  });

  it('長期DB・絞り込みあり: 未判断（全体）と選択中の条件の残りを別行にする', () => {
    const { rows, note } = workCountRows({ state: 'ready', library: true, total: 12000, loaded: 500, remaining: 480, scope: '映画・ホラー', remainingInScope: 12 });
    expect(rows).toContainEqual(['読み込み済みのうち未判断', '480件']);
    expect(rows.at(-1)).toEqual(['うち選択中の条件（映画・ホラー）で未判断', '12件']);
    expect(note).not.toContain('絞り込みはしていません');
  });

  it('長期DBの全体が読み込み済みより少なく報告されても、全体は読み込み済み以上', () => {
    const { rows } = workCountRows({ state: 'ready', library: true, total: 10, loaded: 30, remaining: 30, scope: null, remainingInScope: 30 });
    expect(rows[0]).toEqual(['全体（候補データベース）', '30作品']);
  });

  it('従来モード: 「全体」を名乗らず、今回の候補一覧と未判断を出す', () => {
    const { rows, note } = workCountRows({ state: 'ready', library: false, total: 60, loaded: 60, remaining: 55, scope: 'アニメ', remainingInScope: 9 });
    expect(rows).toEqual([
      ['今回の候補一覧（読み込み済み）', '60作品'],
      ['うち未判断', '55件'],
      ['うち選択中の条件（アニメ）で未判断', '9件'],
    ]);
    expect(rows.map(([k]) => k).join()).not.toContain('全体');
    expect(note).toContain('今回読み込んだ候補一覧');
  });

  it('読み込み中・表示不可は0と誤表示しない', () => {
    expect(workCountRows({ state: 'loading' })).toEqual({ rows: [], note: expect.stringContaining('読み込み中') });
    expect(workCountRows({ state: 'unavailable' })).toEqual({ rows: [], note: expect.stringContaining('表示できません') });
  });
});

describe('探すTOPから作品数を除き、メニューに「設定」を置く', () => {
  it('探すTOPに件数表示（discover-count）を残さず、CSSも残さない', () => {
    expect(appSource).not.toContain('discover-count');
    expect(appSource).not.toContain('discoverCountLead');
    expect(appSource).toContain("this.filterGroup('discover-filter')");
    expect(stylesCss).not.toContain('.discover-count');
    // 読み込み中も、自動追加の状態がある時だけ行を置く（空の行で余白を作らない）。
    expect(appSource).toContain("if (refill) sec.append(h('div', { class: 'discover-head' }, refill));");
  });

  it('メニューの項目は「設定」→「データ管理」の順で、表示設定はメニュー一覧ではなく設定画面にだけ置く', () => {
    expect(settingsSource).toMatch(/'data-menu-item': 'settings' \}, '設定'\)/);
    expect(settingsSource.indexOf("h('li', {}, prefsBtn)")).toBeLessThan(settingsSource.indexOf("h('li', {}, dataBtn)"));
    const menu = settingsSource.slice(settingsSource.indexOf('const menuScreen'), settingsSource.indexOf('const prefsBackBtn'));
    for (const el of ['actionPref', 'posterZoomPref', 'trailerModePref', 'workCounts']) expect(menu).not.toContain(el);
    const prefs = settingsSource.slice(settingsSource.indexOf('const prefsScreen'), settingsSource.indexOf('const backBtn'));
    for (const el of ['prefsBackBtn', 'prefsTitle', 'workCounts', 'actionPref(ctx)', 'posterZoomPref(ctx)', 'trailerModePref(ctx)']) expect(prefs).toContain(el);
    expect(settingsSource).toMatch(/'data-screen': 'settings'[^)]*hidden: true/);
  });

  it('設定画面もEscape・戻るでメニューへ戻り、開いた入口ボタンへfocusを返す', () => {
    const cancel = settingsSource.match(/addEventListener\('cancel'[\s\S]*?\n {2}\}\);/)![0];
    expect(cancel).toContain('onSub()');
    expect(settingsSource).toContain("prefsBackBtn.addEventListener('click', showMenu)");
    expect(settingsSource).toContain('lastEntry.focus()');
    expect(settingsSource).toContain("else if (ctx.initial === 'settings') showPrefs();");
    expect(appSource).toContain('getWorkCounts: () => this.workCounts()');
  });
});
