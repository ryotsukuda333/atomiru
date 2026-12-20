import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import appSource from '../src/ui/app.ts?raw';
import { INTERACTIVE_SELECTOR } from '../src/gestures/swipe';
import { tmdbUrl } from '../src/ui/format';

// vitestではCSSの?rawが空になるため、ファイルを直接読む。
const stylesCss = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf8');

function ruleBody(selector: string): string {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = stylesCss.match(new RegExp(`(?:^|\\n)${esc}\\s*\\{([^}]*)\\}`));
  return m?.[1] ?? '';
}

function fnBody(name: string): string {
  const start = appSource.indexOf(`  private ${name}(`);
  const next = appSource.indexOf('\n  private ', start + 1);
  return appSource.slice(start, next);
}

describe('探すカードのTMDB作品詳細リンク', () => {
  it('既存のtmdbUrlを再利用し、デモ・無効キーでは出さない', () => {
    const body = fnBody('cardTmdbLink');
    expect(body).toContain('this.isDemo ? null : tmdbUrl(key)');
    expect(body).toContain('if (!url) return [];');
    expect(tmdbUrl('movie:603')).toBe('https://www.themoviedb.org/movie/603');
    expect(tmdbUrl('tv:1399')).toBe('https://www.themoviedb.org/tv/1399');
    expect(tmdbUrl('movie:900000001')).toBeNull(); // 架空デモID
  });

  it('新規タブ・noopener noreferrer・作品名入りaria-label・公式ロゴ（?no-inline）', () => {
    const body = fnBody('cardTmdbLink');
    expect(body).toContain("target: '_blank'");
    expect(body).toContain("rel: 'noopener noreferrer'");
    expect(body).toMatch(/'aria-label': `TMDBで「\$\{title\}」の作品詳細を見る（新しいタブ）`/);
    expect(appSource).toContain("import tmdbLogo from '../assets/tmdb-attribution.svg?no-inline';");
    expect(body).toContain('src: tmdbLogo');
    expect(body).toContain('↗');
  });

  it('現在カード（renderCard）の題名直上にだけ置き、背面カードには置かない', () => {
    const render = fnBody('renderCard');
    const link = render.indexOf('this.cardTmdbLink(work.key, title)');
    expect(link).toBeGreaterThan(0);
    expect(link).toBeLessThan(render.indexOf("h('h3', { id: 'card-title'"));
    expect(appSource.match(/cardTmdbLink\(/g)).toHaveLength(2); // 定義と現在カードの1か所のみ
    const peekStart = appSource.indexOf("'ticket ticket-peek'");
    expect(appSource.slice(peekStart - 400, peekStart + 400)).not.toContain('card-tmdb');
  });

  it('リンクはスワイプ開始対象外、行の余白はスワイプ可能', () => {
    const selectors = INTERACTIVE_SELECTOR.split(',').map((s) => s.trim());
    expect(selectors).toContain('a[href]');
    // 行（.card-tmdb-row）はdata-no-swipe等を付けない。
    expect(fnBody('cardTmdbLink')).not.toContain('data-no-swipe');
  });

  it('ロゴは横幅68px・縦横比保持、タップ領域は高さ44px、濃い地', () => {
    const logo = ruleBody('.ticket .card-tmdb-logo');
    expect(logo).toContain('width: 68px');
    expect(logo).toContain('height: auto');
    expect(logo).toContain('aspect-ratio: 273.42 / 35.52');
    expect(logo).not.toContain('filter');
    const link = ruleBody('.ticket .card-tmdb-link');
    expect(link).toContain('min-height: 44px');
    expect(link).toContain('max-width: 100%');
    expect(ruleBody('.ticket .card-tmdb-chip')).toContain('background: #0d253f');
    expect(ruleBody('.ticket .card-tmdb-row')).toContain('justify-content: flex-end');
  });
});
