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

  it('詳細は新しいタブ・noopener noreferrer・社名明記・配信保証でない旨', () => {
    const fn = appSource.slice(appSource.indexOf('private serviceSearchEl('), appSource.indexOf('private shareAnchor('));
    expect(fn).toContain("'作品名で検索'");
    expect(fn).toContain("target: '_blank'");
    expect(fn).toContain("rel: 'noopener noreferrer'");
    expect(fn).toContain('serviceBadge(l.id)');
    expect(fn).toContain('l.name');
    expect(fn).toContain('↗');
    expect(fn).toContain('配信中であることは保証しません');
    expect(fn).toContain('this.isDemo || tmdbUrl(e.key) === null');
  });

  it('Netflix直リンクは確認済みの時だけ出し、出す時はNetflix検索をグリッドに重複させない', () => {
    const fn = appSource.slice(appSource.indexOf('private renderDetail('));
    expect(fn).toContain('const confirmed = this.detailServices(e)');
    expect(fn).toContain("confirmed.includes('netflix') ? this.netflixAnchor(");
    expect(fn).toContain("nf.dataset['kind'] === 'title'");
    expect(fn).toContain('this.serviceSearchEl(e, confirmed, nfDirect)');
  });

  it('詳細の配信先はjpServices優先・soleJpServiceへ戻り、既存の取得時刻で鮮度判定する', () => {
    const fn = appSource.slice(appSource.indexOf('private detailServices('), appSource.indexOf('private serviceSearchEl('));
    expect(fn).toContain('sourceFetchedAt');
    expect(fn).toContain('confirmedDetailServices(src.services');
    expect(fn).toContain('this.isDemo || tmdbUrl(e.key) === null');
    // 作品がある時は長期DB項目→基準カタログの取得時刻。保存metadataは作品が無い時だけ。
    const withWork = fn.slice(fn.indexOf('? { services: e.work'), fn.indexOf(': { services: e.meta'));
    expect(withWork).toContain('this.library?.entry(e.key)?.sourceFetchedAt ?? this.baseSnap?.catalog?.sourceFetchedAt');
    expect(withWork).not.toContain('e.meta');
    expect(fn).toContain(': { services: e.meta ? { jpServices: e.meta.jpServices } : null, at: e.meta?.sourceFetchedAt ?? null }');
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
    expect(css).toMatch(/\.service-search-grid\s*\{[^}]*display: grid/);
  });

  it('作品名で検索は2列固定・社名を省略しない（折返し可）・44px維持', () => {
    const block = (re: RegExp) => css.match(re)?.[1] ?? '';
    const grid = block(/\.service-search-grid\s*\{([^}]*)\}/);
    expect(grid).toContain('grid-template-columns: repeat(2, minmax(0, 1fr))');
    expect(grid).not.toMatch(/auto-fill|auto-fit|repeat\(3/);
    const link = block(/\.service-search-link\s*\{([^}]*)\}/);
    expect(link).toContain('min-height: 44px');
    expect(link).not.toContain('white-space: nowrap');
    const name = block(/\.service-search-name\s*\{([^}]*)\}/);
    expect(name).not.toMatch(/text-overflow: ellipsis|white-space: nowrap/);
  });
});
