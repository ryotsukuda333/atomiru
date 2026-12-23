// 本番公開向けSEO: title/description/OGP/Xの整合、robots.txt・sitemap.xml、本番だけのJSON-LD、架空デモのnoindex。
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import indexHtml from '../index.html?raw';
import appSource from '../src/ui/app.ts?raw';
import { ABOUT_LEAD, ABOUT_PARAGRAPHS, ABOUT_TITLE } from '../src/ui/info';
import { applySiteHead, DEMO_ROBOTS_META, websiteJsonLd } from '../vite.config';
import { PublicSiteUrlError } from '../src/ui/share';

const read = (p: string): string => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const robots = read('../public/robots.txt');
const sitemap = read('../public/sitemap.xml');
const PROD = 'https://atomiru.pages.dev/';

function meta(html: string, attr: 'name' | 'property', key: string): string {
  const m = html.match(new RegExp(`<meta ${attr}="${key}" content="([^"]*)"`));
  expect(m, key).not.toBeNull();
  return m![1]!;
}

function jsonLd(html: string): Record<string, unknown>[] {
  return [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]!));
}

describe('index.html のtitle・description・OGP・X', () => {
  const title = indexHtml.match(/<title>([^<]*)<\/title>/)![1]!;
  const description = meta(indexHtml, 'name', 'description');

  it('titleにアトミル・映画/ドラマ/アニメ・スワイプが入り、Netflix限定と読めない', () => {
    expect(title).toBe('アトミル｜動画配信の映画・ドラマ・アニメをスワイプで探す');
    for (const w of ['アトミル', '映画', 'ドラマ', 'アニメ', 'スワイプ']) expect(title).toContain(w);
    expect(title).not.toContain('Netflix');
    expect(description).toMatch(/アトミル.*Netflix・Prime Video・U-NEXT・Hulu・ABEMAのいずれか.*映画・ドラマ・アニメ.*スワイプ/);
    expect(description).toContain('端末内');
    expect(description).toContain('非公式');
    expect(description.length).toBeLessThanOrEqual(120);
  });

  it('OGP・Xのtitle/descriptionはtitle・descriptionと一致', () => {
    expect(meta(indexHtml, 'property', 'og:title')).toBe(title);
    expect(meta(indexHtml, 'name', 'twitter:title')).toBe(title);
    expect(meta(indexHtml, 'property', 'og:description')).toBe(description);
    expect(meta(indexHtml, 'name', 'twitter:description')).toBe(description);
  });

  it('ソースのindex.htmlにはnoindex・JSON-LDを直書きしない（ビルド時に分岐）', () => {
    expect(indexHtml).not.toMatch(/name="robots"|application\/ld\+json/);
  });
});

describe('favicon・application-name', () => {
  const brand = read('../public/brand/atomiru.svg');
  const favicon = read('../public/favicon.svg');
  const timelineSrc = read('../pages/lib/timeline.js');
  const shareSrc = read('../worker/share-page.ts');

  it('index.html・timeline・共有ページが同じアイコン群とapplication-nameを1組ずつ持つ', () => {
    for (const src of [indexHtml, timelineSrc, shareSrc]) {
      expect(src).toMatch(/<meta name="application-name" content="アトミル"/);
      expect(src).toMatch(/<link rel="icon" href="\/favicon\.ico" sizes="any"/);
      expect(src).toMatch(/<link rel="icon" href="\/favicon\.svg" type="image\/svg\+xml"/);
      expect(src).toMatch(/<link rel="icon" href="\/favicon-96\.png" type="image\/png" sizes="96x96"/);
      expect(src).toMatch(/<link rel="apple-touch-icon" href="\/apple-touch-icon\.png" sizes="180x180"/);
      expect(src.match(/rel="icon"/g)).toHaveLength(3);
      expect(src.match(/rel="apple-touch-icon"/g)).toHaveLength(1);
      expect(src).not.toMatch(/rel="icon" href="[^"]*brand\/atomiru\.svg/);
    }
  });

  it('favicon.svgは正方形・クリーム背景で、ロゴの猫の頭と目をそのまま使い文字を含まない', () => {
    const vb = favicon.match(/viewBox="([^"]+)"/)![1]!.split(/\s+/).map(Number);
    expect(vb[2]).toBe(vb[3]);
    expect(favicon).toMatch(/<rect [^>]*fill="#fff7e8"/i);
    const head = brand.match(/<path d="M44 110[^"]*"\/>/)![0];
    expect(favicon).toContain(head);
    for (const c of brand.match(/<circle [^>]*\/>/g)!) expect(favicon).toContain(c);
    expect(favicon).not.toMatch(/<text|<title|stroke=|#c72b18/);
  });
});

describe('ビルド時head（applySiteHead）', () => {
  it('本番（shared＋公開URL）: canonical・og:url・絶対画像に加え、WebSite JSON-LD（アトミル）を1つ', () => {
    const out = applySiteHead(indexHtml, 'shared', PROD);
    expect(out).toContain(`<link rel="canonical" href="${PROD}" />`);
    expect(out).toContain(`<meta property="og:url" content="${PROD}" />`);
    expect(out).toContain(`<meta property="og:image" content="${PROD}brand/atomiru-share.png"`);
    expect(out).not.toContain('name="robots"');
    const ld = jsonLd(out);
    expect(ld).toEqual([{ '@context': 'https://schema.org', '@type': 'WebSite', name: 'アトミル', alternateName: 'Atomiru', url: PROD, inLanguage: 'ja' }]);
    expect(out.indexOf('application/ld+json')).toBeLessThan(out.indexOf('</head>'));
  });

  it('shared でも公開URL未設定なら何も加えない（従来どおり）', () => {
    expect(applySiteHead(indexHtml, 'shared', null)).toBe(indexHtml);
  });

  it('架空デモ: 公開URLがあってもnoindexを付け、canonical・og:url・JSON-LDは出さない', () => {
    for (const url of [null, PROD]) {
      const out = applySiteHead(indexHtml, 'demo', url);
      expect(out).toContain(DEMO_ROBOTS_META);
      expect(DEMO_ROBOTS_META).toContain('noindex');
      expect(out).not.toMatch(/rel="canonical"|og:url|application\/ld\+json/);
    }
  });

  it('公開URLの検証はモードにかかわらず維持（不正値は例外）', () => {
    expect(() => applySiteHead(indexHtml, 'shared', 'https://localhost/')).toThrow(PublicSiteUrlError);
    expect(() => applySiteHead(indexHtml, 'demo', 'http://atomiru.pages.dev/')).toThrow(PublicSiteUrlError);
  });

  it('JSON-LDは<をエスケープし</script>を作らない', () => {
    expect(websiteJsonLd('https://a.example/</script>')).not.toContain('</script><');
    expect(websiteJsonLd('https://a.example/</script>').match(/<\/script>/g)).toHaveLength(1);
  });
});

describe('JavaScript実行前の本文', () => {
  const body = indexHtml.slice(indexHtml.indexOf('<body>'));
  // #app は起動時に中身が置き換わる。本文（アトミルとは）もこの中に置き、#appの外には何も置かない。
  const app = body.slice(body.indexOf('<div id="app"'), body.indexOf('<script type="module"'));
  const about = app.match(/<section class="boot-about"[\s\S]*?<\/section>/)?.[0] ?? '';
  const styles = read('../src/styles.css');

  it('h1は#app内に1つだけで、起動後はヘッダーのロゴのh1だけになる', () => {
    expect(body.match(/<h1\b/g)).toHaveLength(1);
    expect(app).toMatch(/<h1 class="boot-title">アトミル｜[^<]+<\/h1>/);
    // #app のdivは閉じており、その後ろ（scriptの手前）に本文を置かない。
    expect(app.match(/<div\b/g)).toHaveLength(app.match(/<\/div>/g)!.length);
    expect(app.trim().endsWith('</div>')).toBe(true);
    expect(body).not.toMatch(/<footer|<details|class="about"/);
    expect(appSource).toContain('root.replaceChildren(');
    expect(appSource.match(/'h1'/g)).toHaveLength(1);
  });

  it('起動中の画面は初期HTMLと同じ文を出す（ちらつき防止）', () => {
    expect(app.match(/class="boot-title">([^<]+)</)![1]).toBe(ABOUT_TITLE);
    expect(app.match(/class="boot-lead">([^<]+)</)![1]).toBe(ABOUT_LEAD);
    expect(appSource).toContain("h('p', { class: 'boot-title' }, ABOUT_TITLE)");
    expect(appSource).toContain("h('p', { class: 'boot-lead' }, ABOUT_LEAD)");
    expect(appSource).toMatch(/class: 'boot-about'[\s\S]{0,160}'アトミルとは'\),\s*\.\.\.ABOUT_PARAGRAPHS\.map/);
  });

  it('JavaScript実行後も、サイトの見出しと使い方の短い説明はヘッダー（起動後も残る領域）のDOMに残る', () => {
    const header = appSource.slice(appSource.indexOf("'header',"), appSource.indexOf("h('div', { class: 'header-actions' }"));
    // 見出しはh1の中（ロゴのボタンの外）でh1の名前は「アトミル｜…」。ボタンの名前は「アトミル」のまま。
    expect(header).toMatch(/alt: 'アトミル'[^)]*\),\s*\),\s*(\/\/[^\n]*\n\s*)?h\('span', \{ class: 'visually-hidden', 'data-fid': 'site-title' \}, ABOUT_TITLE\.replace\(\/\^アトミル\/, ''\)\)/);
    expect(header).toContain("h('p', { class: 'visually-hidden', 'data-fid': 'site-lead' }, ABOUT_LEAD)");
    expect(ABOUT_TITLE.startsWith('アトミル｜')).toBe(true);
    // 起動中（.booting）はヘッダーを隠すだけで、DOMからは除かない。
    expect(appSource).toContain("this.root.classList.toggle('booting', booting);");
  });

  it('「読み込み中」とnoscriptだけを検索の抜粋から外す（data-nosnippetが有効なdivに付ける）', () => {
    const excluded = body.match(/<div class="boot-status" data-nosnippet>([\s\S]*?)<\/div>/)![1]!;
    expect(excluded).toContain('読み込み中');
    expect(excluded).toContain('<noscript>');
    expect(body.match(/data-nosnippet/g)).toHaveLength(1);
    expect(body.match(/読み込み中/g)).toHaveLength(1);
  });

  it('#app内の通常の段落に、対象・使い方・保存・配信確認の説明があり、案内の「アトミルとは」と同じ文', () => {
    expect(about).toMatch(/<h2 id="boot-about-title">アトミルとは<\/h2>/);
    expect([...about.matchAll(/<p>([^<]+)<\/p>/g)].map((m) => m[1])).toEqual([...ABOUT_PARAGRAPHS]);
    expect(about).not.toContain('タイムライン');
    for (const w of [
      'Netflix・Prime Video・U-NEXT・Hulu・ABEMAのいずれか', '映画・ドラマ・アニメ', '画像', '1作ずつ', '右へスワイプ', '左へスワイプ',
      'あとで観る', 'ログインは不要', 'この端末のブラウザー内だけに保存', '各配信サービスで確認', '非公式',
    ]) {
      expect(about).toContain(w);
    }
    expect(body).not.toMatch(/\shidden\b|display:\s*none|visually-hidden/);
    expect(styles.match(/\n\.boot-about[^{]*\{[^}]*\}/g)!.join('')).not.toMatch(/display: none|clip|opacity|position/);
    expect(styles).not.toMatch(/\n\.about[ {]/);
  });

  it('起動画面は説明を覆わず、JavaScript無効時は「読み込み中」を出さない（説明は隠さない）', () => {
    expect(styles.match(/\n\.boot \{[^}]*\}/)![0]).not.toMatch(/position|inset|z-index/);
    expect(styles).toMatch(/@media \(scripting: none\) \{[\s\S]*?\.boot-text \{\s*display: none;/);
    expect(styles.match(/@media \(scripting: none\) \{[\s\S]*?\n\}/)![0]).not.toContain('boot-about');
  });
});

describe('robots.txt・sitemap.xml', () => {
  it('robots.txtはsitemapを指定し、公開ページ・画像・共有ページのクロールを妨げない', () => {
    expect(robots).toMatch(/^User-agent: \*$/m);
    expect(robots).toMatch(/^Allow: \/$/m);
    expect(robots).toMatch(/^Sitemap: https:\/\/atomiru\.pages\.dev\/sitemap\.xml$/m);
    // Disallow を一切置かない（/brand・/share のOGP画像やXのカード取得も妨げない）。
    expect(robots).not.toMatch(/^\s*Disallow:/im);
  });

  it('sitemap.xmlはトップと /timeline だけ（個別の記録ページは含めない）', () => {
    expect(sitemap.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(sitemap).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
    const locs = [...sitemap.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]);
    expect(locs).toEqual([PROD, `${PROD}timeline`]);
  });
});
