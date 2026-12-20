import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import appSource from '../src/ui/app.ts?raw';
import iconsSource from '../src/ui/icons.ts?raw';
import netflixSource from '../src/ui/netflix.ts?raw';
import { serviceSearchLinks } from '../src/ui/netflix';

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

  it('既存の検証済みNetflix直リンクは維持し、Netflix検索は5社グリッドに重複させない', () => {
    const fn = appSource.slice(appSource.indexOf('private renderDetail('));
    expect(fn).toContain("nf.dataset['kind'] === 'title'");
    expect(fn).toContain('this.serviceSearchEl(e)');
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
