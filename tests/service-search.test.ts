import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import appSource from '../src/ui/app.ts?raw';
import iconsSource from '../src/ui/icons.ts?raw';
import netflixSource from '../src/ui/netflix.ts?raw';
import {
  DETAIL_SERVICES_MAX_AGE_MS,
  confirmedDetailServices,
  detailServiceSearchLinks,
  serviceSearchLinks,
} from '../src/ui/netflix';
import { tmdbWatchUrl } from '../src/ui/format';
import { lineShareUrl } from '../src/ui/share';
import type { WorkKey } from '../src/domain/index';

const css = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf8');

describe('作品名で検索（5社）', () => {
  it('5社の検索URLの末尾にencodeURIComponent(題名)を付ける', () => {
    const t = '  進撃 & 巨人?#/  ';
    const q = encodeURIComponent('進撃 & 巨人?#/');
    expect(serviceSearchLinks(t, false)).toEqual([
      { id: 'netflix', name: 'Netflix', href: `https://www.netflix.com/search?q=${q}` },
      { id: 'prime', name: 'Prime Video', href: `https://www.amazon.co.jp/s?i=instant-video&k=${q}` },
      { id: 'unext', name: 'U-NEXT', href: `https://video.unext.jp/freeword?query=${q}` },
      { id: 'hulu', name: 'Hulu', href: `https://www.hulu.jp/search?q=${q}` },
      { id: 'abema', name: 'ABEMA', href: `https://abema.tv/search?q=${q}` },
    ]);
  });

  it('デモ・架空・題名不明では出さない', () => {
    expect(serviceSearchLinks('タイトル', true)).toEqual([]);
    expect(serviceSearchLinks(null, false)).toEqual([]);
    expect(serviceSearchLinks('   ', false)).toEqual([]);
  });

});

describe('あとで観るの詳細（TMDBの2ボタン・共有シート）', () => {
  const detailFn = appSource.slice(appSource.indexOf('private renderDetail('), appSource.indexOf('private renderActions('));
  const linksFn = appSource.slice(appSource.indexOf('private detailLinksEl('), appSource.indexOf('private detailIconBtn('));
  const sheetFn = appSource.slice(appSource.indexOf('private openShareSheet('), appSource.indexOf('private ratingEl('));

  it('5社の検索・Netflix直リンク・単独のXボタンを詳細に出さない', () => {
    expect(detailFn).not.toMatch(/serviceSearchEl|netflixAnchor|detailServices|shareAnchor|あとで観るに戻る'\)|'← /);
    expect(appSource).not.toContain('private serviceSearchEl(');
    expect(appSource).not.toContain('private shareAnchor(');
  });

  it('作品を確認・配信先を確認は新しいタブ・noopener noreferrer・小さな外部矢印SVG・検証済みIDのみ', () => {
    expect(linksFn).toContain("'作品を確認'");
    expect(linksFn).toContain("'配信先を確認'");
    expect(linksFn).toContain("target: '_blank'");
    expect(linksFn).toContain("rel: 'noopener noreferrer'");
    expect(linksFn).toContain("createElementNS('http://www.w3.org/2000/svg', 'svg')");
    expect(linksFn).toContain('tmdbWatchUrl(e.key)');
    expect(tmdbWatchUrl('movie:603' as WorkKey)).toBe('https://www.themoviedb.org/movie/603/watch?locale=JP');
    expect(tmdbWatchUrl('tv:1399' as WorkKey)).toBe('https://www.themoviedb.org/tv/1399/watch?locale=JP');
    expect(tmdbWatchUrl('movie:abc' as WorkKey)).toBeNull();
    expect(tmdbWatchUrl('person:1' as WorkKey)).toBeNull();
  });

  it('2ボタンは320pxでも同幅で横並び・角丸・44px', () => {
    const block = (re: RegExp) => css.match(re)?.[1] ?? '';
    expect(block(/\.detail-links\s*\{([^}]*)\}/)).toContain('grid-template-columns: repeat(2, minmax(0, 1fr))');
    const link = block(/\.detail-link\s*\{([^}]*)\}/);
    expect(link).toContain('min-height: 44px');
    expect(link).toContain('border-radius: 999px');
    expect(link).not.toContain('white-space: nowrap');
  });

  it('上部は左の戻る（SVG）・右の共有（SVG）で44px・名前付き', () => {
    expect(detailFn).toContain("this.detailIconBtn('detail-back', 'あとで観るに戻る'");
    expect(detailFn).toContain("this.detailIconBtn('detail-share', '共有'");
    expect(detailFn).toContain("{ 'aria-haspopup': 'dialog' }");
    const btn = css.match(/\.detail-icon-btn\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(btn).toContain('width: 44px');
    expect(btn).toContain('height: 44px');
  });

  it('共有シートはX・LINE・リンクをコピー（失敗時は手動コピー）・その他（対応時のみ）・キャンセル・Escape・focus復帰', () => {
    expect(sheetFn).toContain("h('dialog'");
    expect(sheetFn).toContain('dlg.showModal()');
    expect(sheetFn).toContain('shareIntentUrl(target)');
    expect(sheetFn).toContain('lineShareUrl(target)');
    expect(sheetFn).toContain("'リンクをコピー'");
    expect(sheetFn).toContain('navigator.clipboard');
    expect(sheetFn).toContain("'リンクをコピーしました'");
    expect(sheetFn).toContain('share-sheet-url');
    expect(sheetFn).toContain("typeof navigator.share === 'function'");
    expect(sheetFn).toContain("'その他'");
    expect(sheetFn).toContain("'キャンセル'");
    expect(sheetFn).toContain('opener.focus()');
    // 共有ページの公開URLだけ。現在のURLは使わない。
    expect(sheetFn).toContain('shareWorkUrl(PUBLIC_SITE_URL, e.key)');
    expect(sheetFn).not.toMatch(/location\.|fetch\(/);
  });

  it('LINEの共有URLは作品別共有ページの公開URLだけ', () => {
    expect(lineShareUrl({ title: 'x', isReal: true, publicUrl: 'https://atomiru.example.com/', key: 'movie:603' })).toBe(
      `https://social-plugins.line.me/lineit/share?url=${encodeURIComponent('https://atomiru.example.com/share/movie/603')}`,
    );
    expect(lineShareUrl({ title: 'x', isReal: false, publicUrl: 'https://atomiru.example.com/', key: 'movie:603' })).toBeNull();
    expect(lineShareUrl({ title: 'x', isReal: true, publicUrl: null, key: 'movie:603' })).toBeNull();
    expect(lineShareUrl({ title: 'x', isReal: true, publicUrl: 'https://atomiru.example.com/', key: 'movie:../1' })).toBeNull();
  });
});

describe('詳細の確認済み配信先で絞る', () => {
  const now = Date.parse('2026-12-22T12:00:00Z');
  const ctx = (over: Partial<{ isDemo: boolean; fetchedAtMs: number | null; nowMs: number }> = {}) => ({
    isDemo: false,
    fetchedAtMs: now - 60 * 60 * 1000,
    nowMs: now,
    ...over,
  });

  it('jpServicesがあればそれを使い、5社の並び順・重複除去で返す', () => {
    expect(confirmedDetailServices({ jpServices: ['unext', 'netflix', 'unext', 'primeVideo'], soleJpService: 'hulu' }, ctx())).toEqual([
      'netflix',
      'prime',
      'unext',
    ]);
  });

  it('jpServicesが無い時はsoleJpServiceへ戻る', () => {
    expect(confirmedDetailServices({ soleJpService: 'abema' }, ctx())).toEqual(['abema']);
  });

  it('空のjpServicesはsoleJpServiceへ戻らず空（未確認扱い）', () => {
    expect(confirmedDetailServices({ jpServices: [], soleJpService: 'hulu' }, ctx())).toEqual([]);
  });

  it('未確認・未知値・作品なし・デモは空', () => {
    expect(confirmedDetailServices({}, ctx())).toEqual([]);
    expect(confirmedDetailServices(null, ctx())).toEqual([]);
    expect(confirmedDetailServices({ jpServices: ['disney' as never] }, ctx())).toEqual([]);
    expect(confirmedDetailServices({ soleJpService: 'netflix' }, ctx({ isDemo: true }))).toEqual([]);
  });

  it('取得時刻が不明・72時間以上（境界含む）・未来なら空、72時間未満だけ使う', () => {
    const w = { soleJpService: 'netflix' as const };
    expect(confirmedDetailServices(w, ctx({ fetchedAtMs: null }))).toEqual([]);
    expect(confirmedDetailServices(w, ctx({ fetchedAtMs: now - DETAIL_SERVICES_MAX_AGE_MS - 1 }))).toEqual([]);
    expect(confirmedDetailServices(w, ctx({ fetchedAtMs: now + 1 }))).toEqual([]);
    expect(confirmedDetailServices(w, ctx({ fetchedAtMs: now - DETAIL_SERVICES_MAX_AGE_MS }))).toEqual([]);
    expect(confirmedDetailServices(w, ctx({ fetchedAtMs: now - DETAIL_SERVICES_MAX_AGE_MS + 1 }))).toEqual(['netflix']);
    expect(confirmedDetailServices({ jpServices: ['hulu'] }, ctx({ fetchedAtMs: now - DETAIL_SERVICES_MAX_AGE_MS }))).toEqual([]);
    expect(DETAIL_SERVICES_MAX_AGE_MS).toBe(72 * 60 * 60 * 1000);
  });

  it('検索リンクは確認済みの社だけ、直リンク時はNetflix検索を省く', () => {
    const q = encodeURIComponent('作品');
    expect(detailServiceSearchLinks('作品', ['netflix', 'hulu'], { isDemo: false, omitNetflix: false })).toEqual([
      { id: 'netflix', name: 'Netflix', href: `https://www.netflix.com/search?q=${q}` },
      { id: 'hulu', name: 'Hulu', href: `https://www.hulu.jp/search?q=${q}` },
    ]);
    expect(detailServiceSearchLinks('作品', ['netflix', 'hulu'], { isDemo: false, omitNetflix: true }).map((l) => l.id)).toEqual(['hulu']);
    expect(detailServiceSearchLinks('作品', [], { isDemo: false, omitNetflix: false })).toEqual([]);
    expect(detailServiceSearchLinks('作品', ['prime'], { isDemo: true, omitNetflix: false })).toEqual([]);
    expect(detailServiceSearchLinks('  ', ['prime'], { isDemo: false, omitNetflix: false })).toEqual([]);
  });

  it('自作アイコンのみ（外部画像・通信・公式ロゴ画像なし）', () => {
    for (const src of [iconsSource, netflixSource.slice(netflixSource.indexOf('SEARCH_SERVICES'))]) {
      expect(src).not.toMatch(/<img|\.png|\.svg['"]|xlink:href|fetch\(/);
    }
    expect(iconsSource).toContain('export function serviceBadge(');
    for (const id of ['netflix', 'prime', 'unext', 'hulu', 'abema']) expect(css).toContain(`.service-badge-${id}`);
  });
});
