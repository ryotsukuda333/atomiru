// 日本向け複数配信サービス対応の公開文言: Netflix限定と誤解させる表記が残っていないことの回帰テスト。
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import indexHtml from '../index.html?raw';
import infoSource from '../src/ui/info.ts?raw';
import settingsSource from '../src/ui/settings.ts?raw';
import appSource from '../src/ui/app.ts?raw';
import shareSource from '../src/ui/share.ts?raw';
import sharePageSource from '../worker/share-page.ts?raw';
import { SITE_DESCRIPTION } from '../src/ui/share';
import { renderSharePage } from '../worker/share-page';

const read = (p: string): string => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const readme = read('../README.md');
const pkg = JSON.parse(read('../package.json')) as { description: string };

const SERVICES = 'Netflix・Prime Video・U-NEXT・Hulu・ABEMA';
// 旧来のNetflix単社前提の言い回し。
const NETFLIX_ONLY = [
  /日本のNetflixで観られる/,
  /Netflixで配信されている可能性/,
  /Netflixで確認/,
  /Netflix(?:全体)?の?全?作品数/,
  /Netflixの評価/,
  /Netflixのマイリスト/,
  /Netflixのアカウント/,
  /アトミル｜Netflix/,
  /Netflix、TMDBとは関係/,
];

describe('複数配信サービス対応の文言', () => {
  it.each([
    ['index.html', indexHtml],
    ['info.ts', infoSource],
    ['settings.ts', settingsSource],
    ['app.ts', appSource],
    ['share.ts', shareSource],
    ['share-page.ts', sharePageSource],
    ['README.md', readme],
    ['package.json', pkg.description],
  ])('%s にNetflix限定の言い回しが無い', (_name, src) => {
    for (const re of NETFLIX_ONLY) expect(src).not.toMatch(re);
  });

  it('SEO/OGP/Xと共有ページの説明に5社といずれかの候補である旨が入る', () => {
    expect(SITE_DESCRIPTION).toContain(`${SERVICES}のいずれか`);
    expect(indexHtml).toContain(`${SERVICES}のいずれか`);
    expect(pkg.description).toContain(`${SERVICES}のいずれか`);
    const work = renderSharePage('https://a.example', { mediaType: 'movie', id: 1 }, { title: '題', mediaType: 'movie', year: 2020, posterUrl: null });
    expect(work).toContain(`${SERVICES}のいずれか`);
    expect(work).toContain('配信を保証するものではありません');
    expect(renderSharePage('https://a.example', { mediaType: 'tv', id: 2 }, null)).toContain(SITE_DESCRIPTION);
  });

  it('利用規約: 取得できたサービスのいずれか・全件/独占判定でない・配信先を確認は配信保証でない', () => {
    expect(infoSource).toContain(`${SERVICES}のうち情報を取得できたサービスのいずれか`);
    expect(infoSource).toContain('全配信作品を網羅するものではなく、独占配信かどうかも判定しません');
    expect(infoSource).toContain('「配信先を確認」はTMDBの日本の配信先ページを開くだけで、配信を保証するものではありません');
    expect(infoSource).not.toContain('検索ボタンは作品名で検索するだけ');
  });

  it('非公式・帰属・端末内保存・外部送信の記載は維持', () => {
    expect(indexHtml).toContain('非公式');
    expect(indexHtml).toContain('端末内');
    expect(settingsSource).toContain('非公式・非商用');
    expect(shareSource).toContain('This product uses the TMDB API');
    expect(infoSource).toContain("h('p', { class: 'tmdb-notice', lang: 'en' }, TMDB_NOTICE)");
    expect(infoSource).toContain('外部サイトへのリンクを押したときだけ');
    expect(sharePageSource).toContain('アトミルは非公式サービスです');
  });

  it('README: 旧版はNetflix単社、次期初回から複数、JPプロバイダ有無で変動', () => {
    expect(readme).toContain('旧版の候補一覧は、その有効期限まで Netflix 単社');
    expect(readme).toContain('次の版の初回生成から複数サービス');
    expect(readme).toContain('JP プロバイダ一覧で ID を取得できたかどうかで版ごとに変わる');
  });
});
