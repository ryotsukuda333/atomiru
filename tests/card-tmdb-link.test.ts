import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import appSource from '../src/ui/app.ts?raw';
import { INTERACTIVE_SELECTOR } from '../src/gestures/swipe';
import { tmdbUrl } from '../src/ui/format';
import iconsSource from '../src/ui/icons.ts?raw';
import settingsSource from '../src/ui/settings.ts?raw';
import { POSTER_ZOOM_KEY, readPosterZoom, writePosterZoom } from '../src/ui/action-pref';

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

  it('新規タブ・noopener noreferrer・作品名入りtitle/aria-label・文字やロゴなしの自作フィルムSVG', () => {
    const body = fnBody('cardTmdbLink');
    expect(body).toContain("target: '_blank'");
    expect(body).toContain("rel: 'noopener noreferrer'");
    expect(body).toContain('const label = `「${title}」の作品情報をTMDBで開く（新しいタブ）`;');
    expect(body).toContain('title: label');
    expect(body).toContain("'aria-label': label");
    expect(body).toContain('tmdbFilmIcon()');
    expect(body).not.toContain('tmdbLogo');
    expect(body).not.toContain('↗');
    expect(appSource).not.toContain('tmdb-attribution.svg');
  });

  it('フィルムSVGは見本Dと同じ形（白線・24枠・aria-hidden）', () => {
    const start = iconsSource.indexOf('export function tmdbFilmIcon(');
    const body = iconsSource.slice(start, iconsSource.indexOf('\n}\n', start));
    expect(body).toContain("viewBox: '0 0 24 24'");
    expect(body).toContain("stroke: '#fff'");
    expect(body).toContain("'stroke-width': '1.5'");
    expect(body).toContain("'aria-hidden': 'true'");
    expect(body).toContain("['rect', { x: 3.5, y: 4, width: 17, height: 16, rx: 2 }]");
    expect(body).toContain("'M7.5 4 V20 M16.5 4 V20 M7.5 12 H16.5'");
    expect(body).toContain("'M3.5 8 H7.5 M3.5 12 H7.5 M3.5 16 H7.5 M16.5 8 H20.5 M16.5 12 H20.5 M16.5 16 H20.5'");
    expect(body).not.toContain("'text'");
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

  it('見本D：46pxの丸・白い細枠・半透明の黒、行は右寄せ', () => {
    const link = ruleBody('.ticket .card-tmdb-link');
    expect(link).toContain('width: 46px');
    expect(link).toContain('height: 46px');
    expect(link).toContain('border-radius: 50%');
    expect(link).toContain('border: 1.5px solid rgb(255 255 255 / 0.9)');
    expect(link).toContain('background: rgb(0 0 0 / 0.45)');
    expect(link).toContain('backdrop-filter: blur(4px)');
    expect(ruleBody('.ticket .card-tmdb-row')).toContain('justify-content: flex-end');
    expect(stylesCss).not.toContain('card-tmdb-logo');
    expect(stylesCss).not.toContain('card-tmdb-chip');
  });
});

describe('探すカードのポスター「寄る」', () => {
  it('現在カード（renderCard）だけで開始し、背面カード・一覧・詳細では呼ばない', () => {
    expect(fnBody('renderCard')).toContain('this.posterPush(work.key, poster);');
    // renderCardと、設定の再オン時（setPosterZoom）の現在カードだけ。
    expect(appSource.match(/this\.posterPush\(/g)).toHaveLength(2);
    expect(fnBody('setPosterZoom')).toContain('this.posterPush(cur.key, cur.poster)');
    expect(fnBody('posterEl')).not.toContain('poster-push');
  });

  it('読み込み成功から開始、欠損・reduced-motion・設定オフは動かさず、初回案内中は待つ', () => {
    const body = fnBody('posterPush');
    expect(body).toContain("poster.querySelector('img')");
    expect(body).toContain('if (!img || !this.posterZoom || prefersReducedMotion()) return;');
    expect(body).toContain("img.addEventListener('load', begin, { once: true })");
    expect(body).toContain('img.complete && img.naturalWidth > 0');
    expect(body).toMatch(/if \(this\.firstHint\.active\) \{\s*setTimeout\(begin, POSTER_PUSH_WAIT_MS\)/);
  });

  it('同じ作品の再描画では開始時刻から続け、最初からやり直さない', () => {
    const body = fnBody('posterPush');
    expect(body).toContain('const started = this.posterPushStarted.get(key);');
    expect(body).toMatch(/if \(started !== undefined\) \{\s*apply\(started\);\s*return;/);
    expect(body).toContain("'--push-elapsed'");
    expect(body.match(/this\.posterPushStarted\.set\(/g)).toHaveLength(1);
  });

  it('100→109%・4秒・滑らかな減速・1回・保持、reduced-motionでは止める', () => {
    // 下敷き（.ticket-peek）にも同じ規則で掛かる（正式カードへ同じ時計で引き継ぐため）。
    const rule = ruleBody('.ticket .card-poster img.poster-push');
    expect(rule).toContain('animation: poster-push 4000ms cubic-bezier(0.16, 0.84, 0.3, 1) var(--push-elapsed, 0ms) 1 both');
    expect(stylesCss).not.toContain('.ticket:not(.ticket-peek) .card-poster img.poster-push');
    expect(stylesCss).toMatch(/@keyframes poster-push \{\s*from \{\s*transform: scale\(1\);\s*\}\s*to \{\s*transform: scale\(1\.09\);/);
    expect(stylesCss).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.ticket \.card-poster img\.poster-push \{\s*animation: none;/);
  });

  it('確定操作時に次の作品と開始時刻を取り、保存成功時だけ下敷きに最初から掛けて同じ時計を引き継ぐ', () => {
    const decide = fnBody('async decide');
    const record = decide.indexOf('const pushNext = animate ? { key: this.nextKeyAfter(key), startedAt: performance.now() } : null;');
    expect(record).toBeGreaterThan(0);
    // 記録は保存（storage.decide）より前、適用は成功分岐の下敷き挿入時だけ。
    expect(record).toBeLessThan(decide.indexOf('storage.decide(key, status'));
    const failBranch = decide.slice(decide.indexOf('if (!result.ok) {'), decide.indexOf('} else {', decide.indexOf('if (!result.ok) {')));
    expect(failBranch).not.toContain('peekPush');
    const apply = decide.indexOf('this.peekPush(pushNext.key, peek, pushNext.startedAt)');
    expect(apply).toBeGreaterThan(decide.indexOf('peek = this.nextPeek(key);'));
    expect(apply).toBeLessThan(decide.indexOf('card.parentElement?.insertBefore(peek, card)'));
    expect(appSource.match(/this\.peekPush\(/g)).toHaveLength(1);
  });

  it('下敷きの寄る：設定オフ・reduced-motion・初回案内中・画像なしでは掛けず、開始時刻を正式カードと共有', () => {
    const body = fnBody('peekPush');
    expect(body).toContain('if (!img || !this.posterZoom || prefersReducedMotion() || this.firstHint.active) return;');
    expect(body).toContain('const started = this.posterPushStarted.get(key) ?? from;');
    expect(body).toContain('this.posterPushStarted.set(key, started);');
    expect(body).toContain("'--push-elapsed'");
    // 先読み済みは挿入前に適用、未読込は下敷きのままの間の読み込み成功時だけ。
    expect(body).toContain('if (img.complete && img.naturalWidth > 0) apply(startedAt);');
    expect(body).toContain("!img.closest('.ticket-peek')");
  });

  it('次の1枚だけポスターCDNのURLを先読み（上流APIなし・同じURLは重ねない）', () => {
    const body = fnBody('prefetchNextPoster');
    expect(body).toContain('const next = this.nextKeyAfter(currentKey);');
    expect(body).toContain('posterSource(work.id, work.posterPath, this.snap?.imageConfig ?? null)');
    expect(body).toContain('this.prefetchedPosterSrc === src.src');
    expect(body).toContain("img.referrerPolicy = 'no-referrer';");
    expect(body).not.toMatch(/fetch\(|api\.themoviedb/);
    expect(fnBody('renderDiscover')).toContain('this.prefetchNextPoster(work.key);');
  });
});

describe('「寄る」のオン・オフ設定', () => {
  it('標準オン、オフだけ"0"で保存し再訪時に復元、読み書き不可でも例外にしない', () => {
    const data = new Map<string, string>();
    const s = {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    };
    expect(readPosterZoom(s)).toBe(true);
    writePosterZoom(s, false);
    expect(data.get(POSTER_ZOOM_KEY)).toBe('0');
    expect(readPosterZoom(s)).toBe(false);
    writePosterZoom(s, true);
    expect(data.has(POSTER_ZOOM_KEY)).toBe(false);
    expect(readPosterZoom(s)).toBe(true);
    const broken = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    };
    expect(readPosterZoom(broken)).toBe(true);
    expect(() => writePosterZoom(broken, false)).not.toThrow();
    expect(readPosterZoom(null)).toBe(true);
    expect(() => writePosterZoom(null, false)).not.toThrow();
  });

  it('切替はページ内の状態を先に変え（保存失敗でも有効）、オフは表示中も即座に静止して開始時刻を捨てる', () => {
    const body = fnBody('setPosterZoom');
    expect(body.indexOf('this.posterZoom = on;')).toBeLessThan(body.indexOf('writePosterZoom(defaultPrefStorage(), on);'));
    expect(body).toContain('this.posterPushStarted.clear();');
    expect(body).toContain("querySelectorAll<HTMLElement>('img.poster-push')");
    expect(body).toContain("img.classList.remove('poster-push');");
    expect(body).toContain("img.style.removeProperty('--push-elapsed');");
    expect(appSource).toContain('private posterZoom = readPosterZoom(defaultPrefStorage());');
  });

  it('オフ中は初回案内の待機タイマー・読み込み待ちから勝手に再開しない', () => {
    const body = fnBody('posterPush');
    const begin = body.slice(body.indexOf('const begin = (): void => {'));
    expect(begin).toMatch(/if \(!this\.posterZoom \|\| !img\.isConnected/);
    expect(begin.indexOf('!this.posterZoom')).toBeLessThan(begin.indexOf('setTimeout(begin, POSTER_PUSH_WAIT_MS)'));
  });

  it('メニューに常時表示の近くで「ポスターをゆっくり拡大する」（reduced-motion優先の注記つき）', () => {
    expect(settingsSource).toContain("id: 'poster-zoom'");
    expect(settingsSource).toContain('ポスターをゆっくり拡大する');
    expect(settingsSource).toContain('動きを減らす');
    expect(settingsSource).toMatch(/actionPref\(ctx\),\s*posterZoomPref\(ctx\),/);
    expect(appSource).toContain('posterZoom: {');
  });
});
