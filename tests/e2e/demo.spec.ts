// 架空デモのブラウザーE2E。実API・実データは使わない。外部通信はすべてrouteで拒否し、
// 自サイトへの通信と上流（TMDB/JustWatch）へのattemptを別々に集計する。
// 作品名・IDは固定せず画面から読む（並び順は端末ごとの固定順列）。
import { test as base, expect, type Locator, type Page } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';

// ---------------------------------------------------------------- 通信の集計

interface NetLog {
  /** ブラウザー→自サイト（同一オリジン）。pathnameだけ記録。 */
  readonly local: string[];
  /** ブラウザー→TMDB/JustWatch（上流）。送信前に拒否したattempt。 */
  readonly upstream: string[];
  /** その他の外部ホスト。送信前に拒否したattempt。 */
  readonly otherExternal: string[];
}

const UPSTREAM_HOST = /(^|\.)(themoviedb\.org|tmdb\.org|justwatch\.com)$/i;

const test = base.extend<{ net: NetLog }>({
  net: [
    async ({ context, baseURL }, use, testInfo) => {
      const origin = new URL(baseURL ?? 'http://127.0.0.1:4173').origin;
      const net: NetLog = { local: [], upstream: [], otherExternal: [] };
      await context.route(
        () => true,
        async (route) => {
          const url = new URL(route.request().url());
          if (url.origin === origin) {
            net.local.push(url.pathname);
            await route.continue();
            return;
          }
          (UPSTREAM_HOST.test(url.hostname) ? net.upstream : net.otherExternal).push(url.host);
          await route.abort('blockedbyclient');
        },
      );
      await use(net);
      await testInfo.attach('network.json', {
        contentType: 'application/json',
        body: JSON.stringify(
          {
            localRequests: net.local.length,
            localApiRequests: net.local.filter((p) => p.startsWith('/api/')).length,
            upstreamAttempts: net.upstream,
            otherExternalAttempts: net.otherExternal,
          },
          null,
          1,
        ),
      });
      expect(net.upstream, 'TMDB/JustWatch上流への送信attempt').toEqual([]);
      expect(net.otherExternal, '自サイト以外への送信attempt').toEqual([]);
      // 架空デモは/api/を一切呼ばない（共通キャッシュの取得もしない）。
      expect(net.local.filter((p) => p.startsWith('/api/')), '架空デモでの/api/取得').toEqual([]);
    },
    { auto: true },
  ],
});

// ---------------------------------------------------------------- 画面操作

type Decision = 'save' | 'skip';
type Way = 'button' | 'key' | 'swipe';

interface CardInfo {
  readonly title: string;
  readonly meta: string;
}

interface StoredDecision {
  readonly key: string;
  readonly status: 'saved' | 'skipped';
  readonly updatedAt: string;
}

const DEMO_DB = 'miru-swipe';

const appRoot = (p: Page): Locator => p.locator('#app');
const statusLine = (p: Page): Locator => p.locator('.dock').getByRole('status');
const dock = (p: Page): Locator => p.locator('.dock');
const ticket = (p: Page): Locator => p.getByRole('article');
const skipButton = (p: Page): Locator => p.getByRole('button', { name: /^スキップ: / });
const saveButton = (p: Page): Locator => p.getByRole('button', { name: /^あとで観る: / });
/** 旧仕様の「取り消す」ボタン。現在はどの画面にも出ない（存在しないことの確認用）。 */
const undoButton = (p: Page): Locator => p.getByRole('button', { name: /^取り消す: / });
/**
 * 探すの「↶ 戻る」（直前の判断を1つ取り消す）。現在は画面に出さない（hidden属性・CSSで非表示、Tab対象外）が、
 * 処理は将来用に残しているため、要素を直接locatorで取り、clickイベントを送って潜在機能を検証する。
 */
const backButton = (p: Page): Locator => p.locator('.actions .act.back');
async function clickBack(p: Page): Promise<void> {
  const back = backButton(p);
  await expect(back).toHaveCount(1);
  await expect(back).toBeHidden();
  await back.dispatchEvent('click');
}
const nav = (p: Page): Locator => p.getByRole('navigation', { name: '画面' });
const shelfTab = (p: Page): Locator => nav(p).getByRole('button', { name: /^あとで観る/ });
const discoverTab = (p: Page): Locator => nav(p).getByRole('button', { name: /^探す/ });
const savedCount = (p: Page): Locator => shelfTab(p).locator('.count');
/** 種類の切替（✓は付けない。旧表示の「✓ 」付きも許す）。 */
const filterRadio = (p: Page, label: string): Locator =>
  p.getByRole('radio', { name: new RegExp(`^(?:✓\\s*)?${label}$`) });
/**
 * メニュー→「設定」の作品数を読み、閉じる（探すTOPには件数を出さない）。架空デモは従来モード。
 * total=今回の候補一覧、remaining=選択中の条件で未判断（絞り込みなしは全体の未判断）、remainingAll=全種類の未判断。
 */
async function discoverCounts(p: Page): Promise<{ total: number; remaining: number; remainingAll: number; scope: string | null }> {
  await idle(p);
  const d = await openPrefs(p);
  const box = d.locator('[data-fid="work-counts"]');
  await expect(box.getByRole('heading', { name: '作品数' })).toBeVisible();
  const rows = await box.locator('dl > div').evaluateAll((els) =>
    els.map((el): [string, string] => [el.querySelector('dt')?.textContent ?? '', el.querySelector('dd')?.textContent ?? '']),
  );
  await d.getByRole('button', { name: '閉じる' }).click();
  await expect(d).toHaveCount(0);
  const n = (s: string): number => Number(s.replace(/[^\d]/g, ''));
  const get = (k: string): string | undefined => rows.find(([dt]) => dt === k)?.[1];
  expect(rows.map(([k]) => k).join(), '従来モードは「全体」を名乗らない').not.toContain('全体');
  const total = n(get('今回の候補一覧（読み込み済み）')!);
  const remainingAll = n(get('うち未判断')!);
  const scoped = rows.find(([dt]) => dt.startsWith('うち選択中の条件'));
  const scope = scoped ? /（(.+)）/.exec(scoped[0])![1]! : null;
  return { total, remaining: scoped ? n(scoped[1]) : remainingAll, remainingAll, scope };
}
const shelfItems = (p: Page): Locator => p.locator('section.shelf').getByRole('list').getByRole('listitem');
const settingsButton = (p: Page): Locator => p.getByRole('button', { name: 'メニュー', exact: true });
const settingsDialog = (p: Page): Locator => p.getByRole('dialog', { name: 'メニュー' });
// 折りたたみ中の「続きを表示」はキーボード/スクリーンリーダー向け（視覚的には隠し、focus-visible時だけ表示）。
// はみ出しが無いカードではhidden（アクセシビリティツリーに無い）なので、有無はcountで見る。
const expandButton = (p: Page): Locator => p.getByRole('button', { name: '続きを表示' });
const hasExpandButton = async (p: Page): Promise<boolean> => (await expandButton(p).count()) > 0;
/** 視覚的に隠れていない（focus-visibleで表示されている）こと。 */
async function expectShownWithFocusRing(target: Locator): Promise<void> {
  const r = await target.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return { w: rect.width, h: rect.height, fv: el.matches(':focus-visible'), outline: cs.outlineStyle };
  });
  expect(r.fv, 'focus-visible').toBe(true);
  expect(r.outline).not.toBe('none');
  expect(r.w).toBeGreaterThan(8);
  expect(r.h).toBeGreaterThanOrEqual(24);
}
/** マウス/タップ利用者には見えない（場所も取らない）こと。 */
async function expectVisuallyHidden(target: Locator): Promise<void> {
  const r = await target.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return { w: rect.width, h: rect.height, pos: getComputedStyle(el).position };
  });
  expect(r.pos).toBe('absolute');
  expect(r.w).toBeLessThanOrEqual(1);
  expect(r.h).toBeLessThanOrEqual(1);
}

async function idle(p: Page): Promise<void> {
  await expect(appRoot(p)).not.toHaveAttribute('aria-busy');
}

async function nextFrames(p: Page): Promise<void> {
  await p.evaluate(
    () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
  );
}

async function openApp(p: Page): Promise<void> {
  await p.goto('/');
  await expect(appRoot(p)).toHaveAttribute('data-ready', 'true');
  await expect(p.getByText('候補を読み込んでいます')).toHaveCount(0);
  await idle(p);
}

async function currentCard(p: Page): Promise<CardInfo> {
  const card = ticket(p);
  await expect(card).toBeVisible();
  const title = (await card.getByRole('heading', { level: 3 }).innerText()).trim();
  // タグはチップ表示。従来形式（「映画・アニメ · 2020」）はdata-metaで読む。
  const meta = ((await card.locator('.meta').getAttribute('data-meta')) ?? '').trim();
  return { title, meta };
}

/** ポスター領域をマウスのpointerで横にドラッグする（pointerdown→move→up）。 */
async function swipe(p: Page, dir: 'left' | 'right', ratio = 0.4, release = true): Promise<{ x: number; y: number }> {
  await p.evaluate(() => window.scrollTo(0, 0));
  const poster = ticket(p).locator('.card-poster');
  const pb = await poster.boundingBox();
  const cb = await ticket(p).boundingBox();
  if (!pb || !cb) throw new Error('poster not visible');
  const x = pb.x + pb.width / 2;
  const y = pb.y + Math.min(40, pb.height / 2);
  const dx = (dir === 'right' ? 1 : -1) * cb.width * ratio;
  await p.mouse.move(x, y);
  await p.mouse.down();
  await p.mouse.move(x + dx, y, { steps: 10 });
  if (release) await p.mouse.up();
  return { x, y };
}

async function decide(p: Page, d: Decision, way: Way = 'button'): Promise<CardInfo> {
  await idle(p);
  const info = await currentCard(p);
  if (way === 'button') {
    await (d === 'save' ? saveButton(p) : skipButton(p)).click();
  } else if (way === 'key') {
    await ticket(p).focus();
    await p.keyboard.press(d === 'save' ? 'ArrowRight' : 'ArrowLeft');
  } else {
    await swipe(p, d === 'save' ? 'right' : 'left');
  }
  await idle(p);
  const shown = info.title || '作品名未登録';
  await expect(statusLine(p)).toHaveText(
    d === 'save' ? `『${shown}』をあとで観るに保存しました` : `『${shown}』をスキップしました`,
  );
  return info;
}

async function readStore<T>(p: Page, store: string, dbName = DEMO_DB): Promise<T[]> {
  return p.evaluate(
    ([name, storeName]) =>
      new Promise<T[]>((resolve, reject) => {
        const req = indexedDB.open(name);
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          const g = db.transaction(storeName, 'readonly').objectStore(storeName).getAll();
          g.onsuccess = () => {
            db.close();
            resolve(g.result as T[]);
          };
          g.onerror = () => {
            db.close();
            reject(g.error);
          };
        };
      }),
    [dbName, store] as const,
  );
}

async function readDecisions(p: Page): Promise<StoredDecision[]> {
  const rows = await readStore<StoredDecision>(p, 'decisions');
  return rows
    .map((d) => ({ key: d.key, status: d.status, updatedAt: new Date(d.updatedAt).toISOString() }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

async function openSettings(p: Page): Promise<Locator> {
  await settingsButton(p).click();
  const d = settingsDialog(p);
  await expect(d).toBeVisible();
  return d;
}

/** メニュー→「設定」（同じdialog内の独立画面。作品数と表示設定）。 */
async function openPrefs(p: Page): Promise<Locator> {
  const d = await openSettings(p);
  await d.getByRole('button', { name: '設定', exact: true }).click();
  await expect(d.getByRole('heading', { name: '設定', exact: true })).toBeFocused();
  return d;
}

/** メニュー→「データ管理」（同じdialog内の独立画面）。 */
async function openDataManagement(p: Page): Promise<Locator> {
  const d = await openSettings(p);
  await d.getByRole('button', { name: 'データ管理', exact: true }).click();
  await expect(d.getByRole('heading', { name: 'データ管理' })).toBeFocused();
  return d;
}

async function setFilter(p: Page, label: string): Promise<void> {
  await filterRadio(p, label).check();
  await idle(p);
  await expect(filterRadio(p, label)).toBeChecked();
}

/** 横はみ出しがないことを実測する。 */
/** 初回案内の終了（.first-hintが消える＝実カードの変形も解除）とフォント読み込みを待つ。変形中の矩形を寸法判定に使わない。 */
async function settleFirstHint(p: Page): Promise<void> {
  await expect(p.locator('.first-hint')).toHaveCount(0, { timeout: 15_000 });
  await p.evaluate(() => document.fonts.ready);
  await nextFrames(p);
}

async function expectNoHorizontalOverflow(p: Page, where: string): Promise<void> {
  const m = await p.evaluate(() => ({
    doc: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
    client: document.documentElement.clientWidth,
  }));
  expect(m.doc, `${where}: documentのscrollWidth`).toBeLessThanOrEqual(m.client);
  expect(m.body, `${where}: bodyのscrollWidth`).toBeLessThanOrEqual(m.client);
}

/**
 * 本文の要素を画面に入れたとき、下部の操作帯（dock）に覆われず、その位置で要素自身がヒットすること。
 * 中央へスクロールしても覆われる場合は失敗（操作帯が本文の操作を遮る）。
 */
async function expectNotCoveredByDock(target: Locator, where: string): Promise<void> {
  await target.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  const r = await target.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const dockEl = document.querySelector('.dock');
    const dockTop = dockEl ? dockEl.getBoundingClientRect().top : window.innerHeight;
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + Math.min(rect.height / 2, 12);
    const hit = document.elementFromPoint(cx, cy);
    return {
      top: rect.top,
      bottom: rect.bottom,
      dockTop,
      hitSelf: hit !== null && (hit === el || el.contains(hit)),
      hitInDock: hit !== null && dockEl !== null && dockEl.contains(hit),
    };
  });
  expect(r.hitInDock, `${where}: 操作帯に覆われている`).toBe(false);
  expect(r.hitSelf, `${where}: 要素自身に触れられない`).toBe(true);
  expect(r.top, `${where}: 操作帯より下にある`).toBeLessThan(r.dockTop);
}

// ================================================================ 判断・棚

test.describe('架空デモ: 判断と棚', () => {
  test('100回の左右判断（ボタン/キー/pointerスワイプ）にUndo・フィルター・棚を挟み、reload後も保持して全判断済みまで進む', async ({
    page,
    net,
  }, testInfo) => {
    // 判断ごとに送り出し（約350ms）を待つため余裕を持たせる。
    test.setTimeout(420_000);
    await openApp(page);
    await expect(page.getByText('開発用・架空データ')).toBeVisible();
    const initialLocal = net.local.length;

    const first = await discoverCounts(page);
    const loadedTotal = first.total;
    // 架空デモは件数を固定値にしない。読み込んだ一覧の件数で、未判断なら残り＝総数。
    expect(loadedTotal).toBeGreaterThan(0);
    expect(first.remaining).toBe(loadedTotal);
    expect(first.scope, '絞り込みなしでは条件の行を出さない').toBeNull();
    // 探すTOPには件数を出さない（ジャンル行の右も空けない）。
    await expect(page.locator('section.discover')).not.toContainText(/計[\d,]+作品|残り[\d,]+件/);
    await expect(page.locator('section.discover .discover-count')).toHaveCount(0);
    const expectCounts = async (saved: number, skipped: number, filter: string): Promise<void> => {
      const c = await discoverCounts(page);
      expect(c.total, '今回の一覧の総数は判断・戻る・絞り込みで変わらない').toBe(loadedTotal);
      expect(c.remainingAll, '未判断（全種類）＝総数−判断済み').toBe(loadedTotal - saved - skipped);
      if (filter === 'すべて') expect(c.remaining, '残り＝総数−判断済み').toBe(loadedTotal - saved - skipped);
      else {
        expect(c.scope).toBe(filter);
        expect(c.remaining).toBeLessThanOrEqual(loadedTotal - saved - skipped);
        if ((await ticket(page).count()) > 0) expect(c.remaining, '表示中の1枚を含む').toBeGreaterThan(0);
        else expect(c.remaining).toBe(0);
      }
    };

    let saved = 0;
    let skipped = 0;
    const tally = { button: 0, key: 0, swipe: 0, undo: 0, shelfVisits: 0 };
    let filter: 'すべて' | '映画' | 'アニメ' = 'すべて';

    for (let i = 0; i < 100; i++) {
      // 途中でフィルターを切り替える（取消は解除される）。
      if (i === 20 || i === 36 || i === 44) {
        const next = i === 20 ? '映画' : i === 36 ? 'アニメ' : 'すべて';
        const changed = next !== filter;
        filter = next;
        await setFilter(page, filter);
        if (changed) await expect(backButton(page)).toBeDisabled();
        await expect(undoButton(page)).toHaveCount(0);
        await expectCounts(saved, skipped, filter);
      }
      // 絞り込み中に候補が尽きた場合は「すべてを見る」で戻す（順列は端末ごとに異なる）。
      if (filter !== 'すべて' && (await ticket(page).count()) === 0) {
        await expect(page.getByRole('heading', { name: `「${filter}」の候補は見終わりました` })).toBeVisible();
        await page.getByRole('button', { name: 'すべてを見る' }).click();
        await idle(page);
        filter = 'すべて';
      }
      // 途中で棚を開き、件数・種類を確認して探すへ戻る（同じカードが続く）。
      if (i === 30 || i === 75) {
        const before = await currentCard(page);
        await shelfTab(page).click();
        await expect(page.getByRole('heading', { level: 2, name: 'あとで観る' })).toBeFocused();
        await expect(page.locator('section.shelf .lead')).toContainText(`${saved}作品`);
        if (filter === 'すべて') {
          await expect(shelfItems(page)).toHaveCount(saved);
        } else {
          for (const meta of await shelfItems(page).locator('.shelf-meta').allInnerTexts()) expect(meta).toMatch(/^映画/);
        }
        await discoverTab(page).click();
        await idle(page);
        expect((await currentCard(page)).title).toBe(before.title);
        tally.shelfVisits++;
      }

      const way: Way = i % 5 === 3 ? 'swipe' : i % 5 === 1 ? 'key' : 'button';
      const d: Decision = i % 3 === 0 ? 'save' : 'skip';
      const info = await decide(page, d, way);
      if (filter === '映画') expect(info.meta).toMatch(/^映画/);
      if (filter === 'アニメ') expect(info.meta).toMatch(/^(映画|シリーズ)・アニメ/);
      tally[way]++;
      if (d === 'save') saved++;
      else skipped++;
      await expect(savedCount(page)).toHaveText(String(saved));
      // 件数はメニュー→設定で確かめる（毎回開くと長くなるため間引く。Undoの前後は必ず確かめる）。
      if (i % 10 === 0 || i === 12 || i === 57 || i === 88) await expectCounts(saved, skipped, filter);

      // 途中でUndo: 記録が戻り、同じカードが再表示される。
      if (i === 12 || i === 57 || i === 88) {
        await expect(backButton(page)).toBeEnabled();
        await clickBack(page);
        await idle(page);
        await expect(statusLine(page)).toHaveText('前の作品に戻りました');
        // 1つだけ戻す：続けて押せない。
        await expect(backButton(page)).toBeDisabled();
        if (d === 'save') saved--;
        else skipped--;
        tally.undo++;
        await expect(savedCount(page)).toHaveText(String(saved));
        expect((await currentCard(page)).title).toBe(info.title);
        await expect(ticket(page)).toBeFocused();
        await expectCounts(saved, skipped, filter);
      }
    }
    expect(tally.swipe).toBeGreaterThanOrEqual(15);
    expect(tally.key).toBeGreaterThanOrEqual(15);

    const total = saved + skipped;
    const dialog = await openDataManagement(page);
    await expect(dialog.getByText(/^現在の記録:/)).toHaveText(
      `現在の記録: あとで観る ${saved}件・スキップ ${skipped}件（合計 ${total} / 20,000件）`,
    );
    await dialog.getByRole('button', { name: '閉じる' }).click();
    await expect(dialog).toHaveCount(0);

    const stored = await readDecisions(page);
    expect(stored.filter((x) => x.status === 'saved')).toHaveLength(saved);
    expect(stored.filter((x) => x.status === 'skipped')).toHaveLength(skipped);

    // reload後も保存されている。
    await page.reload();
    await openApp(page);
    await expect(savedCount(page)).toHaveText(String(saved));
    expect(await readDecisions(page)).toEqual(stored);

    // 残りを判断すると、既判断を再表示せずにちょうど全判断済みになる。
    const remaining = 120 - total;
    let lastTitle = '';
    for (let i = 0; i < remaining; i++) {
      if (i === remaining - 1) lastTitle = (await currentCard(page)).title;
      await decide(page, i % 2 === 0 ? 'skip' : 'save', 'key');
    }
    await expect(page.getByRole('heading', { name: '今回の候補は見終わりました' })).toBeVisible();
    await expect(skipButton(page)).toHaveCount(0);
    await expect(saveButton(page)).toHaveCount(0);
    expect(await readDecisions(page)).toHaveLength(120);
    // カードが無くても最後の判断は「戻る」で取り消せ、最後の作品が戻る。
    await expect(backButton(page)).toBeEnabled();
    await clickBack(page);
    await idle(page);
    await expect(statusLine(page)).toHaveText('前の作品に戻りました');
    expect((await currentCard(page)).title).toBe(lastTitle);
    await expect(backButton(page)).toBeDisabled();
    expect(await readDecisions(page)).toHaveLength(119);
    await decide(page, 'skip', 'key');
    expect(await readDecisions(page)).toHaveLength(120);

    await testInfo.attach('decisions.json', {
      contentType: 'application/json',
      body: JSON.stringify({ performedFirstPhase: 100, ...tally, saved, skipped, remaining, initialLocalRequests: initialLocal }, null, 1),
    });
  });

  test('空棚・movie/tvの区別・日本アニメ映画の二重フィルター', async ({ page }) => {
    test.setTimeout(180_000);
    await openApp(page);

    // 空棚
    await shelfTab(page).click();
    await expect(page.getByText('気になる1本を、ここに。')).toBeVisible();
    await expect(page.locator('section.shelf .lead')).toContainText('0作品');
    await page.getByRole('button', { name: '作品を探す' }).click();
    await idle(page);

    // 日本アニメの映画/シリーズを1件ずつ保存（その他はスキップ）。
    const picked: Record<'animeMovie' | 'animeSeries' | 'movie' | 'series', CardInfo | null> = {
      animeMovie: null,
      animeSeries: null,
      movie: null,
      series: null,
    };
    const pick = async (label: string, want: (c: CardInfo) => keyof typeof picked | null): Promise<void> => {
      await setFilter(page, label);
      for (let n = 0; n < 60; n++) {
        const c = await currentCard(page);
        const slot = want(c);
        if (slot && picked[slot] === null && c.title !== '') {
          picked[slot] = await decide(page, 'save');
        } else {
          await decide(page, 'skip');
        }
        if ((label === 'アニメ' && picked.animeMovie && picked.animeSeries) || (label === '映画' && picked.movie) || (label === 'ドラマ' && picked.series)) break;
      }
    };
    await pick('アニメ', (c) => (c.meta.startsWith('映画・アニメ') ? 'animeMovie' : c.meta.startsWith('シリーズ・アニメ') ? 'animeSeries' : null));
    await pick('映画', (c) => (/^映画(?!・アニメ)/.test(c.meta) ? 'movie' : null));
    // ドラマはドラマ該当（ジャンルにドラマ・非アニメ）のシリーズだけ。
    await pick('ドラマ', (c) => (/^ドラマ(?!・アニメ)/.test(c.meta) ? 'series' : null));
    for (const [k, v] of Object.entries(picked)) expect(v, `${k}を見つけられない`).not.toBeNull();
    const t = (c: CardInfo | null): string => (c ? c.title : '');

    // 探すの絞り込みでも映画/ドラマは区別される
    await setFilter(page, '映画');
    if ((await ticket(page).count()) > 0) expect((await currentCard(page)).meta).toMatch(/^映画/);
    await setFilter(page, 'ドラマ');
    if ((await ticket(page).count()) > 0) expect((await currentCard(page)).meta).toMatch(/^ドラマ(?!・アニメ)/);

    await shelfTab(page).click();
    await setFilter(page, 'すべて');
    await expect(shelfItems(page)).toHaveCount(4);

    const titlesIn = async (): Promise<string[]> => shelfItems(page).locator('.shelf-title').allInnerTexts();
    await setFilter(page, '映画');
    expect((await titlesIn()).sort()).toEqual([t(picked.animeMovie), t(picked.movie)].sort());
    await setFilter(page, 'ドラマ');
    expect(await titlesIn()).toEqual([t(picked.series)]);
    await expect(page.locator('section.shelf .lead')).toContainText('表示中 1作品');
    await setFilter(page, 'アニメ');
    expect((await titlesIn()).sort()).toEqual([t(picked.animeMovie), t(picked.animeSeries)].sort());
    await expect(shelfItems(page).filter({ hasText: t(picked.animeMovie) }).locator('.shelf-meta')).toHaveText('映画・アニメ');
    await expect(page.locator('section.shelf .lead')).toContainText('4作品');
    await expect(page.locator('section.shelf .lead')).toContainText('表示中 2作品');
  });

  test('ヘッダーのアトミル（クリック/Enter）で探すTOPへ: 種類すべて・ジャンル解除・先頭。記録は保持', async ({ page }) => {
    await openApp(page);
    await decide(page, 'save');
    await decide(page, 'skip');
    const before = await readDecisions(page);
    const logo = page.getByRole('banner').getByRole('button', { name: 'アトミル', exact: true });
    await expect(page.getByRole('banner').getByRole('heading', { level: 1 })).toHaveAccessibleName(/^アトミル\s*｜映画・ドラマ・アニメを画像で探す$/);

    // 棚・種類=映画 → クリックで探すTOP（すべて）。
    await shelfTab(page).click();
    await setFilter(page, '映画');
    await logo.click();
    await idle(page);
    await expect(page.locator('section.discover')).toBeVisible();
    await expect(filterRadio(page, 'すべて')).toBeChecked();
    expect(await page.evaluate(() => window.scrollY)).toBe(0);

    // 探す・種類=アニメ・ジャンル選択・下へスクロール → Enterで解除して先頭へ。
    await setFilter(page, 'アニメ');
    const select = page.locator('.genre-select');
    const genre = await select.locator('option').nth(1).getAttribute('value');
    if (genre) {
      await select.selectOption(genre);
      await idle(page);
      await expect(page.locator('.genre-field.chosen')).toHaveCount(1);
    }
    await page.evaluate(() => window.scrollTo(0, 400));
    await logo.focus();
    await page.keyboard.press('Enter');
    await idle(page);
    await expect(filterRadio(page, 'すべて')).toBeChecked();
    await expect(page.locator('.genre-field.chosen')).toHaveCount(0);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    expect(await readDecisions(page)).toEqual(before);
  });

  test('棚から外す→Undo、詳細のEscape/フォーカス復帰', async ({ page }) => {
    await openApp(page);
    let first: CardInfo | null = null;
    for (let n = 0; n < 20 && first === null; n++) {
      const c = await currentCard(page);
      if (c.title !== '' && c.title.length < 60) first = await decide(page, 'save');
      else await decide(page, 'skip');
    }
    if (!first) throw new Error('短い作品名のカードが見つからない');
    await decide(page, 'save');

    await shelfTab(page).click();
    await expect(shelfItems(page)).toHaveCount(2);
    const item = shelfItems(page).locator('.shelf-item').filter({ hasText: first.title });
    await item.click();
    await expect(page.getByRole('heading', { level: 2, name: first.title })).toBeFocused();
    await expect(page.getByText('架空デモ作品のため外部リンクはありません')).toBeVisible();

    // Escapeで棚へ戻り、開いた作品へフォーカスが戻る。
    await page.keyboard.press('Escape');
    await expect(page.getByRole('heading', { level: 2, name: 'あとで観る' })).toBeVisible();
    await expect(item).toBeFocused();

    // 詳細: 記録更新日・ポスター上の×は無く、下部の「あとで観るから消す」通常ボタンだけ。
    await item.click();
    await expect(page.getByText(/記録更新日/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: /棚/ })).toHaveCount(0);
    await expect(page.locator('section.detail .poster-remove')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^あとで観るから外す: / })).toHaveCount(0);
    const detailRemove = page.getByRole('button', { name: 'あとで観るから消す', exact: true });
    await expect(detailRemove).toHaveCount(1);

    // キャンセル（消さない / Escape）では消えず、詳細のまま「あとで観るから消す」へfocusが戻る。
    await detailRemove.click();
    let confirm = page.getByRole('dialog', { name: first.title });
    await expect(confirm).toContainText('あとで観るから消しますか？');
    await expect(confirm.getByRole('button', { name: '消さない' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(confirm).toHaveCount(0);
    await expect(page.getByRole('heading', { level: 2, name: first.title })).toBeVisible();
    await expect(detailRemove).toBeFocused();
    await detailRemove.click();
    await confirm.getByRole('button', { name: '消さない' }).click();
    await expect(confirm).toHaveCount(0);
    await expect(detailRemove).toBeFocused();
    expect((await readDecisions(page)).filter((d) => d.status === 'saved')).toHaveLength(2);

    // 消す: 1回だけ外れ、一覧へ戻る。取り消しは無く、残った作品（firstは一覧の末尾なので前の作品）へfocus。
    await detailRemove.click();
    confirm = page.getByRole('dialog', { name: first.title });
    await confirm.getByRole('button', { name: '消す', exact: true }).click();
    await idle(page);
    await expect(statusLine(page)).toHaveText(`『${first.title}』をあとで観るから外しました`);
    await expect(shelfItems(page)).toHaveCount(1);
    await expect(savedCount(page)).toHaveText('1');
    await expect(undoButton(page)).toHaveCount(0);
    await expect(page.getByRole('button', { name: /取り消/ })).toHaveCount(0);
    await expect(shelfItems(page).first().locator('.shelf-item')).toBeFocused();
    expect((await readDecisions(page)).filter((d) => d.status === 'saved')).toHaveLength(1);
  });

  test('ランダムで選ぶ（絞り込み内・判断不変・フォーカス復帰）と棚の一覧から外す（取り消し無し・最後の1件も）', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await openApp(page);
    const randomButton = page.getByRole('button', { name: /^ランダムで選ぶ/ });
    const saved: CardInfo[] = [];
    for (let n = 0; n < 20 && saved.length < 3; n++) {
      const c = await currentCard(page);
      if (c.title !== '' && c.title.length < 60) saved.push(await decide(page, 'save'));
      else await decide(page, 'skip');
    }
    expect(saved.length).toBe(3);
    await shelfTab(page).click();
    await expect(shelfItems(page)).toHaveCount(3);
    await expect(randomButton).toBeVisible();
    await expectNoHorizontalOverflow(page, '360px棚');

    // ランダム: 全画面のカードくじ。裏面に作品名は出ず、左右に循環、上スワイプでめくって止まり、表を押して詳細へ。
    const before = await readDecisions(page);
    const draw = page.locator('dialog.draw');
    const counter = draw.locator('.draw-count');
    const flipButton = draw.getByRole('button', { name: 'このカードをめくる' });
    await randomButton.click();
    await expect(draw).toBeVisible();
    await expect(counter).toHaveText('1枚目 / 3枚');
    await expect(flipButton).toBeFocused();
    await expect(draw.locator('.draw-card')).toHaveCount(5);
    await expect(draw.locator('.draw-front')).toHaveCount(0);
    for (const s of saved) await expect(draw).not.toContainText(s.title);
    await expect(draw.locator('.draw-hint')).not.toHaveText('');
    // 全画面・中央カードは画面内、両脇のカードも少し見える。
    const vp = page.viewportSize()!;
    const dialogBox = (await draw.boundingBox())!;
    expect(Math.round(dialogBox.width)).toBe(vp.width);
    expect(Math.round(dialogBox.height)).toBe(vp.height);
    const centerCard = draw.locator('.draw-card[data-slot="0"]');
    const cardBox = (await centerCard.boundingBox())!;
    expect(cardBox.x).toBeGreaterThanOrEqual(0);
    expect(cardBox.x + cardBox.width).toBeLessThanOrEqual(vp.width);
    const sideBox = (await draw.locator('.draw-card[data-slot="1"]').boundingBox())!;
    expect(sideBox.x).toBeLessThan(vp.width);

    // 矢印キーとボタンで左右に循環（先頭の前は末尾、末尾の次は先頭）。
    await page.keyboard.press('ArrowLeft');
    await expect(counter).toHaveText('3枚目 / 3枚');
    for (const n of [1, 2, 3, 1]) {
      await page.keyboard.press('ArrowRight');
      await expect(counter).toHaveText(`${n}枚目 / 3枚`);
    }
    await draw.getByRole('button', { name: '前のカード' }).click();
    await expect(counter).toHaveText('3枚目 / 3枚');
    await draw.getByRole('button', { name: '次のカード' }).click();
    await expect(counter).toHaveText('1枚目 / 3枚');
    // ドラッグ（左へ）で次、右へで前。少しだけ動かして離すと戻る。
    const c = await centerCard.boundingBox().then((b) => ({ x: b!.x + b!.width / 2, y: b!.y + b!.height / 2 }));
    await dragAt(page, c.x, c.y, -cardBox.width * 0.5);
    await expect(counter).toHaveText('2枚目 / 3枚');
    await dragAt(page, c.x, c.y, cardBox.width * 0.5);
    await expect(counter).toHaveText('1枚目 / 3枚');
    await dragAt(page, c.x, c.y, -10);
    await page.waitForTimeout(400);
    await expect(counter).toHaveText('1枚目 / 3枚');
    await expect(draw.locator('.draw-front')).toHaveCount(0);

    // 上スワイプでめくる。離した直後のclickでは詳細へ進まず、表を表示したまま止まる。
    await dragAt(page, c.x, c.y, 0, -cardBox.height * 0.4);
    const front = draw.locator('.draw-front');
    await expect(front).toHaveCount(1);
    await page.waitForTimeout(900);
    await expect(draw).toBeVisible();
    await expect(page.locator('section.detail')).toHaveCount(0);
    await expect(counter).toHaveText('1枚目 / 3枚');
    const picked = (await front.locator('.draw-front-title').innerText()).trim();
    expect(saved.map((s) => s.title)).toContain(picked);
    await expect(front).toHaveAccessibleName(`『${picked}』の詳細を開く`);
    // 表を押すと既存の詳細へ。戻るとランダムで選ぶへフォーカス。
    await front.click();
    await expect(draw).toHaveCount(0);
    const heading = page.getByRole('heading', { level: 2 }).first();
    await expect(heading).toBeFocused();
    expect((await heading.innerText()).trim()).toBe(picked);
    await page.getByRole('button', { name: '← あとで観るに戻る' }).click();
    await expect(randomButton).toBeFocused();

    // 上キー/ボタンでもめくれる。閉じる・Escape・端末の戻るで閉じ、フォーカス復帰。判断は不変。
    await randomButton.click();
    await page.keyboard.press('ArrowUp');
    await expect(front).toHaveCount(1);
    await draw.getByRole('button', { name: '閉じる' }).click();
    await expect(draw).toHaveCount(0);
    await expect(randomButton).toBeFocused();
    await expect(page.locator('section.detail')).toHaveCount(0);
    await randomButton.click();
    await page.keyboard.press('Escape');
    await expect(draw).toHaveCount(0);
    await expect(randomButton).toBeFocused();
    await randomButton.click();
    await expect(draw).toBeVisible();
    await page.goBack();
    await expect(draw).toHaveCount(0);
    await expect(randomButton).toBeFocused();
    await expect(page.locator('section.shelf')).toBeVisible();
    expect(await readDecisions(page)).toEqual(before);

    // 絞り込み: 表示中の作品だけから選ぶ。0件ならボタンなし。
    const metas = await shelfItems(page).locator('.shelf-meta').allInnerTexts();
    const label = metas.some((m) => /^映画/.test(m)) ? '映画' : metas.some((m) => /^ドラマ/.test(m)) ? 'ドラマ' : 'すべて';
    await setFilter(page, label);
    const visible = await shelfItems(page).locator('.shelf-title').allInnerTexts();
    expect(visible.length).toBeGreaterThan(0);
    await randomButton.click();
    await expect(counter).toHaveText(`1枚目 / ${visible.length}枚`);
    if (visible.length === 1) await expect(draw.getByRole('button', { name: '次のカード' })).toBeHidden();
    await flipButton.click();
    await draw.getByRole('button', { name: 'この作品の詳細へ' }).click();
    expect(visible).toContain((await page.getByRole('heading', { level: 2 }).first().innerText()).trim());
    await page.keyboard.press('Escape');
    await expect(randomButton).toBeFocused();
    await setFilter(page, 'すべて');

    // 412×915でも全画面に収まる。
    await page.setViewportSize({ width: 412, height: 915 });
    await randomButton.click();
    const big = (await centerCard.boundingBox())!;
    expect(big.x).toBeGreaterThanOrEqual(0);
    expect(big.x + big.width).toBeLessThanOrEqual(412);
    expect(big.y + big.height).toBeLessThanOrEqual(915);
    await page.keyboard.press('Escape');
    await expect(randomButton).toBeFocused();
    await page.setViewportSize({ width: 360, height: 740 });

    // 一覧: カード下のNetflix/外す行は無く、各ポスター右上に作品名つき44px以上の×。
    await expect(page.locator('section.shelf .netflix-link')).toHaveCount(0);
    await expect(page.locator('section.shelf').getByRole('button', { name: /棚/ })).toHaveCount(0);
    const target = saved[1]!;
    const remove = page.getByRole('button', { name: `あとで観るから外す: ${target.title}` });
    await remove.scrollIntoViewIfNeeded();
    const box = await remove.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
    const posterBox = await shelfItems(page).filter({ has: remove }).locator('.shelf-poster').boundingBox();
    expect(posterBox).not.toBeNull();
    expect(Math.abs(box!.x + box!.width - (posterBox!.x + posterBox!.width))).toBeLessThanOrEqual(2);
    expect(Math.abs(box!.y - posterBox!.y)).toBeLessThanOrEqual(2);
    const y = await page.evaluate(() => window.scrollY);

    // ×は親の作品ボタンと別要素で、押しても詳細は開かない。キャンセルで判断・focus・スクロール不変。
    await remove.click();
    const confirm = page.getByRole('dialog', { name: target.title });
    await expect(confirm).toContainText('あとで観るから消しますか？');
    await expect(confirm.getByRole('button', { name: '消さない' })).toBeFocused();
    await expect(page.locator('section.detail')).toHaveCount(0);
    await confirm.getByRole('button', { name: '消さない' }).click();
    await expect(confirm).toHaveCount(0);
    await expect(remove).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(y);
    await remove.click();
    await page.keyboard.press('Escape');
    await expect(confirm).toHaveCount(0);
    await expect(remove).toBeFocused();
    await expect(page.locator('section.detail')).toHaveCount(0);
    expect(await readDecisions(page)).toEqual(before);

    // 消す: 1回だけ外れ、スクロール位置を保つ。取り消しは無く、次の作品（一覧で直後）へfocus。
    const order = await shelfItems(page).locator('.shelf-title').allInnerTexts();
    const nextTitle = order[order.indexOf(target.title) + 1] ?? order[order.indexOf(target.title) - 1]!;
    await remove.click();
    await confirm.getByRole('button', { name: '消す', exact: true }).click();
    await idle(page);
    await expect(statusLine(page)).toHaveText(`『${target.title}』をあとで観るから外しました`);
    await expect(shelfItems(page)).toHaveCount(2);
    expect(Math.abs((await page.evaluate(() => window.scrollY)) - y)).toBeLessThanOrEqual(Math.max(y, 1));
    await expect(undoButton(page)).toHaveCount(0);
    await expect(page.getByRole('button', { name: /取り消/ })).toHaveCount(0);
    await expect(shelfItems(page).locator('.shelf-item').filter({ hasText: nextTitle })).toBeFocused();
    expect((await readDecisions(page)).filter((d) => d.status === 'saved')).toHaveLength(2);

    // 最後の1件まで外す（末尾を外すと前の作品へfocus）。空棚ではランダムが消え、「作品を探す」へfocus。取り消しは無い。
    for (let left = 2; left > 0; left--) {
      await shelfItems(page).last().getByRole('button', { name: /^あとで観るから外す: / }).click();
      await page.getByRole('dialog').getByRole('button', { name: '消す', exact: true }).click();
      await idle(page);
      await expect(shelfItems(page)).toHaveCount(left - 1);
      if (left > 1) await expect(shelfItems(page).last().locator('.shelf-item')).toBeFocused();
    }
    await expect(randomButton).toHaveCount(0);
    await expect(page.getByText('気になる1本を、ここに。')).toBeVisible();
    await expect(page.getByRole('button', { name: '作品を探す' })).toBeFocused();
    await expect(undoButton(page)).toHaveCount(0);
    await expect(savedCount(page)).toHaveText('0');
  });
});

// ================================================================ バックアップ

test.describe('架空デモ: 固定書体', () => {
  test('書体の選択UIは無く、過去の保存も無視。探すカードの作品名だけNoto Serif JP 700、他はNoto Sans JP 500', async ({ page }) => {
    // 旧仕様で保存された書体の選択があっても適用しない。
    await page.addInitScript(() => {
      try {
        localStorage.setItem('atomiru.font', 'kaisei-decol');
      } catch {
        // 使えない環境では何もしない
      }
    });
    await openApp(page);
    expect(await page.evaluate(() => document.documentElement.hasAttribute('data-font'))).toBe(false);
    await expect(page.locator('header').getByRole('button', { name: '書体を試す' })).toHaveCount(0);
    await expect(page.locator('header').getByText('Aa', { exact: true })).toHaveCount(0);
    await expect(page.locator('.logo img[src="/brand/atomiru.svg"]')).toHaveCount(1);

    const fontOf = (sel: string): Promise<{ family: string; weight: string }> =>
      page.locator(sel).first().evaluate((el) => {
        const s = getComputedStyle(el);
        return { family: s.fontFamily, weight: s.fontWeight };
      });
    const title = await fontOf('.ticket .card-title');
    expect(title.family.startsWith('"Noto Serif JP"')).toBe(true);
    expect(title.weight).toBe('700');
    for (const sel of ['body', '.ticket .tags', '.actions .act.save', '.tabs .tab']) {
      const f = await fontOf(sel);
      expect(f.family.startsWith('"Noto Sans JP"'), sel).toBe(true);
      expect(f.weight, sel).toBe('500');
    }
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(() => document.fonts.check('700 16px "Noto Serif JP"'))).toBe(true);

    const d = await openSettings(page);
    await expect(d.getByRole('combobox')).toHaveCount(0);
    await expect(d).not.toContainText('書体');
    await expect(d.getByRole('button', { name: '標準に戻す' })).toHaveCount(0);
  });
});

test.describe('架空デモ: バックアップ', () => {
  test('export→全消去→restore(merge)で往復、同じファイルの再選択、replace、破損/未知versionは変更0', async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    await openApp(page);
    for (const d of ['save', 'skip', 'save', 'skip', 'save', 'skip'] as const) await decide(page, d);
    const original = await readDecisions(page);
    expect(original).toHaveLength(6);

    // 書き出し（ファイルはtest-results配下の一時領域だけ。Git追跡外）
    let dialog = await openDataManagement(page);
    const status = dialog.getByRole('status');
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      dialog.getByRole('button', { name: 'JSONに書き出す' }).click(),
    ]);
    const backupPath = testInfo.outputPath('backup.json');
    await download.saveAs(backupPath);
    await expect(status).toContainText('バックアップファイルを書き出しました');
    const backup = JSON.parse(await readFile(backupPath, 'utf8')) as { format: string; schemaVersion: number; decisions: StoredDecision[] };
    expect(backup.format).toBe('miru-swipe-backup');
    expect(backup.decisions).toHaveLength(6);

    // 全消去
    await dialog.getByRole('button', { name: 'すべての記録を消去…' }).click();
    await expect(dialog.getByRole('button', { name: 'キャンセル' })).toBeFocused();
    await dialog.getByRole('button', { name: '消去する' }).click();
    await expect(status).toHaveText('すべての記録を消去しました');
    expect(await readDecisions(page)).toEqual([]);

    // 復元（マージ）
    const fileInput = dialog.getByLabel('バックアップから復元（JSON・5MBまで）');
    await fileInput.setInputFiles(backupPath);
    await expect(dialog.getByRole('heading', { name: '復元の確認' })).toBeFocused();
    await expect(dialog.getByText('端末に追加される記録: 6件')).toBeVisible();
    await dialog.getByRole('button', { name: 'マージする（端末側を優先）' }).click();
    await expect(status).toHaveText('マージしました: 6件を追加（合計 6件）');
    expect(await readDecisions(page)).toEqual(original);
    await expect(savedCount(page)).toHaveText('3');
    // 成功後はファイル選択が空に戻っている（ネイティブで同じファイルを再選択してもchangeが起きるように）。
    await expect(fileInput, '復元成功後のinput[type=file].value').toHaveValue('');

    // 同じバックアップを再選択 → 再び確認が出る（全件「同じ記録」）。
    await fileInput.setInputFiles(backupPath);
    await expect(dialog.getByRole('heading', { name: '復元の確認' })).toBeVisible();
    await expect(dialog.getByText('端末に追加される記録: 0件')).toBeVisible();
    await expect(dialog.getByText('同じ記録: 6件')).toBeVisible();
    await dialog.getByRole('button', { name: 'やめる' }).click();
    await expect(fileInput).toHaveValue('');
    await dialog.getByRole('button', { name: '閉じる' }).click();

    // 2件追加してから全置換 → 元の6件に戻る。
    await decide(page, 'save');
    await decide(page, 'skip');
    expect(await readDecisions(page)).toHaveLength(8);
    dialog = await openDataManagement(page);
    await dialog.getByLabel('バックアップから復元（JSON・5MBまで）').setInputFiles(backupPath);
    await dialog.getByRole('button', { name: '全置換…' }).click();
    await dialog.getByRole('button', { name: '置き換える' }).click();
    await expect(dialog.getByRole('status')).toHaveText('置き換えました（合計 6件）');
    expect(await readDecisions(page)).toEqual(original);

    // 破損JSON・未知version → 復元しない（変更0）。
    const brokenPath = testInfo.outputPath('broken.json');
    await writeFile(brokenPath, '{"format":"miru-swipe-backup","schemaVersion":1,"decisions":[', 'utf8');
    const futurePath = testInfo.outputPath('future-version.json');
    await writeFile(futurePath, JSON.stringify({ ...backup, schemaVersion: 99, decisions: [] }), 'utf8');
    const input = dialog.getByLabel('バックアップから復元（JSON・5MBまで）');
    for (const [path, reason] of [
      [brokenPath, 'JSONとして読めないファイルです'],
      [futurePath, '対応していない版のバックアップです'],
    ] as const) {
      await input.setInputFiles(path);
      await expect(dialog.getByRole('status')).toHaveText(`復元できません: ${reason}。記録は変更されていません`);
      await expect(dialog.getByRole('heading', { name: '復元の確認' })).toHaveCount(0);
      await expect(input).toHaveValue('');
      expect(await readDecisions(page)).toEqual(original);
    }
  });
});

// ================================================================ キー・dialog・reduced motion

test.describe('架空デモ: キー操作とアクセシビリティ', () => {
  test('←→は専用要素（カード）だけ。フォーム/続きを表示/ボタン/dialogでは判断0', async ({ page }) => {
    test.setTimeout(180_000);
    await openApp(page);
    const total = async (): Promise<number> => (await readDecisions(page)).length;

    // フィルターのラジオ上の矢印（ネイティブの選択移動）では判断しない。
    await filterRadio(page, 'すべて').focus();
    await page.keyboard.press('ArrowRight');
    await idle(page);
    await page.keyboard.press('ArrowLeft');
    await idle(page);
    expect(await total()).toBe(0);
    await setFilter(page, 'すべて');

    // 長いあらすじのカードまで進む（スキップはボタンで）。
    let n = 0;
    for (; n < 120; n++) {
      await nextFrames(page);
      if (await hasExpandButton(page)) break;
      await decide(page, 'skip');
    }
    await expect(expandButton(page)).toHaveCount(1);
    expect(await total()).toBe(n);

    // キーボード利用者向けの「続きを表示」: focus前は見えず、focus-visibleで表示される。
    // マウス操作の後に.focus()しても:focus-visibleにならない環境（Windows Chrome）があるため、
    // カードにfocusしてから実際のTabキーで「続きを表示」へ移動する。
    await expectVisuallyHidden(expandButton(page));
    await page.locator('article.ticket').focus();
    await page.keyboard.press('Tab');
    await expect(expandButton(page)).toBeFocused();
    await expectShownWithFocusRing(expandButton(page));
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowLeft');
    await idle(page);
    expect(await total()).toBe(n);
    await page.keyboard.press('Enter');
    const collapse = page.getByRole('button', { name: '閉じる' });
    await expect(collapse).toHaveAttribute('aria-expanded', 'true');
    await expect(collapse).toBeFocused();
    await expect(collapse).toBeVisible();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowLeft');
    await idle(page);
    expect(await total()).toBe(n);
    // 折りたたみ側でも押したボタンにfocusが残り（focus-visibleで見える）、再び展開できる。
    await page.keyboard.press('Enter');
    const reopen = expandButton(page);
    await expect(reopen).toHaveAttribute('aria-expanded', 'false');
    await expect(reopen).toBeFocused();
    await expectShownWithFocusRing(reopen);
    await page.keyboard.press('ArrowRight');
    await idle(page);
    expect(await total()).toBe(n);

    // 判断ボタン自体にfocusがあっても矢印では判断しない。
    await skipButton(page).focus();
    await page.keyboard.press('ArrowRight');
    await idle(page);
    expect(await total()).toBe(n);

    // dialog内の矢印は判断しない。Escapeで閉じ、メニューボタンへ戻る。
    const dialog = await openSettings(page);
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowLeft');
    expect(await total()).toBe(n);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(settingsButton(page)).toBeFocused();

    // 確認パネル表示中のEscapeは確認だけを閉じ、次のEscapeでデータ管理→メニュー、その次で閉じる。
    const d2 = await openDataManagement(page);
    await d2.getByRole('button', { name: 'すべての記録を消去…' }).click();
    await expect(d2.getByRole('button', { name: 'キャンセル' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(d2.getByRole('button', { name: '消去する' })).toHaveCount(0);
    await expect(d2).toBeVisible();
    await expect(d2.getByRole('heading', { name: 'データ管理' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(d2).toBeVisible();
    await expect(d2.getByRole('button', { name: 'JSONに書き出す' })).toBeHidden();
    await expect(d2.getByRole('button', { name: 'データ管理', exact: true })).toBeFocused();
    // 「← メニューに戻る」でも戻れる。
    await d2.getByRole('button', { name: 'データ管理', exact: true }).click();
    await d2.getByRole('button', { name: '← メニューに戻る' }).click();
    await expect(d2.getByRole('button', { name: 'データ管理', exact: true })).toBeFocused();
    // 設定画面も同じ独立画面: Escape・「← メニューに戻る」でメニューへ戻り、「設定」へfocus。矢印では判断しない。
    await d2.getByRole('button', { name: '設定', exact: true }).click();
    await expect(d2.getByRole('heading', { name: '設定', exact: true })).toBeFocused();
    await expect(d2.getByRole('button', { name: 'JSONに書き出す' })).toBeHidden();
    await expect(d2.getByRole('heading', { name: '作品数' })).toBeVisible();
    await page.keyboard.press('ArrowRight');
    expect(await total()).toBe(n);
    await page.keyboard.press('Escape');
    await expect(d2).toBeVisible();
    await expect(d2.getByRole('button', { name: '設定', exact: true })).toBeFocused();
    await expect(d2.getByRole('checkbox', { name: 'ポスターをゆっくり拡大する' })).toBeHidden();
    await d2.getByRole('button', { name: '設定', exact: true }).click();
    await d2.getByRole('button', { name: '← メニューに戻る' }).click();
    await expect(d2.getByRole('button', { name: '設定', exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(d2).toHaveCount(0);
    await expect(settingsButton(page)).toBeFocused();
    expect(await total()).toBe(n);

    // カード自体にfocusがあるときだけ→で判断する。
    await decide(page, 'save', 'key');
    expect(await total()).toBe(n + 1);
  });

  test('reduced motion: ドラッグ追従・入場アニメーションなし、通常時はあり。閾値未満は判断0', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openApp(page);
    const transform = (): Promise<string> => ticket(page).evaluate((el) => (el as HTMLElement).style.transform);

    const start = await swipe(page, 'right', 0.3, false);
    await expect(ticket(page)).toHaveAttribute('data-lean', 'save');
    expect(await transform()).toBe('');
    await page.mouse.move(start.x, start.y, { steps: 5 });
    await page.mouse.up();
    await idle(page);
    expect(await readDecisions(page)).toHaveLength(0);
    await decide(page, 'save');
    await expect(ticket(page)).not.toHaveClass(/\benter\b/);

    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const s2 = await swipe(page, 'left', 0.3, false);
    expect(await transform()).toMatch(/translateX\(-/);
    await page.mouse.move(s2.x, s2.y, { steps: 5 });
    await page.mouse.up();
    await idle(page);
    expect(await readDecisions(page)).toHaveLength(1);
    // 通常時は送り出し（.leaving）があり、次のカードは下敷きで見せるため入場アニメーションは重ねない。
    await skipButton(page).click();
    await expect(page.locator('.ticket.leaving')).toHaveCount(1);
    await idle(page);
    expect(await readDecisions(page)).toHaveLength(2);
    await expect(ticket(page)).not.toHaveClass(/\benter\b/);
  });
});

// ================================================================ チケット全体スワイプと色表示

/** 指定点からマウスで横(dx)・縦(dy)にドラッグする。releaseしない場合は現在位置を返す。 */
async function dragAt(p: Page, x: number, y: number, dx: number, dy = 0, release = true): Promise<void> {
  await p.mouse.move(x, y);
  await p.mouse.down();
  await p.mouse.move(x + dx, y + dy, { steps: 10 });
  if (release) await p.mouse.up();
}

async function centerOf(l: Locator): Promise<{ x: number; y: number }> {
  await l.scrollIntoViewIfNeeded();
  const b = await l.boundingBox();
  if (!b) throw new Error('not visible');
  return { x: b.x + b.width / 2, y: b.y + Math.min(b.height / 2, 12) };
}

const stage = (p: Page): Locator => p.locator('.swipe-stage');

/** レイアウト走査と同じく、ページ内Math.randomを固定してカタログ既定順にする（テスト専用）。 */
async function useFixedOrder(p: Page): Promise<void> {
  await p.addInitScript((value) => {
    Math.random = () => value;
  }, FIXED_RANDOM);
}

/**
 * 折りたたみの計測（requestAnimationFrame）を待ってから「続きを表示」の有無を見る。
 * スマホ縦向きなど操作ボタンが非表示の画面では way に 'key' を渡してキー操作で進める。
 */
async function skipToExpandable(p: Page, way: Way = 'button', max = LAYOUT_SCAN_MAX_CARDS): Promise<void> {
  const toggle = ticket(p).getByRole('button', { name: '続きを表示' });
  for (let n = 0; n < max; n++) {
    await idle(p);
    await nextFrames(p);
    if ((await toggle.count()) > 0) return;
    await decide(p, 'skip', way);
  }
  throw new Error(`固定順の先頭${max}枚に長いあらすじのカードが無い`);
}

/** 長いあらすじを画面中央へスクロールし（操作帯に隠れない）、その中心を返す。 */
async function centerOfLongRegion(p: Page): Promise<{ x: number; y: number }> {
  const ov = ticket(p).locator('#card-overview');
  await ov.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'nearest' }));
  await nextFrames(p);
  return centerOf(ov);
}
const strength = (p: Page): Promise<number> =>
  stage(p).evaluate((el) => Number((el as HTMLElement).style.getPropertyValue('--swipe-strength') || '0'));

test.describe('架空デモ: チケット全体スワイプと色表示', () => {
  test('題名・タグ・あらすじ（展開中も）・余白・ポスターのどこからでも横スワイプで判断', async ({ page }) => {
    await openApp(page);
    const card = ticket(page);
    // 架空デモでは現在カード・背面カードともTMDB作品詳細リンクを出さない。
    await expect(page.locator('.card-tmdb-link')).toHaveCount(0);
    const regions: Array<() => Promise<{ x: number; y: number }>> = [
      () => centerOf(card.locator('.card-title')),
      () => centerOf(card.locator('.tags')),
      async () => {
        const toggle = card.getByRole('button', { name: '続きを表示' });
        if ((await toggle.count()) > 0) {
          // 折りたたみ中のあらすじ本文をクリックして展開する。
          await centerOfLongRegion(page);
          await page.locator('#card-overview').click();
          await expect(page.locator('#card-overview')).not.toHaveClass(/clamp/);
        }
        return centerOf(ticket(page).locator('#card-overview'));
      },
      async () => {
        // ポスター横の余白（カード内・操作要素ではない場所）
        const pb = await ticket(page).locator('.card-poster').boundingBox();
        const cb = await ticket(page).boundingBox();
        if (!pb || !cb) throw new Error('not visible');
        return { x: (cb.x + pb.x) / 2 + 4, y: pb.y + pb.height / 2 };
      },
      () => centerOf(ticket(page).locator('.card-poster')),
    ];
    let n = 0;
    for (const [i, region] of regions.entries()) {
      await idle(page);
      const title = (await currentCard(page)).title || '作品名未登録';
      const cb = await ticket(page).boundingBox();
      if (!cb) throw new Error('card not visible');
      const pt = await region();
      const save = i % 2 === 0;
      await dragAt(page, pt.x, pt.y, (save ? 1 : -1) * cb.width * 0.4, 4);
      await idle(page);
      n += 1;
      await expect(statusLine(page)).toHaveText(save ? `『${title}』をあとで観るに保存しました` : `『${title}』をスキップしました`);
      expect(await readDecisions(page)).toHaveLength(n);
      await page.evaluate(() => window.scrollTo(0, 0));
    }
  });

  test('背景とカード上の色は閾値まで比例して濃くなり、閾値でarmed。反転・戻し・離すと消え判断0', async ({ page }) => {
    await openApp(page);
    const card = ticket(page);
    const cb = await card.boundingBox();
    if (!cb) throw new Error('card not visible');
    const pt = await centerOf(card.locator('.card-title'));
    const threshold = cb.width * 0.25;

    await dragAt(page, pt.x, pt.y, threshold * 0.4, 0, false);
    await expect(stage(page)).toHaveAttribute('data-lean', 'save');
    await expect(card).toHaveAttribute('data-lean', 'save');
    await expect(stage(page)).not.toHaveAttribute('data-armed', 'true');
    const weak = await strength(page);
    expect(weak).toBeGreaterThan(0.2);
    expect(weak).toBeLessThan(0.6);
    await expect(card.locator('.swipe-badge-save')).toBeVisible();
    await expect(card.locator('.swipe-badge-save')).toContainText('♥');
    await expect(card.locator('.swipe-badge-save')).toContainText('あとで観る');
    await expect(card.locator('.swipe-badge-skip')).toBeHidden();
    const weakOpacity = Number(await stage(page).locator('.swipe-bg').evaluate((el) => getComputedStyle(el).opacity));

    await page.mouse.move(pt.x + threshold * 0.8, pt.y, { steps: 4 });
    const mid = await strength(page);
    expect(mid).toBeGreaterThan(weak);
    const midOpacity = Number(await stage(page).locator('.swipe-bg').evaluate((el) => getComputedStyle(el).opacity));
    expect(midOpacity).toBeGreaterThan(weakOpacity);

    await page.mouse.move(pt.x + threshold * 1.3, pt.y, { steps: 4 });
    await expect(stage(page)).toHaveAttribute('data-armed', 'true');
    await expect(card).toHaveAttribute('data-armed', 'true');
    expect(await strength(page)).toBe(1);

    // 反転: スキップ側（コーラル・×）
    await page.mouse.move(pt.x - threshold * 0.5, pt.y, { steps: 8 });
    await expect(stage(page)).toHaveAttribute('data-lean', 'skip');
    await expect(stage(page)).not.toHaveAttribute('data-armed', 'true');
    await expect(card.locator('.swipe-badge-skip')).toBeVisible();
    await expect(card.locator('.swipe-badge-skip')).toContainText('×');
    await expect(card.locator('.swipe-badge-skip')).toContainText('スキップ');
    await expect(card.locator('.swipe-badge-save')).toBeHidden();

    // 開始点へ戻すと消える。離しても判断0。
    await page.mouse.move(pt.x, pt.y, { steps: 4 });
    await expect(stage(page)).not.toHaveAttribute('data-lean', /.+/);
    await page.mouse.up();
    await idle(page);
    await expect(card).not.toHaveAttribute('data-lean', /.+/);
    await expect(stage(page)).not.toHaveAttribute('data-armed', 'true');
    expect(await strength(page)).toBe(0);
    expect(await readDecisions(page)).toHaveLength(0);

    // armedのまま離すと1回だけ判断し、表示は消える。
    await dragAt(page, pt.x, pt.y, -threshold * 1.4);
    await idle(page);
    expect(await readDecisions(page)).toHaveLength(1);
    await expect(stage(page)).not.toHaveAttribute('data-lean', /.+/);
  });

  test('縦の移動・あいまいな斜めは判断も色もなし、速い明確な斜めは横', async ({ page }) => {
    await openApp(page);
    const card = ticket(page);
    const pt = await centerOf(card.locator('#card-overview'));

    await dragAt(page, pt.x, pt.y, 4, 90, false);
    await expect(stage(page)).not.toHaveAttribute('data-lean', /.+/);
    await page.mouse.move(pt.x + 200, pt.y + 90, { steps: 5 }); // 縦固定後は横にならない
    await expect(stage(page)).not.toHaveAttribute('data-lean', /.+/);
    await page.mouse.up();
    await idle(page);
    expect(await readDecisions(page)).toHaveLength(0);

    // あいまいな斜め（|dx|≒|dy|）は縦優先
    await page.mouse.move(pt.x, pt.y);
    await page.mouse.down();
    await page.mouse.move(pt.x + 30, pt.y + 28);
    await page.mouse.move(pt.x + 160, pt.y + 60, { steps: 4 });
    await expect(stage(page)).not.toHaveAttribute('data-lean', /.+/);
    await page.mouse.up();
    await idle(page);
    expect(await readDecisions(page)).toHaveLength(0);

    // 速い斜め（1回目で|dx|=40, |dy|=30）は横
    const cb = await card.boundingBox();
    if (!cb) throw new Error('card not visible');
    await page.mouse.move(pt.x, pt.y);
    await page.mouse.down();
    await page.mouse.move(pt.x + 40, pt.y + 30);
    await expect(stage(page)).toHaveAttribute('data-lean', 'save');
    await page.mouse.move(pt.x + cb.width * 0.4, pt.y + 40, { steps: 4 });
    await page.mouse.up();
    await idle(page);
    expect(await readDecisions(page)).toHaveLength(1);
  });

  test('操作要素（閉じる）からは開始しない。ボタンは判断色と記号が一致、360pxで読める', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await useFixedOrder(page);
    await openApp(page);
    const card = ticket(page);
    await skipToExpandable(page);
    const before = (await readDecisions(page)).length;
    // 折りたたみ中は見えるボタンが無いので、キー操作で展開し、常に見える「閉じる」から横ドラッグする。
    await card.getByRole('button', { name: '続きを表示' }).focus();
    await page.keyboard.press('Enter');
    const toggle = card.getByRole('button', { name: '閉じる' });
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await toggle.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await nextFrames(page);
    const pt = await centerOf(toggle);
    await dragAt(page, pt.x, pt.y, 140, 0, false);
    await expect(stage(page)).not.toHaveAttribute('data-lean', /.+/);
    await page.mouse.up();
    await idle(page);
    expect(await readDecisions(page)).toHaveLength(before);

    // 左スキップ（灰枠・灰文字・×記号なしで文字は中央）・右♡あとで観る（朱のベタ・白抜きハート）。
    await expect(saveButton(page).locator('.act-symbol .icon-heart')).toHaveCount(1);
    await expect(skipButton(page).locator('.act-symbol, .icon-cross')).toHaveCount(0);
    {
      const btn = await skipButton(page).boundingBox();
      const label = await skipButton(page).locator('.act-label').boundingBox();
      expect(btn && label, 'スキップの文字').toBeTruthy();
      const mid = (b: { x: number; width: number }): number => b.x + b.width / 2;
      expect(Math.abs(mid(label!) - mid(btn!)), 'スキップの文字は中央').toBeLessThanOrEqual(2);
    }
    await expect(saveButton(page)).toHaveText('あとで観る');
    await expect(skipButton(page)).toHaveText('スキップ');
    const saveBg = await saveButton(page).evaluate((el) => getComputedStyle(el).backgroundColor);
    const skipBorder = await skipButton(page).evaluate((el) => getComputedStyle(el).borderTopColor);
    const skipColor = await skipButton(page).evaluate((el) => getComputedStyle(el).color);
    expect(saveBg).toBe('rgb(189, 48, 28)');
    expect(skipBorder).toBe('rgb(93, 98, 105)');
    expect(skipColor).toBe('rgb(93, 98, 105)');
    // 切欠きの疑似要素は無く、滑らかな角丸。
    {
      const deco = await saveButton(page).evaluate((el) => [
        getComputedStyle(el, '::before').content,
        getComputedStyle(el, '::after').content,
        getComputedStyle(el).borderTopLeftRadius,
      ]);
      expect(deco[0]).toBe('none');
      expect(deco[1]).toBe('none');
      expect(deco[2]).toBe('12px');
    }
    // カード下端とボタン上端の隙間は10〜16px。
    {
      const cb = (await card.boundingBox())!;
      const sb = (await skipButton(page).boundingBox())!;
      const gap = sb.y - (cb.y + cb.height);
      expect(gap).toBeGreaterThanOrEqual(10);
      expect(gap).toBeLessThanOrEqual(16);
    }
    // 左右2等分。
    {
      const sb = (await skipButton(page).boundingBox())!;
      const vb = (await saveButton(page).boundingBox())!;
      expect(Math.abs(sb.width - vb.width)).toBeLessThanOrEqual(1);
      expect(sb.x).toBeLessThan(vb.x);
    }
    // スワイプ演出の判断色はボタンと共通（保存=朱・スキップ=灰）。
    const stageColors = await stage(page).evaluate((el) => {
      const cs = getComputedStyle(el);
      return [cs.getPropertyValue('--save').trim().toLowerCase(), cs.getPropertyValue('--skip').trim().toLowerCase()];
    });
    expect(stageColors).toEqual(['#bd301c', '#5d6269']);

    const tags = card.locator('.tags .tag');
    expect(await tags.count()).toBeGreaterThanOrEqual(1);
    await expect(tags.first()).toHaveText(/^(映画|ドラマ|シリーズ)$/);
    for (const box of await tags.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().right))) {
      expect(box).toBeLessThanOrEqual(360);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    const fontPx = await tags.first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    expect(fontPx).toBeGreaterThanOrEqual(12);
  });

  test('ポスター主体: 折りたたみ中のあらすじはタップで展開、あらすじからの横スワイプは判断して展開しない', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await useFixedOrder(page);
    await openApp(page);
    const toggle = (): Locator => ticket(page).getByRole('button', { name: '続きを表示' });
    await skipToExpandable(page);
    await expectNoHorizontalOverflow(page, '長いあらすじのカード');
    const longTitle = (await currentCard(page)).title;
    const base = (await readDecisions(page)).length;

    // ポスターは端まで（cover）で、カードと同じ幅。
    const fit = await ticket(page).locator('.card-poster img').evaluateAll((els) => els.map((e) => getComputedStyle(e).objectFit));
    for (const f of fit) expect(f).toBe('cover');
    const pb = await ticket(page).locator('.card-poster').boundingBox();
    const cb = await ticket(page).boundingBox();
    if (!pb || !cb) throw new Error('not visible');
    expect(Math.abs(pb.width - (cb.width - 2))).toBeLessThanOrEqual(2);

    // あらすじから横スワイプ: 判断され、展開clickは起きない。
    const title = longTitle || '作品名未登録';
    const pt = await centerOfLongRegion(page);
    await dragAt(page, pt.x, pt.y, -cb.width * 0.4, 2);
    await idle(page);
    await expect(statusLine(page)).toHaveText(`『${title}』をスキップしました`);
    expect(await readDecisions(page)).toHaveLength(base + 1);
    await expect(ticket(page).getByRole('button', { name: '閉じる' })).toHaveCount(0);

    // 閾値未満の横ドラッグ後もclickで展開しない。固定順では次の長文カードが遠い（#91）ため、
    // 「戻る」で同じ長文カードを決定的に戻し、折りたたみ状態から確認する。
    await page.evaluate(() => window.scrollTo(0, 0));
    await clickBack(page);
    await idle(page);
    expect(await readDecisions(page)).toHaveLength(base);
    expect((await currentCard(page)).title).toBe(longTitle);
    await nextFrames(page);
    await expect(toggle()).toHaveCount(1);
    await expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    await expectNoHorizontalOverflow(page, '2枚目の長いあらすじのカード');
    // 折りたたみ中: ボタンや矢印は見せず場所も取らない。はみ出す本文だけ下へ透明になるフェード。
    await expectVisuallyHidden(toggle());
    const fold = await ticket(page).evaluate((card) => {
      const body = card.querySelector('.ticket-body')!;
      const ov = card.querySelector('#card-overview')!;
      const cs = getComputedStyle(ov);
      const mask = cs.getPropertyValue('mask-image') || cs.getPropertyValue('-webkit-mask-image');
      return {
        mask,
        gap: body.getBoundingClientRect().bottom - ov.getBoundingClientRect().bottom,
        visibleText: [...body.querySelectorAll('button, a')].filter((el) => el.getBoundingClientRect().width > 1).map((el) => el.textContent),
      };
    });
    expect(fold.mask).toContain('linear-gradient');
    expect(fold.mask).toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
    expect(fold.gap, '本文の下の余白').toBeLessThanOrEqual(12);
    expect(fold.visibleText).toEqual([]);
    const count = (await readDecisions(page)).length;
    const p2 = await centerOfLongRegion(page);
    await dragAt(page, p2.x, p2.y, 40, 0);
    await idle(page);
    await expect(page.locator('#card-overview')).toHaveClass(/clamp/);
    expect(await readDecisions(page)).toHaveLength(count);

    // タップで展開→閉じる（全文は読み上げ対象のまま）。
    await page.mouse.click(p2.x, p2.y);
    const close = ticket(page).getByRole('button', { name: '閉じる' });
    await expect(close).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#card-overview')).not.toHaveClass(/clamp/);
    await expect(page.locator('#card-overview')).not.toHaveAttribute('aria-hidden', /.*/);
    expect(await readDecisions(page)).toHaveLength(count);
    await expect(close).toBeVisible();
    await close.click();
    await expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#card-overview')).toHaveClass(/clamp/);
    // マウスで閉じた後はfocusが残っても（focus-visibleでない）見た目には出さない。
    await expect(toggle()).toBeFocused();
    await expectVisuallyHidden(toggle());
    await expectNoHorizontalOverflow(page, 'poster-first');
  });
});

// ================================================================ 2タブ・障害

// ================================================================ 確定後の送り出し

interface ExitSample {
  readonly t: number;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly center: number;
  readonly vw: number;
  readonly lean: string | null;
  readonly leaving: boolean;
  readonly badge: number;
  readonly peek: string | null;
  readonly tickets: number;
  readonly titleIds: number;
}

/** 現在のチケット要素を毎フレーム記録する（要素が外れるか2秒で終了）。 */
async function startExitSampler(p: Page): Promise<void> {
  await ticket(p).evaluate((el) => {
    const w = window as unknown as { __exit?: { samples: unknown[]; done: Promise<void> } };
    const samples: unknown[] = [];
    const t0 = performance.now();
    const done = new Promise<void>((resolve) => {
      const tick = (): void => {
        const t = performance.now() - t0;
        if (!el.isConnected || t > 2000) return resolve();
        const r = el.getBoundingClientRect();
        const badge = el.querySelector('.swipe-badge');
        const peek = document.querySelector('.ticket-peek');
        samples.push({
          t,
          left: r.left,
          right: r.right,
          top: r.top,
          center: r.left + r.width / 2,
          vw: document.documentElement.clientWidth,
          lean: (el as HTMLElement).dataset['lean'] ?? null,
          leaving: el.classList.contains('leaving'),
          badge: badge ? Number(getComputedStyle(badge).opacity) : 0,
          peek: peek ? (peek.querySelector('.card-title')?.textContent ?? '') : null,
          tickets: document.querySelectorAll('article.ticket').length,
          titleIds: document.querySelectorAll('#card-title').length,
        });
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    w.__exit = { samples, done };
  });
}

async function exitSamples(p: Page): Promise<ExitSample[]> {
  return p.evaluate(async () => {
    const w = window as unknown as { __exit?: { samples: ExitSample[]; done: Promise<void> } };
    await w.__exit?.done;
    return w.__exit?.samples ?? [];
  });
}

/** 送り出しの位置の進み方・色・記号・下敷き・後片付けを確かめる。 */
async function expectFlyOut(p: Page, dir: 'left' | 'right', samples: ExitSample[], restCenter: number, fromDrag: boolean): Promise<void> {
  const sign = dir === 'right' ? 1 : -1;
  const lean = dir === 'right' ? 'save' : 'skip';
  const moving = samples.filter((s) => s.leaving);
  expect(moving.length, '送り出しは複数フレームにわたる').toBeGreaterThan(4);
  const first = moving[0]!;
  const last = moving[moving.length - 1]!;
  // 離した位置から始まり、中央へは戻らない。
  if (fromDrag) expect(sign * (first.center - restCenter), '離した位置を保つ').toBeGreaterThan(40);
  for (let i = 1; i < moving.length; i++) {
    expect(sign * (moving[i]!.center - moving[i - 1]!.center), '一方向に進む').toBeGreaterThanOrEqual(-0.5);
  }
  // 速い書込みでも途中で消えず、完全に画面外まで進む。
  expect(last.t - first.t, '約350msの間は残る').toBeGreaterThanOrEqual(280);
  // 軽く上へ抜ける。
  expect(last.top, '軽く上へ').toBeLessThan(first.top);
  if (dir === 'right') expect(last.left).toBeGreaterThanOrEqual(last.vw);
  else expect(last.right).toBeLessThanOrEqual(0);
  for (const s of moving) {
    expect(s.lean).toBe(lean);
    expect(s.tickets, '操作できるチケットは常に1枚').toBe(1);
    expect(s.titleIds, 'idの重複なし').toBe(1);
  }
  // 記号は前半は濃いまま、終わり際にだけ薄れる。
  const early = moving.filter((s) => s.t - first.t < 100);
  for (const s of early) expect(s.badge).toBeGreaterThan(0.9);
  expect(Math.min(...moving.map((s) => s.badge))).toBeLessThan(0.9);
  // 次のカードが下に見え、その後に表示されるカードと一致する。
  const peekTitle = moving.map((s) => s.peek).find((t) => t !== null);
  await idle(p);
  const next = await currentCard(p);
  if (peekTitle !== undefined) expect(next.title).toBe(peekTitle || '作品名未登録');
  // 後片付け：下敷き・送り出し状態・色が残らず、新しいカードは中央・入場アニメなし。
  await expect(p.locator('.ticket-peek')).toHaveCount(0);
  await expect(p.locator('.ticket.leaving')).toHaveCount(0);
  await expect(ticket(p)).not.toHaveAttribute('data-lean');
  await expect(stage(p)).not.toHaveAttribute('data-lean');
  expect(await ticket(p).evaluate((el) => (el as HTMLElement).style.transform)).toBe('');
  await expectNoHorizontalOverflow(p, `送り出し後(${dir})`);
}

async function ticketCenter(p: Page): Promise<number> {
  const b = await ticket(p).boundingBox();
  if (!b) throw new Error('ticket not visible');
  return b.x + b.width / 2;
}

/**
 * 判断確定直後から、下敷き（次のカード）と正式カードのポスター画像の拡大率・矩形を毎フレーム記録する。
 * 正式カードは新しく描かれた article.ticket:not(.ticket-peek) のうち、送り出し中でないもの。
 */
async function startPushSampler(p: Page): Promise<void> {
  await p.evaluate(() => {
    const w = window as unknown as { __push?: { samples: unknown[]; done: Promise<void> } };
    const samples: unknown[] = [];
    const first = document.querySelector('article.ticket:not(.ticket-peek)');
    const t0 = performance.now();
    const scale = (img: Element | null | undefined): number | null => {
      if (!img) return null;
      const m = getComputedStyle(img).transform;
      return m === 'none' ? 1 : new DOMMatrixReadOnly(m).a;
    };
    const rect = (el: Element | null | undefined): { left: number; top: number; width: number; height: number } | null => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    };
    const done = new Promise<void>((resolve) => {
      const tick = (): void => {
        const t = performance.now() - t0;
        const peek = document.querySelector('.ticket-peek');
        const real = [...document.querySelectorAll('article.ticket:not(.ticket-peek)')].find((el) => el !== first && !el.classList.contains('leaving'));
        samples.push({
          t,
          peekKey: (peek as HTMLElement | null)?.dataset['peek'] ?? null,
          peek: scale(peek?.querySelector('.card-poster img')),
          peekRect: rect(peek),
          real: scale(real?.querySelector('.card-poster img')),
          realRect: rect(real),
        });
        if (t > 1500 || (real && t > 400)) return resolve();
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    w.__push = { samples, done };
  });
}

interface PushSample {
  readonly t: number;
  readonly peekKey: string | null;
  readonly peek: number | null;
  readonly peekRect: { left: number; top: number; width: number; height: number } | null;
  readonly real: number | null;
  readonly realRect: { left: number; top: number; width: number; height: number } | null;
}

async function pushSamples(p: Page): Promise<PushSample[]> {
  return p.evaluate(async () => {
    const w = window as unknown as { __push?: { samples: PushSample[]; done: Promise<void> } };
    await w.__push?.done;
    return w.__push?.samples ?? [];
  });
}

/** 下敷きが出た瞬間から寄り始め、正式カードへ静止・巻き戻りなく続く。 */
function expectContinuousPush(samples: PushSample[]): void {
  const peeks = samples.filter((s) => s.peek !== null);
  expect(peeks.length, '下敷きが見える').toBeGreaterThan(2);
  expect(peeks[0]!.peek!, '現れた時点で寄り始め（ほぼ100%）').toBeLessThan(1.03);
  expect(peeks[peeks.length - 1]!.peek!, '下敷きの間に寄る').toBeGreaterThan(peeks[0]!.peek!);
  const seq = samples.map((s) => s.real ?? s.peek).filter((v): v is number => v !== null);
  for (let i = 1; i < seq.length; i++) expect(seq[i]!, '巻き戻りなし').toBeGreaterThanOrEqual(seq[i - 1]! - 0.002);
  const firstReal = samples.findIndex((s) => s.real !== null);
  expect(firstReal, '正式カードが描かれる').toBeGreaterThan(0);
  const lastPeek = [...samples.slice(0, firstReal)].reverse().find((s) => s.peek !== null);
  if (lastPeek) expect(samples[firstReal]!.real!, '引継ぎ時に100%へ戻らない').toBeGreaterThanOrEqual(lastPeek.peek! - 0.002);
}

test.describe('架空デモ: 確定後の送り出し', () => {
  test('寄る：確定で現れた下敷きの画像から寄り始め、正式カードへ同じ時計で続く（静止・巻き戻りなし）', async ({ page }) => {
    await openApp(page);
    await settleFirstHint(page);
    for (const way of ['swipe', 'button'] as const) {
      await idle(page);
      await nextFrames(page);
      if (way === 'swipe') {
        await swipe(page, 'right', 0.45, false);
        await startPushSampler(page);
        await page.mouse.up();
      } else {
        await startPushSampler(page);
        await skipButton(page).click();
      }
      expectContinuousPush(await pushSamples(page));
      await idle(page);
    }
    await expect(page.locator('.ticket-peek')).toHaveCount(0);
  });

  test('PC: あらすじ展開中もカード幅・左位置は折りたたみ時と同じ', async ({ page }) => {
    await useFixedOrder(page);
    await openApp(page);
    await settleFirstHint(page);
    await skipToExpandable(page);
    const box = (): Promise<{ x: number; width: number; height: number }> => ticket(page).boundingBox().then((b) => b!);
    const folded = await box();
    await ticket(page).getByRole('button', { name: '続きを表示' }).click();
    await expect(ticket(page).locator('.ticket-body.expanded')).toHaveCount(1);
    const open = await box();
    expect(Math.abs(open.x - folded.x)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(open.width - folded.width)).toBeLessThanOrEqual(0.5);
    expect(open.height).toBeGreaterThan(folded.height);
  });

  // 保存失敗で下敷きを出さないことは「保存失敗時は送り出しを取り消して…」で確かめる（寄るは下敷きにしか掛けない）。
  test('寄る：設定オフ・reduced-motionでは下敷き・正式カードの画像を動かさない', async ({ page }) => {
    await openApp(page);
    await settleFirstHint(page);
    // オフ：下敷きは出るが静止。
    const dialog = await openPrefs(page);
    await dialog.getByRole('checkbox', { name: 'ポスターをゆっくり拡大する' }).uncheck();
    await dialog.getByRole('button', { name: '閉じる' }).click();
    await startPushSampler(page);
    await skipButton(page).click();
    const off = await pushSamples(page);
    for (const s of off) {
      if (s.peek !== null) expect(s.peek).toBe(1);
      if (s.real !== null) expect(s.real).toBe(1);
    }
    await idle(page);
    // reduced-motion：送り出し・下敷きなし、正式カードも静止。
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const dialog2 = await openPrefs(page);
    await dialog2.getByRole('checkbox', { name: 'ポスターをゆっくり拡大する' }).check();
    await dialog2.getByRole('button', { name: '閉じる' }).click();
    await startPushSampler(page);
    await skipButton(page).click();
    for (const s of await pushSamples(page)) {
      expect(s.peek).toBeNull();
      if (s.real !== null) expect(s.real).toBe(1);
    }
  });
  test('スワイプ右=保存・左=スキップは離した位置から傾いたまま画面外へ。閾値未満は戻って判断0', async ({ page }) => {
    await openApp(page);
    const rest = await ticketCenter(page);

    // 閾値未満：ばねで中央に戻り、保存しない。
    await swipe(page, 'right', 0.15, false);
    await page.mouse.up();
    await idle(page);
    await expect(page.locator('.ticket.leaving')).toHaveCount(0);
    await expect.poll(() => ticketCenter(page)).toBeCloseTo(rest, 0);
    expect(await readDecisions(page)).toHaveLength(0);

    for (const [dir, n] of [['right', 1], ['left', 2]] as const) {
      const before = await currentCard(page);
      await swipe(page, dir, 0.45, false);
      await startExitSampler(page);
      await page.mouse.up();
      await expectFlyOut(page, dir, await exitSamples(page), rest, true);
      const ds = await readDecisions(page);
      expect(ds).toHaveLength(n);
      await expect(statusLine(page)).toContainText(before.title || '作品名未登録');
    }
    expect((await readDecisions(page)).map((d) => d.status).sort()).toEqual(['saved', 'skipped']);
  });

  test('ボタン・キーでも中央から送り出し、送り出し中の追加入力は二重に記録しない', async ({ page }) => {
    await openApp(page);
    const rest = await ticketCenter(page);

    await startExitSampler(page);
    await skipButton(page).click();
    await expectFlyOut(page, 'left', await exitSamples(page), rest, false);

    await ticket(page).focus();
    await startExitSampler(page);
    await page.keyboard.press('ArrowRight');
    // 送り出し中にボタン・キー・スワイプを重ねても受け付けない。
    await page.evaluate(() => {
      for (const b of document.querySelectorAll<HTMLButtonElement>('.act.save, .act.skip')) b.click();
      document.querySelector('article.ticket')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    await expectFlyOut(page, 'right', await exitSamples(page), rest, false);
    const ds = await readDecisions(page);
    expect(ds).toHaveLength(2);
    expect(ds.map((d) => d.status).sort()).toEqual(['saved', 'skipped']);

    // 戻るで直前の判断を取り消せる。
    await clickBack(page);
    await idle(page);
    expect(await readDecisions(page)).toHaveLength(1);
  });

  test('reduced motionでは送り出し・下敷きなしで即時に切り替わる', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openApp(page);
    await swipe(page, 'right', 0.45, false);
    await startExitSampler(page);
    await page.mouse.up();
    const samples = await exitSamples(page);
    expect(samples.filter((s) => s.leaving || s.peek !== null)).toEqual([]);
    expect(samples.length, '速やかに次のカードへ').toBeLessThan(30);
    await idle(page);
    expect(await readDecisions(page)).toHaveLength(1);
    await startExitSampler(page);
    await skipButton(page).click();
    expect((await exitSamples(page)).filter((s) => s.leaving || s.peek !== null)).toEqual([]);
    await idle(page);
    expect(await readDecisions(page)).toHaveLength(2);
  });

  test('保存失敗時は送り出しを取り消して同じカードへ戻り、次のカードを見せない', async ({ page }) => {
    await page.addInitScript(() => {
      const w = window as unknown as { __miruFailDecisionWrites?: boolean };
      const orig = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
        const req = orig.apply(this, args);
        if (w.__miruFailDecisionWrites && this.name === 'decisions') this.transaction.abort();
        return req;
      };
    });
    await openApp(page);
    const rest = await ticketCenter(page);
    await page.evaluate(() => {
      (window as unknown as { __miruFailDecisionWrites?: boolean }).__miruFailDecisionWrites = true;
    });
    for (const dir of ['right', 'left'] as const) {
      const card = await currentCard(page);
      await swipe(page, dir, 0.45, false);
      await startExitSampler(page);
      await page.mouse.up();
      await idle(page);
      const samples = await page.evaluate(() => (window as unknown as { __exit: { samples: ExitSample[] } }).__exit.samples.slice());
      expect(samples.filter((s) => s.peek !== null), '失敗時に次のカードを見せない').toEqual([]);
      await expect(statusLine(page)).toContainText('できませんでした');
      expect((await currentCard(page)).title).toBe(card.title);
      await expect(page.locator('.ticket.leaving')).toHaveCount(0);
      await expect(ticket(page)).not.toHaveAttribute('data-lean');
      await expect.poll(() => ticketCenter(page)).toBeCloseTo(rest, 0);
      await expectNoHorizontalOverflow(page, `保存失敗後(${dir})`);
    }
    expect(await readDecisions(page)).toHaveLength(0);
  });
});

test.describe('架空デモ: 2タブと保存失敗', () => {
  test('別タブで判断した後、古いタブのUndoは最新の判断を消さない', async ({ page, context }) => {
    await openApp(page);
    // 「戻る」は画面に出さない：hidden属性・display none・Tab対象外・アクセシビリティツリーに無い（処理は潜在機能として残す）。
    const expectBackFullyHidden = async (): Promise<void> => {
      await expect(backButton(page)).toBeHidden();
      await expect(backButton(page)).toHaveAttribute('hidden', '');
      await expect(backButton(page)).toHaveAttribute('tabindex', '-1');
      expect(await backButton(page).evaluate((el) => getComputedStyle(el).display)).toBe('none');
      await expect(dock(page).getByRole('button', { name: /戻る/ })).toHaveCount(0);
      // Tabで操作帯を順にたどっても「戻る」にfocusが来ない。
      await skipButton(page).focus();
      await page.keyboard.press('Shift+Tab');
      expect(await page.evaluate(() => document.activeElement?.classList.contains('back') ?? false)).toBe(false);
      await saveButton(page).focus();
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => document.activeElement?.classList.contains('back') ?? false)).toBe(false);
    };
    await expectBackFullyHidden();
    // 最初の判断前は「戻る」を押せない。
    await expect(backButton(page)).toBeDisabled();
    await decide(page, 'save');
    await expect(backButton(page)).toBeEnabled();
    await expectBackFullyHidden();
    await expect(undoButton(page)).toHaveCount(0);

    const pageB = await context.newPage();
    await openApp(pageB);
    await decide(pageB, 'skip');
    const afterB = await readDecisions(pageB);
    expect(afterB).toHaveLength(2);

    await clickBack(page);
    await idle(page);
    await expect(statusLine(page)).toContainText('別の画面で変更されたため取り消せません');
    await expect(backButton(page)).toBeDisabled();
    expect(await readDecisions(page)).toEqual(afterB);
    await expect(savedCount(page)).toHaveText('1');
    await pageB.close();
  });

  test('IndexedDBの書込み失敗を模擬しても「保存しました」と表示しない', async ({ page }) => {
    await page.addInitScript(() => {
      const w = window as unknown as { __miruFailDecisionWrites?: boolean };
      const orig = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
        const req = orig.apply(this, args);
        if (w.__miruFailDecisionWrites && this.name === 'decisions') this.transaction.abort();
        return req;
      };
    });
    await openApp(page);
    await decide(page, 'save');
    const before = await readDecisions(page);

    await page.evaluate(() => {
      (window as unknown as { __miruFailDecisionWrites?: boolean }).__miruFailDecisionWrites = true;
    });
    const card = await currentCard(page);
    await saveButton(page).click();
    await idle(page);
    await expect(statusLine(page)).toContainText('できませんでした');
    await expect(statusLine(page)).not.toContainText('保存しました');
    await expect(backButton(page)).toBeDisabled();
    await expect(savedCount(page)).toHaveText('1');
    await page.evaluate(() => {
      (window as unknown as { __miruFailDecisionWrites?: boolean }).__miruFailDecisionWrites = false;
    });
    expect(await readDecisions(page)).toEqual(before);
    // 失敗したカードはそのまま残る。
    expect((await currentCard(page)).title).toBe(card.title);

    await page.reload();
    await openApp(page);
    await expect(savedCount(page)).toHaveText('1');
  });

  test('IndexedDBを開けない場合は記録を使えないと表示し、判断操作を出さない', async ({ page }) => {
    await page.addInitScript(() => {
      IDBFactory.prototype.open = function () {
        throw new DOMException('simulated failure', 'InvalidStateError');
      };
    });
    await page.goto('/');
    await expect(page.getByRole('alert')).toContainText('記録を利用できません');
    await expect(skipButton(page)).toHaveCount(0);
    await expect(saveButton(page)).toHaveCount(0);
    await expect(page.getByText(/保存しました/)).toHaveCount(0);
  });

  test('端末時計が取得時刻より前（未検証）の間は、棚に未検証catalogの作品情報を出さない', async ({ page }) => {
    await openApp(page);
    let savedCard: CardInfo | null = null;
    for (let n = 0; n < 20 && savedCard === null; n++) {
      const c = await currentCard(page);
      if (c.title.length >= 4 && c.title.length < 60) savedCard = await decide(page, 'save');
      else await decide(page, 'skip');
    }
    if (!savedCard) throw new Error('作品名のあるカードが見つからない');
    await shelfTab(page).click();
    await expect(shelfItems(page).first()).toContainText(savedCard.title);

    const rows = await readStore<{ catalog: { sourceFetchedAt: string } }>(page, 'catalog');
    const src = Date.parse(rows[0]?.catalog.sourceFetchedAt ?? '');
    expect(Number.isFinite(src)).toBe(true);
    await page.clock.setFixedTime(new Date(src - 6 * 3600_000));
    await page.reload();
    await openApp(page);

    await expect(page.getByRole('heading', { name: '端末の時刻を確認してください' })).toBeVisible();
    await expect(skipButton(page)).toHaveCount(0);
    await shelfTab(page).click();
    await expect(shelfItems(page)).toHaveCount(1);
    await expect(shelfItems(page).first()).not.toContainText(savedCard.title);
    await expect(shelfItems(page).locator('.shelf-title')).toHaveText(/^保存した(映画|シリーズ) (movie|tv):\d+$/);
    await expect(shelfItems(page).locator('.shelf-meta')).toHaveText('情報未取得');
    await shelfItems(page).locator('.shelf-item').click();
    await expect(page.getByText('現在の一覧に作品情報がありません')).toBeVisible();
    await expect(page.locator('section.detail')).not.toContainText(savedCard.title);
  });
});

// ================================================================ 画面サイズ・長文・200%文字

const VIEWPORTS = [
  { width: 360, height: 640 },
  { width: 360, height: 800 },
  { width: 390, height: 844 },
] as const;

/**
 * レイアウト走査だけ、ページ内のMath.randomを[0,1)内の固定値（1-2^-20）にする。
 * Fisher–Yatesでj=iとなり固定順列がカタログの既定順になるため、長い作品名（4枚目）・
 * 長いあらすじ（5枚目）へ数枚で到達する。製品コードのrandomは変更しない。
 */
const FIXED_RANDOM = 1 - 2 ** -20;
const LAYOUT_SCAN_MAX_CARDS = 12;

for (const vp of VIEWPORTS) {
  for (const textScale of [100, 200] as const) {
    test(`レイアウト ${vp.width}x${vp.height} 文字${textScale}%: 横はみ出し・操作帯の遮蔽・長い作品名の通知・長文展開`, async ({ page }, testInfo) => {
      test.setTimeout(180_000);
      await page.setViewportSize(vp);
      await page.addInitScript((value) => {
        Math.random = () => value;
      }, FIXED_RANDOM);
      await openApp(page);
      // 200%はブラウザーの文字サイズ設定の代わりにroot font-sizeを2倍にする（rem基準の文字が2倍）。
      if (textScale === 200) await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
      const shot = async (name: string, fullPage = false): Promise<void> => {
        await page.screenshot({ path: testInfo.outputPath(`${vp.width}x${vp.height}-${textScale}-${name}.png`), fullPage });
      };
      const dockHeight = async (): Promise<number> => (await dock(page).boundingBox())?.height ?? Number.POSITIVE_INFINITY;

      await expectNoHorizontalOverflow(page, '初期表示');
      await expectNotCoveredByDock(ticket(page).getByRole('heading', { level: 3 }), '初期カードの作品名');
      await shot('initial');

      let longTitleDone = false;
      let expandDone = false;
      for (let n = 0; n < LAYOUT_SCAN_MAX_CARDS && !(longTitleDone && expandDone); n++) {
        await nextFrames(page);
        const c = await currentCard(page);
        if (!expandDone && (await hasExpandButton(page))) {
          // 折りたたみ中の本文（タップ対象）が操作帯に隠れない。展開はキー操作（focus-visibleで見えるボタン）で。
          await expectNotCoveredByDock(page.locator('#card-overview'), 'あらすじ（折りたたみ）');
          // マウス操作後の.focus()では:focus-visibleにならない環境があるため、カードから実際のTabで移動する。
          await page.locator('article.ticket').focus();
          await page.keyboard.press('Tab');
          await expect(expandButton(page)).toBeFocused();
          await expectNotCoveredByDock(expandButton(page), '続きを表示（キーボードfocus時）');
          await page.keyboard.press('Enter');
          const collapse = page.getByRole('button', { name: '閉じる' });
          await expect(collapse).toHaveAttribute('aria-expanded', 'true');
          await expect(page.locator('#card-overview')).not.toHaveClass(/clamp/);
          await expectNoHorizontalOverflow(page, '長文展開');
          await expectNotCoveredByDock(collapse, '閉じる（展開後）');
          await shot('expanded', true);
          expandDone = true;
        }
        if (!longTitleDone && c.title.length > 100) {
          await expectNoHorizontalOverflow(page, '長い作品名のカード');
          await shot('long-title-card');
          await decide(page, 'save');
          // 長い作品名の通知が出た直後でも、操作帯は画面の半分未満。
          const h = await dockHeight();
          expect(h, `長い作品名の判断直後の操作帯の高さ(${h}px)`).toBeLessThan(vp.height / 2);
          await expect(backButton(page)).toBeEnabled();
          await expectNoHorizontalOverflow(page, '長い作品名の通知');
          if ((await ticket(page).count()) > 0) {
            await expectNotCoveredByDock(ticket(page).getByRole('heading', { level: 3 }), '通知表示中の次カード作品名');
          }
          await shot('long-title-notice');
          longTitleDone = true;
          continue;
        }
        await decide(page, 'skip');
      }
      expect(longTitleDone, '長い作品名のカードに到達').toBe(true);
      expect(expandDone, '長いあらすじのカードに到達').toBe(true);

      // 棚と詳細、設定dialogでも横はみ出しなし。
      await shelfTab(page).click();
      await expectNoHorizontalOverflow(page, '棚');
      await shot('shelf', true);
      const longItem = shelfItems(page).locator('.shelf-item').first();
      await longItem.click();
      await expectNoHorizontalOverflow(page, '詳細');
      const detailRemove = page.getByRole('button', { name: 'あとで観るから消す', exact: true });
      await expectNotCoveredByDock(detailRemove, '詳細の「あとで観るから消す」');
      await shot('detail', true);
      await page.getByRole('button', { name: '← あとで観るに戻る' }).click();
      const dialog = await openSettings(page);
      await expectNoHorizontalOverflow(page, 'メニュー');
      await shot('settings');
      // あとで観る画面からもメニュー→設定（作品数・表示設定）を開ける。
      await dialog.getByRole('button', { name: '設定', exact: true }).click();
      await expect(dialog.getByRole('heading', { name: '設定', exact: true })).toBeFocused();
      await expect(dialog.getByRole('heading', { name: '作品数' })).toBeVisible();
      await expect(dialog.getByRole('checkbox', { name: 'ポスターをゆっくり拡大する' })).toBeVisible();
      await expectNoHorizontalOverflow(page, '設定');
      await shot('prefs');
      await dialog.getByRole('button', { name: '閉じる' }).click();
    });
  }
}

// ---------------------------------------------------------------- スマホ（狭いタッチ端末）の探す画面
// タッチ端末（hover: none・pointer: coarse）だけで、通常ボタンを視覚的に隠し、低い下部帯とカードの最大化を行う。
// マウスのPC（既定のproject）は従来どおりボタンを表示する（上の各テストが担保）。
test.describe('架空デモ: スマホ縦向きの探す画面', () => {
  test.use({ hasTouch: true, isMobile: true });

  for (const vp of [
    { width: 360, height: 640 },
    { width: 412, height: 760 },
    { width: 412, height: 915 },
  ]) {
    test(`${vp.width}x${vp.height}: スクロール不要でカードが下部帯の上いっぱい、ボタンは隠れる`, async ({ page }) => {
      await page.setViewportSize(vp);
      await openApp(page);
      expect(await page.evaluate(() => matchMedia('(hover: none) and (pointer: coarse)').matches)).toBe(true);
      await expect(appRoot(page)).toHaveClass(/discover-fit/);
      await expect(ticket(page)).toBeVisible();
      await settleFirstHint(page);

      // ボタンは読み上げ・Tab用にDOMへ残し、見た目からは外す。
      await expect(skipButton(page)).toHaveCount(1);
      await expect(saveButton(page)).toHaveCount(1);
      await expectVisuallyHidden(page.locator('.discover .actions'));

      const m = await page.evaluate(() => {
        const card = document.querySelector('article.ticket')!.getBoundingClientRect();
        const dockEl = document.querySelector('.dock')!.getBoundingClientRect();
        return {
          // 文書全体が1画面に収まる（#appの下に「アトミルとは」等を置かない）。
          scroll: document.documentElement.scrollHeight - window.innerHeight,
          appBottom: document.querySelector('#app')!.getBoundingClientRect().bottom + window.scrollY - window.innerHeight,
          card: { left: card.left, right: card.right, bottom: card.bottom, height: card.height },
          dock: { top: dockEl.top, bottom: dockEl.bottom, height: dockEl.height },
        };
      });
      expect(m.scroll, '縦スクロール').toBeLessThanOrEqual(1);
      expect(m.appBottom, '本体の縦スクロール').toBeLessThanOrEqual(1);
      expect(m.dock.height, '下部帯の高さ').toBeLessThanOrEqual(52);
      expect(Math.abs(m.dock.bottom - vp.height)).toBeLessThanOrEqual(1);
      expect(m.card.bottom, 'カードは下部帯より上').toBeLessThanOrEqual(m.dock.top);
      expect(m.dock.top - m.card.bottom, 'カードと下部帯の間の空白').toBeLessThanOrEqual(16);
      expect(m.card.left).toBeGreaterThanOrEqual(0);
      expect(m.card.right).toBeLessThanOrEqual(vp.width);
      expect(m.card.right - m.card.left, 'カード幅').toBeGreaterThanOrEqual(vp.width - 24);
      // ポスターはカード全面（比率はobject-fit: coverで保つ）。
      const poster = await ticket(page).locator('.card-poster').evaluate((el) => {
        const r = el.getBoundingClientRect();
        const img = el.querySelector('img');
        return { h: r.height, fit: img ? getComputedStyle(img).objectFit : 'cover' };
      });
      expect(poster.h).toBeGreaterThanOrEqual(m.card.height - 1);
      expect(poster.fit).toBe('cover');
      await expectNoHorizontalOverflow(page, `スマホ${vp.width}x${vp.height}`);
    });
  }

  for (const vp of [
    { width: 360, height: 640 },
    { width: 412, height: 915 },
  ]) {
    test(`${vp.width}x${vp.height}: あらすじ展開中もカード幅・左位置・画面左右余白は折りたたみ時と同じで高さだけ伸びる`, async ({ page }) => {
      await useFixedOrder(page);
      await page.setViewportSize(vp);
      await openApp(page);
      await settleFirstHint(page);
      await skipToExpandable(page, 'key');
      const measure = (): Promise<{ left: number; width: number; height: number; viewPad: string }> =>
        page.evaluate(() => {
          const r = document.querySelector('article.ticket:not(.ticket-peek)')!.getBoundingClientRect();
          const cs = getComputedStyle(document.querySelector('#app > .view')!);
          return { left: r.left, width: r.width, height: r.height, viewPad: `${cs.paddingLeft} ${cs.paddingRight}` };
        });
      const folded = await measure();
      await ticket(page).getByRole('button', { name: '続きを表示' }).focus();
      await page.keyboard.press('Enter');
      await expect(ticket(page).locator('.ticket-body.expanded')).toHaveCount(1);
      await expect(appRoot(page)).toHaveClass(/discover-wide/);
      await nextFrames(page);
      const open = await measure();
      expect(open.viewPad, '画面左右余白').toBe(folded.viewPad);
      expect(Math.abs(open.left - folded.left), 'カード左位置').toBeLessThanOrEqual(0.5);
      expect(Math.abs(open.width - folded.width), 'カード幅').toBeLessThanOrEqual(0.5);
      expect(open.height, '高さだけ伸びる').toBeGreaterThan(folded.height);
      // 縦スクロールと本文への自動スクロールは維持。
      expect(await page.evaluate(() => document.documentElement.scrollHeight > window.innerHeight)).toBe(true);
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
      await expectNoHorizontalOverflow(page, `展開中${vp.width}`);
      await ticket(page).getByRole('button', { name: '閉じる' }).click();
      const closed = await measure();
      expect(Math.abs(closed.width - folded.width)).toBeLessThanOrEqual(0.5);
    });
  }

  test('412x915: 下敷き（次のカード）の高さ・位置は正式カードと同一で、寄るは静止・巻き戻りなく続く', async ({ page }) => {
    await page.setViewportSize({ width: 412, height: 915 });
    await openApp(page);
    await settleFirstHint(page);
    await idle(page);
    await startPushSampler(page);
    await ticket(page).focus();
    await page.keyboard.press('ArrowRight');
    const samples = await pushSamples(page);
    expectContinuousPush(samples);
    const peek = samples.filter((s) => s.peekRect !== null).at(-1)!.peekRect!;
    const real = samples.find((s) => s.realRect !== null)!.realRect!;
    for (const k of ['left', 'top', 'width', 'height'] as const) expect(Math.abs(peek[k] - real[k]), `下敷きの${k}`).toBeLessThanOrEqual(1);
  });

  test('360x640: 初回案内中の実カードは右へ5px以内・回転なしで右端を超えない。ハートの矢印の動きは維持', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await openApp(page);
    await expect(appRoot(page)).toHaveClass(/discover-fit/);
    await expect(page.locator('.first-hint')).toHaveCount(1);
    const css = await page.evaluate(() => {
      const card = document.querySelector('article.ticket:not(.ticket-peek)')!;
      const mark = document.querySelector('.first-hint-mark')!;
      return { card: getComputedStyle(card).animationName, mark: getComputedStyle(mark).animationName };
    });
    expect(css.card).toContain('first-hint-fit-nudge');
    expect(css.card).not.toMatch(/first-hint-card-nudge(,|$)/);
    expect(css.mark).toBe('first-hint-lean');
    // 案内の間（約1.7秒×2）を標本化し、右端・回転・移動量を確かめる。
    const samples = await page.evaluate(async () => {
      const out: { right: number; rotate: string; tx: number }[] = [];
      const end = performance.now() + 3_300;
      while (performance.now() < end && document.querySelector('.first-hint')) {
        const card = document.querySelector('article.ticket:not(.ticket-peek)')!;
        const cs = getComputedStyle(card);
        const tx = cs.translate === 'none' ? 0 : Number.parseFloat(cs.translate);
        out.push({ right: card.getBoundingClientRect().right, rotate: cs.rotate, tx });
        await new Promise((r) => requestAnimationFrame(r));
      }
      return out;
    });
    expect(samples.length).toBeGreaterThan(10);
    expect(Math.max(...samples.map((s) => s.tx)), '右へ動く').toBeGreaterThan(0);
    for (const s of samples) {
      expect(s.right, 'カード右端').toBeLessThanOrEqual(360);
      expect(s.tx).toBeLessThanOrEqual(5);
      expect(['none', '0deg']).toContain(s.rotate);
    }
    await expectNoHorizontalOverflow(page, '初回案内中のスマホ360x640');
  });

  test('スワイプ・キー操作・focus時のボタン表示・展開後の縦スクロール・メニューからの常時表示', async ({ page }) => {
    await useFixedOrder(page);
    await page.setViewportSize({ width: 412, height: 760 });
    await openApp(page);
    const actions = page.locator('.discover .actions');

    // スワイプで判断できる（ボタンなし）。
    await decide(page, 'save', 'swipe');
    await expect(appRoot(page)).toHaveClass(/discover-fit/);

    // キーボードでボタンにfocusすると見える（focus中だけ）。
    await skipButton(page).focus();
    expect((await actions.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await ticket(page).focus();
    await expectVisuallyHidden(actions);
    await decide(page, 'skip', 'key');

    // 展開中は従来の流れ（2:3のポスター＋全文、縦スクロール）。閉じると最大化に戻る。
    // 回帰防止: 操作ボタンは非表示のままなので、長いあらすじのカードまではキー操作でスキップする。
    await expectVisuallyHidden(actions);
    await skipToExpandable(page, 'key');
    await ticket(page).getByRole('button', { name: '続きを表示' }).focus();
    await page.keyboard.press('Enter');
    await expect(ticket(page).locator('.ticket-body.expanded')).toHaveCount(1);
    await expect(appRoot(page)).not.toHaveClass(/discover-fit/);
    expect(await page.evaluate(() => document.documentElement.scrollHeight > window.innerHeight)).toBe(true);
    await ticket(page).getByRole('button', { name: '閉じる' }).click();
    await expect(appRoot(page)).toHaveClass(/discover-fit/);

    // メニューの設定でボタンを常に表示（再読み込み後も維持）。
    const dialog = await openPrefs(page);
    const pref = dialog.getByRole('checkbox', { name: 'スキップ・あとで観るボタンを常に表示' });
    await expect(pref).not.toBeChecked();
    await pref.check();
    await dialog.getByRole('button', { name: '閉じる' }).click();
    await expect(skipButton(page)).toBeVisible();
    expect((await actions.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.reload();
    await expect(appRoot(page)).toHaveAttribute('data-ready', 'true');
    await idle(page);
    await expect(appRoot(page)).toHaveClass(/show-actions/);
    await expect(saveButton(page)).toBeVisible();
    // 表示してもスクロール不要で下部帯の上に収まる。
    const card = (await ticket(page).boundingBox())!;
    const actionBox = (await actions.boundingBox())!;
    const dockBox = (await dock(page).boundingBox())!;
    expect(card.y + card.height).toBeLessThanOrEqual(actionBox.y);
    expect(actionBox.y + actionBox.height).toBeLessThanOrEqual(dockBox.y);
    expect(await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)).toBeLessThanOrEqual(1);
  });
});

test.describe('架空デモ: アトミルとは・ロゴで探すTOP（T117）', () => {
  const infoDialog = (p: Page): Locator => p.getByRole('dialog', { name: 'アトミルとは' });

  test('「アトミルとは」はページ下部に無く、メニューから案内dialogで開く（戻る/閉じる/Escape/focus復帰）', async ({ page }) => {
    await openApp(page);
    // 最下部の説明・上部アイコンの追加は無い（ヘッダー右はお知らせ＋メニューの2つだけ）。
    await expect(page.locator('footer.about, body > footer, details')).toHaveCount(0);
    await expect(page.locator('.header-actions button')).toHaveCount(2);
    // 起動後もサイトの見出しと使い方の短い説明はDOMに残る（見た目の場所は取らない）。
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('｜映画・ドラマ・アニメを画像で探す');
    await expect(page.getByRole('button', { name: 'アトミル', exact: true })).toBeVisible();
    await expect(page.locator('[data-fid="site-lead"]')).toHaveText('気になる作品は右へ、スキップは左へ。スワイプで今夜の1本を探せます。');
    await expectVisuallyHidden(page.locator('[data-fid="site-lead"]'));
    await expectVisuallyHidden(page.locator('[data-fid="site-title"]'));

    // メニュー→アトミルとは→「← メニューに戻る」でメニューへ、開いたボタンへfocus。
    let menu = await openSettings(page);
    const link = menu.getByRole('button', { name: 'アトミルとは', exact: true });
    await link.click();
    let about = infoDialog(page);
    await expect(about).toBeVisible();
    await expect(page.locator('#info-title')).toBeFocused();
    for (const w of ['右へスワイプ', '左へスワイプ', 'ログインは不要', 'この端末のブラウザー内だけに保存', '各配信サービスで確認してください']) {
      await expect(about).toContainText(w);
    }
    await about.getByRole('button', { name: '← メニューに戻る' }).click();
    await expect(about).toHaveCount(0);
    await expect(menu).toBeVisible();
    await expect(link).toBeFocused();

    // Escapeでもメニューへ戻る。
    await link.click();
    about = infoDialog(page);
    await expect(about).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(about).toHaveCount(0);
    await expect(link).toBeFocused();

    // 「閉じる」はメニューごと閉じ、メニューボタンへfocus。
    await link.click();
    about = infoDialog(page);
    await about.getByRole('button', { name: '閉じる', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(settingsButton(page)).toBeFocused();
    menu = settingsDialog(page);
    await expect(menu).toHaveCount(0);
  });

  test('ロゴで探すTOPへ戻っても「探すのトップに戻りました」等の移動通知を出さず、絞り込みは解除する', async ({ page }) => {
    await openApp(page);
    await settleFirstHint(page);
    await setFilter(page, '映画');
    await shelfTab(page).click();
    await idle(page);
    await page.getByRole('button', { name: 'アトミル', exact: true }).click();
    await idle(page);
    await expect(page.locator('section.discover')).toHaveCount(1);
    await expect(filterRadio(page, 'すべて')).toBeChecked();
    await expect(statusLine(page)).not.toContainText('探すのトップ');
    await expect(statusLine(page)).toHaveText('');
  });
});

test.describe('JavaScript無効', () => {
  test.use({ javaScriptEnabled: false });

  test('#app内の見出し・使い方・「アトミルとは」が読め、「読み込み中」は出ない', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('アトミル｜映画・ドラマ・アニメを画像で探す');
    await expect(page.locator('#app .boot-lead')).toBeVisible();
    const about = page.locator('#app section.boot-about');
    await expect(about.getByRole('heading', { name: 'アトミルとは' })).toBeVisible();
    await expect(about.locator('p')).toHaveCount(4);
    await expect(about).toContainText('ログインは不要です。');
    await expect(page.getByText('読み込み中')).toBeHidden();
    await expect(page.getByText('JavaScriptを有効にしてください。')).toBeVisible();
  });
});
