// sharedモード（VITE_CATALOG_MODE=sharedでビルドした別サーバー）の1件だけの試験。
// /api/catalog は架空カタログ（makeDemoCatalogからTS生成し、IDを試験用1..120へ振り直したもの）で
// route.fulfillする。取得した実JSON・実APIは使わない。架空デモ（demo.spec.ts）の試験とは別物。
// MIRU_SHARED_E2E_BASE_URL 未指定ならskip（未実施）。
import { expect, test, type Locator, type Page } from '@playwright/test';
import { makeDemoCatalog } from '../../src/demo/catalog';
import { buildQueue, type Catalog, type Work, type WorkKey } from '../../src/domain/index';
import { matchesGenre } from '../../src/ui/genres';

const UPSTREAM_HOST = /(^|\.)(themoviedb\.org|tmdb\.org|justwatch\.com)$/i;

/** 試験用の架空カタログ。IDは1..120、keyはmediaType:id、versionはtest-jp-日付、画像なし。 */
function makeTestCatalog(nowMs: number): Catalog {
  const base = makeDemoCatalog(nowMs);
  const items: Work[] = base.items.map((w, i) => {
    const id = i + 1;
    return { ...w, id, key: `${w.mediaType}:${id}` as WorkKey, posterPath: null };
  });
  return { ...base, version: `test-jp-${base.jobDateJst}`, imageConfig: null, items };
}

const appRoot = (p: Page): Locator => p.locator('#app');
const ticket = (p: Page): Locator => p.getByRole('article');
const statusLine = (p: Page): Locator => p.locator('.dock').getByRole('status');
/** 探すの「戻る」は非表示（hidden・Tab対象外）。処理は将来用に残すため、要素へclickイベントを送って検証する。 */
const backButton = (p: Page): Locator => p.locator('.actions .act.back');
async function clickBack(p: Page): Promise<void> {
  await expect(backButton(p)).toHaveCount(1);
  await expect(backButton(p)).toBeHidden();
  await backButton(p).dispatchEvent('click');
}
const nav = (p: Page): Locator => p.getByRole('navigation', { name: '画面' });
const filterRadio = (p: Page, label: string): Locator =>
  p.getByRole('radio', { name: new RegExp(`^(?:✓\\s*)?${label}$`) });

async function idle(p: Page): Promise<void> {
  await expect(appRoot(p)).not.toHaveAttribute('aria-busy');
}

/**
 * メニュー→「設定」の作品数（[項目, 値]の行）を読み、閉じてメニューボタンへfocusが戻ることを確かめる。
 * 作品数は探すTOPには出さない。
 */
async function workCountRows(p: Page): Promise<string[][]> {
  await idle(p);
  const menuBtn = p.getByRole('button', { name: 'メニュー', exact: true });
  await menuBtn.click();
  const d = p.getByRole('dialog', { name: 'メニュー' });
  await d.getByRole('button', { name: '設定', exact: true }).click();
  await expect(d.getByRole('heading', { name: '設定', exact: true })).toBeFocused();
  const rows = await d.locator('[data-fid="work-counts"] dl > div').evaluateAll((els) =>
    els.map((el) => [el.querySelector('dt')?.textContent ?? '', el.querySelector('dd')?.textContent ?? '']),
  );
  await d.getByRole('button', { name: '閉じる' }).click();
  await expect(d).toHaveCount(0);
  await expect(menuBtn).toBeFocused();
  return rows;
}

/** 従来モード（今回の候補一覧）の作品数の行。scopeは絞り込み名（なしはnull）。 */
function legacyRows(loaded: number, remaining: number, scope: string | null = null, inScope = 0): string[][] {
  const f = (n: number): string => n.toLocaleString('ja-JP');
  const rows = [
    ['今回の候補一覧（読み込み済み）', `${f(loaded)}作品`],
    ['うち未判断', `${f(remaining)}件`],
  ];
  if (scope) rows.push([`うち選択中の条件（${scope}）で未判断`, `${f(inScope)}件`]);
  return rows;
}

test('shared: 初期の共通キャッシュ確認1回、その後100判断（Undo/フィルター/棚/設定を含む）で追加取得0', async ({
  page,
  context,
}, testInfo) => {
  const sharedBase = String(testInfo.config.metadata['sharedBaseURL'] ?? '');
  test.skip(sharedBase === '', 'MIRU_SHARED_E2E_BASE_URL 未指定のため shared 試験は未実施');
  test.setTimeout(300_000);

  const origin = new URL(sharedBase).origin;
  const body = JSON.stringify(makeTestCatalog(Date.now() - 60_000));
  const net = { catalogFetches: 0, otherLocal: 0, upstream: [] as string[], otherExternal: [] as string[] };
  await context.route(
    () => true,
    async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === origin && url.pathname === '/api/catalog') {
        net.catalogFetches++;
        await route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body });
        return;
      }
      if (url.origin === origin) {
        net.otherLocal++;
        await route.continue();
        return;
      }
      (UPSTREAM_HOST.test(url.hostname) ? net.upstream : net.otherExternal).push(url.host);
      await route.abort('blockedbyclient');
    },
  );

  await page.goto(`${origin}/`);
  await expect(appRoot(page)).toHaveAttribute('data-ready', 'true');
  // 通常（共通）モードのヘッダーは名称＋お知らせ＋設定だけ（開発用の表示なし）。
  await expect(page.getByRole('banner').getByRole('heading', { level: 1 })).toHaveAccessibleName('アトミル');
  await expect(page.getByRole('banner')).not.toContainText('開発用');
  await expect(ticket(page)).toBeVisible();
  await idle(page);
  // 件数は読み込んだ有効な候補から算出（固定値でない）。未判断なので残り＝総数、0作品にならない。
  // 探すTOPには件数を出さず、メニュー→設定で確かめる。
  await expect(page.locator('section.discover .discover-count')).toHaveCount(0);
  await expect(page.locator('section.discover')).not.toContainText(/計[\d,]+作品|残り[\d,]+件/);
  {
    const rows = await workCountRows(page);
    expect(rows).toHaveLength(2);
    const total = Number(rows[0]![1]!.replace(/[^\d]/g, ''));
    expect(rows[0]![0]).toBe('今回の候補一覧（読み込み済み）');
    expect(total).toBeGreaterThan(0);
    expect(total).toBeLessThanOrEqual((JSON.parse(body) as { items: unknown[] }).items.length);
    expect(rows[1]).toEqual(['うち未判断', `${total.toLocaleString('ja-JP')}件`]);
  }
  // 配信元・更新日時は探す画面に出さない（案内の「配信情報・クレジット」へ移動）。
  await expect(page.locator('section.discover')).not.toContainText('JustWatch');
  await expect.poll(() => net.catalogFetches).toBe(1);
  const initialFetches = net.catalogFetches;

  let saved = 0;
  for (let i = 0; i < 100; i++) {
    if (i === 25) await filterRadio(page, '映画').check();
    if (i === 40) await filterRadio(page, 'すべて').check();
    await idle(page);
    if (i === 50 || i === 80) {
      await nav(page).getByRole('button', { name: /^あとで観る/ }).click();
      await expect(page.locator('section.shelf .lead')).toContainText(`${saved}作品`);
      await nav(page).getByRole('button', { name: /^探す/ }).click();
      await idle(page);
    }
    if (i === 60) {
      await page.getByRole('button', { name: 'メニュー', exact: true }).click();
      await expect(page.getByRole('dialog', { name: 'メニュー' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
    }
    const card = ticket(page);
    await expect(card).toBeVisible();
    const title = (await card.getByRole('heading', { level: 3 }).innerText()).trim() || '作品名未登録';
    const save = i % 3 === 0;
    if (i % 4 === 1) {
      await card.focus();
      await page.keyboard.press(save ? 'ArrowRight' : 'ArrowLeft');
    } else {
      await page.getByRole('button', { name: save ? /^あとで観る: / : /^スキップ: / }).click();
    }
    await idle(page);
    await expect(statusLine(page)).toHaveText(save ? `『${title}』をあとで観るに保存しました` : `『${title}』をスキップしました`);
    if (save) saved++;
    if (i === 10 || i === 70) {
      await clickBack(page);
      await idle(page);
      await expect(statusLine(page)).toHaveText('前の作品に戻りました');
      await expect(ticket(page).getByRole('heading', { level: 3 })).toHaveText(title);
      await expect(backButton(page)).toBeDisabled();
      if (save) saved--;
    }
  }

  await testInfo.attach('shared-network.json', {
    contentType: 'application/json',
    body: JSON.stringify({ initialCatalogFetches: initialFetches, ...net }, null, 1),
  });
  expect(net.catalogFetches - initialFetches, '100判断中の/api/catalog追加取得').toBe(0);
  expect(net.upstream, 'TMDB/JustWatch上流への送信attempt').toEqual([]);
  expect(net.otherExternal, '自サイト以外への送信attempt').toEqual([]);
});

test('shared: 残り21→20で POST /api/refill を1回だけ送り、互換.r1で21→65作品に増え、表示中の作品とUndoを保つ', async ({
  page,
  context,
}, testInfo) => {
  const sharedBase = String(testInfo.config.metadata['sharedBaseURL'] ?? '');
  test.skip(sharedBase === '', 'MIRU_SHARED_E2E_BASE_URL 未指定のため shared 試験は未実施');
  test.setTimeout(120_000);

  const origin = new URL(sharedBase).origin;
  const full = makeTestCatalog(Date.now() - 60_000);
  const baseVersion = `jp-${full.jobDateJst}-${'0123456789abcdef'.repeat(2)}`;
  const initial: Catalog = { ...full, version: baseVersion, items: full.items.slice(0, 21) };
  const revised: Catalog = { ...full, version: `${baseVersion}.r1`, items: full.items.slice(0, 65) };
  expect(initial.items).toHaveLength(21);
  expect(revised.items).toHaveLength(65);

  const refills: Array<{ method: string; version: string | undefined; filter: string | undefined }> = [];
  const external: string[] = [];
  await context.route(
    () => true,
    async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin === origin && url.pathname === '/api/catalog') {
        await route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(initial) });
        return;
      }
      if (url.origin === origin && url.pathname === '/api/refill') {
        const headers = await req.allHeaders();
        refills.push({ method: req.method(), version: headers['x-catalog-version'], filter: headers['x-catalog-filter'] });
        await route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(revised) });
        return;
      }
      if (url.origin === origin) {
        await route.continue();
        return;
      }
      external.push(url.host);
      await route.abort('blockedbyclient');
    },
  );

  await page.goto(`${origin}/`);
  await expect(appRoot(page)).toHaveAttribute('data-ready', 'true');
  await expect(ticket(page)).toBeVisible();
  await idle(page);
  expect(await workCountRows(page)).toEqual(legacyRows(21, 21));
  // 残り21（閾値20より多い）では送らない。
  await page.waitForTimeout(500);
  expect(refills, '残り21での追加取得').toHaveLength(0);

  const firstTitle = (await ticket(page).getByRole('heading', { level: 3 }).innerText()).trim() || '作品名未登録';
  await page.getByRole('button', { name: /^スキップ: / }).click();
  await idle(page);
  await expect(statusLine(page)).toHaveText(`『${firstTitle}』をスキップしました`);
  const current = (await ticket(page).getByRole('heading', { level: 3 }).innerText()).trim();

  // 残り20で1回だけ。版・種類のheader付きPOST。
  await expect.poll(() => refills.length).toBe(1);
  expect(refills[0]).toEqual({ method: 'POST', version: baseVersion, filter: 'all' });
  await idle(page);
  await expect.poll(() => workCountRows(page)).toEqual(legacyRows(65, 64));
  // 追加成功は件数の更新だけで伝え、メッセージも表示領域も出さない。
  const refillStatus = page.locator('section.discover .refill-status');
  await expect(refillStatus).toHaveText('');
  await expect(refillStatus).toBeHidden();
  await expect(page.getByText(/候補を[\d,]+作品追加しました/)).toHaveCount(0);
  // 追加後も表示中の作品は変わらない。
  await expect(ticket(page).getByRole('heading', { level: 3 })).toHaveText(current);
  await page.waitForTimeout(500);
  expect(refills, '追加後の再送').toHaveLength(1);

  // 追加後もUndoで直前の判断を取り消せる。
  await expect(backButton(page)).toBeEnabled();
  await clickBack(page);
  await idle(page);
  await expect(statusLine(page)).toHaveText('前の作品に戻りました');
  await expect(ticket(page).getByRole('heading', { level: 3 })).toHaveText(firstTitle);
  expect(await workCountRows(page)).toEqual(legacyRows(65, 65));
  expect(refills).toHaveLength(1);
  expect(external).toEqual([]);
});

test('shared: ジャンルのみ・種類との積・解除で件数と札が一致し、ジャンル選択では追加取得しない（360x800で操作帯と重ならない）', async ({
  page,
  context,
}, testInfo) => {
  const sharedBase = String(testInfo.config.metadata['sharedBaseURL'] ?? '');
  test.skip(sharedBase === '', 'MIRU_SHARED_E2E_BASE_URL 未指定のため shared 試験は未実施');
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 360, height: 800 });

  const origin = new URL(sharedBase).origin;
  const catalog = makeTestCatalog(Date.now() - 60_000);
  const genre = 'コメディ';
  const byKey = new Map(catalog.items.map((w) => [w.key, w]));
  const valid = buildQueue({ orderKeys: catalog.items.map((w) => w.key), works: byKey, filter: 'all', decidedKeys: new Set() });
  const genreOnly = valid.filter((k) => matchesGenre(byKey.get(k)?.genreIds, genre)).length;
  const movieGenre = valid.filter((k) => k.startsWith('movie:') && matchesGenre(byKey.get(k)?.genreIds, genre)).length;
  expect(genreOnly).toBeGreaterThan(0);
  expect(movieGenre).toBeGreaterThan(0);

  const refills: string[] = [];
  await context.route(
    () => true,
    async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === origin && url.pathname === '/api/catalog') {
        await route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(catalog) });
        return;
      }
      if (url.origin === origin && url.pathname === '/api/refill') {
        refills.push(route.request().method());
        await route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(catalog) });
        return;
      }
      if (url.origin === origin) {
        await route.continue();
        return;
      }
      await route.abort('blockedbyclient');
    },
  );

  await page.goto(`${origin}/`);
  await expect(appRoot(page)).toHaveAttribute('data-ready', 'true');
  await expect(ticket(page)).toBeVisible();
  await idle(page);
  const select = page.getByRole('combobox', { name: 'ジャンル', exact: true });
  const tags = ticket(page).locator('.poster-genre');

  // 未選択の見える表示は「ジャンル」、選択時はジャンル名（ネイティブselectを透明に重ねる）。
  const genreDisplay = page.locator('section.discover .genre-display');
  await expect(genreDisplay).toHaveText('ジャンル');
  // ジャンルのみ：探すTOPには件数を出さず、設定の作品数で全体の未判断と条件の未判断を別行に出す。
  await select.selectOption(genre);
  await idle(page);
  await expect(genreDisplay).toHaveText(genre);
  await expect(page.locator('section.discover .discover-count')).toHaveCount(0);
  expect(await workCountRows(page)).toEqual(legacyRows(valid.length, valid.length, genre, genreOnly));
  // 設定を閉じてもジャンル選択は保たれる。
  await expect(genreDisplay).toHaveText(genre);
  await expect(tags.first()).toHaveText(genre);
  expect(await tags.count()).toBeLessThanOrEqual(2);

  // 360x800：空の自動追加状態行は場所を取らず、チケット下端が操作帯の上端を越えない。横はみ出しなし。
  await expect(page.locator('.refill-status')).toBeHidden();
  {
    // チケットの入場アニメーション中に測らない：有限アニメーションの終了を待ち、さらに位置が2フレーム連続で一致するまで待つ（上限あり）。
    await ticket(page).evaluate(async (el) => {
      const finite = el
        .getAnimations({ subtree: true })
        .filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime ?? Infinity));
      await Promise.race([
        Promise.all(finite.map((a) => a.finished.catch(() => undefined))),
        new Promise((r) => setTimeout(r, 3_000)),
      ]);
    });
    await expect
      .poll(
        () =>
          ticket(page).evaluate(
            (el) =>
              new Promise<boolean>((resolve) => {
                const a = el.getBoundingClientRect();
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => {
                    const b = el.getBoundingClientRect();
                    resolve(a.top === b.top && a.bottom === b.bottom && a.left === b.left && a.right === b.right);
                  }),
                );
              }),
          ),
        { message: 'チケット位置の静止', timeout: 3_000 },
      )
      .toBe(true);
    const card = await ticket(page).boundingBox();
    const dock = await page.locator('.dock').boundingBox();
    expect(card!.y + card!.height, 'チケット下端<=操作帯上端').toBeLessThanOrEqual(dock!.y);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), '横はみ出し').toBe(true);
    // 自動の匿名公開の告知: カードの上に1行（約1rem）で見え、カードに重ならない（操作ボタンが隠れるスマホでも見える）。
    const notice = page.locator('section.discover [data-fid="timeline-notice"]');
    await expect(notice).toBeVisible();
    await expect(notice).toContainText('匿名');
    await expect(notice).toContainText('タイムラインに公開');
    await expect(notice).not.toContainText('7日');
    const nb = (await notice.boundingBox())!;
    expect(nb.height, '告知は1行').toBeLessThanOrEqual(20);
    expect(nb.y + nb.height, '告知はカードより上').toBeLessThanOrEqual(card!.y);
  }

  // 種類との積。
  await filterRadio(page, '映画').check();
  await idle(page);
  expect(await workCountRows(page)).toEqual(legacyRows(valid.length, valid.length, `映画・${genre}`, movieGenre));
  await expect(tags.first()).toHaveText(genre);

  // 解除すると種類だけの表記に戻る。
  await select.selectOption({ label: 'ジャンル指定なし' });
  await idle(page);
  await expect(genreDisplay).toHaveText('ジャンル');
  {
    const rows = await workCountRows(page);
    expect(rows.slice(0, 2)).toEqual(legacyRows(valid.length, valid.length));
    expect(rows[2]![0]).toBe('うち選択中の条件（映画）で未判断');
  }
  await filterRadio(page, 'すべて').check();
  await idle(page);
  expect(await workCountRows(page), '絞り込みなしでは条件の行を出さない').toEqual(legacyRows(valid.length, valid.length));

  // ジャンル選択では（絞り込み後の残りが閾値以下でも）自動追加を送らない。
  await page.waitForTimeout(500);
  expect(refills, 'ジャンル選択による追加取得').toEqual([]);
});

// ================================================================ 案内画面（T31）

const JST_MINUTE = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const infoDialog = (p: Page, name: string): Locator => p.getByRole('dialog', { name, exact: true });
const settingsDialog = (p: Page): Locator => p.getByRole('dialog', { name: 'メニュー' });
const infoTitle = (p: Page): Locator => p.locator('#info-title');

/** dialog内が横にはみ出さず、画面の高さに収まり、縦スクロールで末尾（著作権表示）まで届く。 */
async function expectDialogScrollable(dialog: Locator, where: string): Promise<void> {
  const r = await dialog.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    el.scrollTop = el.scrollHeight;
    return {
      fitsWidth: el.scrollWidth <= el.clientWidth + 1,
      top: rect.top,
      bottom: rect.bottom,
      vh: window.innerHeight,
      overflowY: getComputedStyle(el).overflowY,
    };
  });
  expect(r.fitsWidth, `${where}: dialog内の横はみ出し`).toBe(true);
  expect(r.top, `${where}: dialog上端`).toBeGreaterThanOrEqual(0);
  expect(r.bottom, `${where}: dialog下端`).toBeLessThanOrEqual(r.vh);
  expect(['auto', 'scroll'], `${where}: 縦スクロール`).toContain(r.overflowY);
  await expect(dialog.locator('.copyright'), `${where}: 末尾の著作権表示`).toBeInViewport();
  await expect(dialog.locator('.copyright')).toHaveText(/^© 2026 アトミル（第三者の.*権利は各権利者に帰属します）$/);
  expect(await dialog.page().evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${where}: 横はみ出し`).toBe(true);
}

test('shared: ヘッダーはアトミル＋お知らせ＋メニューの1行、案内4画面（戻る/閉じる/Escape/focus/縦スクロール）とクレジット・TMDBロゴ、探す/詳細に配信元・更新日時なし', async ({
  page,
  context,
}, testInfo) => {
  const sharedBase = String(testInfo.config.metadata['sharedBaseURL'] ?? '');
  test.skip(sharedBase === '', 'MIRU_SHARED_E2E_BASE_URL 未指定のため shared 試験は未実施');
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 360, height: 640 });

  const origin = new URL(sharedBase).origin;
  const catalog = makeTestCatalog(Date.now() - 60_000);
  const fetchedLabel = `${JST_MINUTE.format(Date.parse(catalog.sourceFetchedAt))} JST`;
  const external: string[] = [];
  const logo = { requests: 0, status: 0 };
  await context.route(
    () => true,
    async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === origin && url.pathname === '/api/catalog') {
        await route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(catalog) });
        return;
      }
      if (url.origin === origin && url.pathname === '/api/refill') {
        await route.fulfill({ status: 503, body: '' });
        return;
      }
      if (url.origin === origin) {
        if (/tmdb-attribution.*\.svg$/.test(url.pathname)) {
          logo.requests++;
          const res = await route.fetch();
          logo.status = res.status();
          await route.fulfill({ response: res });
          return;
        }
        await route.continue();
        return;
      }
      external.push(url.host);
      await route.abort('blockedbyclient');
    },
  );

  await page.goto(`${origin}/`);
  await expect(appRoot(page)).toHaveAttribute('data-ready', 'true');
  await expect(ticket(page)).toBeVisible();
  await idle(page);

  // ---- ヘッダー: 360pxで1行（名称とボタンが同じ行、高さが増えない）。開発用・共通キャッシュの表示なし。
  const header = page.getByRole('banner');
  const noticesBtn = header.getByRole('button', { name: 'お知らせ', exact: true });
  const settingsBtn = header.getByRole('button', { name: 'メニュー', exact: true });
  // ロゴ（アトミル）は探すTOPへのボタン。右上は3本線のメニュー（歯車なし）。
  await expect(header.getByRole('button', { name: 'アトミル', exact: true })).toBeVisible();
  await expect(settingsBtn.locator('svg.icon-menu')).toHaveCount(1);
  await expect(header.locator('.icon-gear')).toHaveCount(0);
  // 見出しはテキストの無いロゴ画像（名称はalt）。読み上げ名で確認する。
  await expect(header.getByRole('heading', { level: 1 })).toHaveAccessibleName('アトミル ｜映画・ドラマ・アニメを画像で探す');
  await expect(header.locator('[data-fid="timeline"]')).toHaveAttribute('href', '/timeline');
  await expect(noticesBtn).toBeVisible();
  await expect(settingsBtn).toBeVisible();
  await expect(header).not.toContainText('開発用');
  await expect(header).not.toContainText('共通キャッシュ');
  {
    const hb = (await header.boundingBox())!;
    const h1 = (await header.getByRole('heading', { level: 1 }).boundingBox())!;
    const nb = (await noticesBtn.boundingBox())!;
    const sb = (await settingsBtn.boundingBox())!;
    expect(hb.height, 'ヘッダーの高さ（1行）').toBeLessThanOrEqual(64);
    expect(Math.abs(nb.y - sb.y), 'お知らせとメニューが同じ行').toBeLessThan(2);
    expect(h1.y + h1.height, '名称がボタンと同じ行').toBeLessThanOrEqual(nb.y + nb.height + 1);
    expect(sb.x + sb.width, 'メニューが画面内').toBeLessThanOrEqual(360);
  }

  // ---- 探す: 配信元・更新日時・遅れの文言を出さない。
  // 架空カードの本文に左右されないよう、カード以外の部分だけを見る。
  {
    const outside = await page.locator('section.discover').evaluate((el) => {
      const copy = el.cloneNode(true) as HTMLElement;
      copy.querySelector('.card-wrap')?.remove();
      return copy.textContent ?? '';
    });
    for (const t of ['JustWatch', '配信情報', '更新 ', '取得 ', '遅れ', '24時間']) expect(outside, `探す: ${t}`).not.toContain(t);
    await expect(page.locator('section.discover .source')).toHaveCount(0);
  }

  // ---- お知らせ: 新着順、Escapeで閉じてお知らせボタンへfocus。
  await noticesBtn.click();
  const notices = infoDialog(page, 'お知らせ');
  await expect(notices).toBeVisible();
  await expect(infoTitle(page)).toBeFocused();
  const items = notices.locator('.notice');
  // お知らせは「タイムライン」「アクセス解析」「予告編の自動再生」「リリースしました」の4件（新しい順、同日は予告編が先）。
  await expect(items).toHaveCount(4);
  await expect(items.locator('.notice-title')).toHaveText(['「みんなのタイムライン」を始めました', 'アクセス解析（Google Analytics）を追加しました', '予告編の自動再生を追加しました', 'アトミルをリリースしました']);
  await expect(items.nth(0).locator('time')).toHaveAttribute('datetime', '2026-12-23');
  await expect(items.nth(1).locator('time')).toHaveAttribute('datetime', '2026-12-21');
  for (let i = 2; i < 4; i++) {
    await expect(items.nth(i).locator('time')).toHaveAttribute('datetime', '2026-12-20');
    await expect(items.nth(i).locator('.notice-date')).toHaveText('2026/12/20');
  }
  const trailerNotice = items.nth(2);
  for (const t of [
    '一部の作品では、カードを表示して3秒後にYouTubeの予告編を音声なしで自動再生します。',
    '初期設定ではオン',
    '右上のメニュー',
    '「Wi-Fi接続時のみ」「オフ」に変更できます。',
    'YouTube（Google）へ通信',
    '利用規約とプライバシーポリシーを更新しました',
    'メニューで「オフ」を選んでください',
  ]) {
    await expect(trailerNotice).toContainText(t);
  }
  await expect(items.nth(3)).toContainText('スワイプ');
  await expect(items.nth(3)).toContainText('ブラウザー内だけに保存');
  // 最初のページには「戻る」を出さない（閉じるだけ）。
  await expect(notices.getByRole('button', { name: /戻る$/ })).toBeHidden();
  await expectDialogScrollable(notices, 'お知らせ');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(noticesBtn).toBeFocused();

  // ---- お知らせ→プライバシーポリシー→戻る（Escape）→閉じる。
  await noticesBtn.click();
  await notices.getByRole('button', { name: 'プライバシーポリシー', exact: true }).click();
  const privacy = infoDialog(page, 'プライバシーポリシー');
  await expect(privacy).toBeVisible();
  await expect(infoTitle(page)).toBeFocused();
  await expect(privacy.locator('.policy-date')).toContainText('2026/12/20');
  await expect(privacy).not.toContainText(/ドラフト|草案|プレビュー版/);
  await expect(privacy.locator('.draft-badge')).toHaveCount(0);
  await expect(privacy.locator('[data-fid="contact"]')).toHaveAttribute('href', 'https://x.com/tsukuda_ryo');
  for (const t of ['IndexedDB', 'バックアップ', 'ログイン', '広告', '同一オリジン', '版', '種類', 'IPアドレス', 'image.tmdb.org', '各配信サービス', 'お知らせで告知']) {
    await expect(privacy).toContainText(t);
  }
  await expectDialogScrollable(privacy, 'プライバシーポリシー');
  await expect(privacy.getByRole('button', { name: '← お知らせに戻る' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(infoDialog(page, 'お知らせ')).toBeVisible();
  await expect(infoTitle(page)).toBeFocused();
  await notices.getByRole('button', { name: '利用規約', exact: true }).click();
  const terms = infoDialog(page, '利用規約');
  await expect(terms).toBeVisible();
  await terms.getByRole('button', { name: '← お知らせに戻る' }).click();
  await expect(infoDialog(page, 'お知らせ')).toBeVisible();
  await notices.getByRole('button', { name: '閉じる', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(noticesBtn).toBeFocused();

  // ---- メニュー→配信情報・クレジット: 実際の最新版取得時刻（JST）と鮮度、提供元、TMDBロゴ（同梱・CSP self）と文言。
  await settingsBtn.click();
  const settings = settingsDialog(page);
  await expect(settings).toBeVisible();
  await expect(settings).not.toContainText('予定');
  await expect(settings).not.toContainText('開発段階');
  // メニューは項目一覧（データ管理・案内・問い合わせ）。データ操作は「データ管理」画面にだけある。
  await expect(settings.getByRole('button', { name: '設定', exact: true })).toBeVisible();
  await expect(settings.getByRole('button', { name: 'データ管理', exact: true })).toBeVisible();
  // 表示設定はメニュー一覧ではなく「設定」画面にだけ置く。
  await expect(settings.getByRole('checkbox', { name: 'ポスターをゆっくり拡大する' })).toBeHidden();
  await expect(settings.getByRole('combobox', { name: 'YouTube予告編の自動再生' })).toBeHidden();
  await expect(settings.locator('[data-fid="contact"]')).toBeVisible();
  await expect(settings.getByRole('button', { name: 'JSONに書き出す' })).toBeHidden();
  const creditsLink = settings.getByRole('button', { name: '配信情報・クレジット', exact: true });
  await creditsLink.click();
  const credits = infoDialog(page, '配信情報・クレジット');
  await expect(credits).toBeVisible();
  await expect(infoTitle(page)).toBeFocused();
  // 長期DBは使えない（/api/libraryを用意していない）ため予備の一覧。作成日時と配信情報の取得日時・経過を区別して出す。
  await expect(credits.locator('[data-fid="fallback-prepared"]')).toHaveText(
    `予備の一覧の作成日時 ${JST_MINUTE.format(Date.parse(catalog.publishPreparedAt))} JST`,
  );
  await expect(credits.locator('.source-time')).toHaveText(`予備の一覧の配信情報の取得日時 ${fetchedLabel}`);
  await expect(credits.locator('.source-freshness')).toHaveText('取得から1時間以内 · 取得から24時間以内です');
  await expect(credits.locator('[data-fid="fallback-note"]')).toContainText('予備の一覧から候補を表示しています');
  await expect(credits).not.toContainText('この端末で候補を読み込んだ日時');
  await expect(credits).toContainText('配信情報JustWatch（TMDB経由）');
  await expect(credits).toContainText('作品情報・作品画像・評価TMDB');
  const notice = credits.getByText('This product uses the TMDB API but is not endorsed or certified by TMDB.', { exact: true });
  await expect(notice).toBeVisible();
  const logoImg = credits.getByRole('img', { name: 'TMDB' });
  await expect(logoImg).toBeVisible();
  {
    const r = await logoImg.evaluate(async (el) => {
      const img = el as HTMLImageElement;
      if (!img.complete) await new Promise((res) => img.addEventListener('load', res, { once: true }));
      const rect = img.getBoundingClientRect();
      return { src: img.currentSrc || img.src, natural: img.naturalWidth, h: rect.height, w: rect.width };
    });
    expect(r.src.startsWith(`${origin}/`), 'ロゴは同一オリジンの別ファイル（data:でない）').toBe(true);
    expect(r.natural, 'ロゴが実際に読み込まれている（CSP self）').toBeGreaterThan(0);
    expect(r.h, 'ロゴは小さく').toBeLessThanOrEqual(16);
    expect(r.w).toBeGreaterThan(0);
  }
  expect(logo.requests, 'ロゴの取得').toBeGreaterThanOrEqual(1);
  expect(logo.status, 'ロゴの応答').toBe(200);
  // 外部リンクは新しいタブ・noopener noreferrer・https。
  for (const a of await credits.locator('a[href]').all()) {
    await expect(a).toHaveAttribute('target', '_blank');
    await expect(a).toHaveAttribute('rel', /\bnoopener\b/);
    await expect(a).toHaveAttribute('rel', /\bnoreferrer\b/);
    await expect(a).toHaveAttribute('href', /^https:\/\//);
  }
  await expectDialogScrollable(credits, '配信情報・クレジット');
  // メニューから開いた最初のページ: Escapeでメニューへ戻り、開いたボタンへfocus。
  await expect(credits.getByRole('button', { name: '← メニューに戻る' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(credits).toHaveCount(0);
  await expect(settings).toBeVisible();
  await expect(creditsLink).toBeFocused();

  // ---- メニュー→利用規約: 「← メニューに戻る」でメニューへ、もう一度開いて「閉じる」でメニューごと閉じ、メニューボタンへfocus。
  const termsLink = settings.getByRole('button', { name: '利用規約', exact: true });
  await termsLink.click();
  await expect(terms).toBeVisible();
  await expect(terms.locator('.policy-date')).toContainText('2026/12/20');
  await expect(terms).not.toContainText(/ドラフト|草案|プレビュー版/);
  await expect(terms.locator('.draft-badge')).toHaveCount(0);
  await expect(terms.locator('[data-fid="contact"]')).toHaveAttribute('target', '_blank');
  for (const t of ['非公式', '非商用', 'Netflix・Prime Video・U-NEXT・Hulu・ABEMA', '候補', '各配信サービスで確認', '独占配信', '配信を保証するものではありません', '保証しません', '自動化された手段', '転載', 'お知らせで告知', '© 2026 アトミル']) {
    await expect(terms).toContainText(t);
  }
  await expectDialogScrollable(terms, '利用規約');
  await terms.getByRole('button', { name: '← メニューに戻る' }).click();
  await expect(terms).toHaveCount(0);
  await expect(termsLink).toBeFocused();
  await settings.getByRole('button', { name: 'お知らせ', exact: true }).click();
  await expect(infoDialog(page, 'お知らせ')).toBeVisible();
  await infoDialog(page, 'お知らせ').getByRole('button', { name: '閉じる', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(settingsBtn).toBeFocused();

  // ---- あとで観るの一覧はカード下のNetflix/外す行なし（右上×のみ）。詳細にも配信元・取得日時・記録更新日を出さない。
  await page.getByRole('button', { name: /^あとで観る: / }).click();
  await idle(page);
  await nav(page).getByRole('button', { name: /^あとで観る/ }).click();
  await expect(page.locator('section.shelf .netflix-link')).toHaveCount(0);
  await expect(page.locator('.shelf-item').first()).toBeVisible();
  expect(await page.locator('section.shelf').getByRole('button', { name: /^あとで観るから外す: / }).count()).toBe(
    await page.locator('.shelf-item').count(),
  );
  await expect(page.locator('section.shelf')).not.toContainText('棚');
  await page.locator('.shelf-item').first().click();
  const detail = page.locator('section.detail');
  await expect(detail).toBeVisible();
  {
    const outside = await detail.evaluate((el) => {
      const copy = el.cloneNode(true) as HTMLElement;
      copy.querySelector('.overview')?.remove();
      return copy.textContent ?? '';
    });
    for (const t of ['JustWatch', '配信情報', '取得 ', '記録更新日', '棚']) expect(outside, `詳細: ${t}`).not.toContain(t);
  }
  await expect(page.locator('a[href="/setup"]')).toHaveCount(0);
  expect(external, '外部への送信attempt').toEqual([]);
});

test('shared: 準備中(503)と候補追加401でも、一般画面に/setup・トークン・PC設定の案内を出さない', async ({ page, context }, testInfo) => {
  const sharedBase = String(testInfo.config.metadata['sharedBaseURL'] ?? '');
  test.skip(sharedBase === '', 'MIRU_SHARED_E2E_BASE_URL 未指定のため shared 試験は未実施');
  test.setTimeout(120_000);

  const origin = new URL(sharedBase).origin;
  const full = makeTestCatalog(Date.now() - 60_000);
  const initial: Catalog = { ...full, version: `jp-${full.jobDateJst}-${'0123456789abcdef'.repeat(2)}`, items: full.items.slice(0, 21) };
  let catalogStatus = 503;
  const refills: number[] = [];
  await context.route(
    () => true,
    async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === origin && url.pathname === '/api/catalog') {
        if (catalogStatus === 503) await route.fulfill({ status: 503, contentType: 'application/json; charset=utf-8', body: '{}' });
        else await route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(initial) });
        return;
      }
      if (url.origin === origin && url.pathname === '/api/refill') {
        refills.push(401);
        await route.fulfill({ status: 401, contentType: 'application/json; charset=utf-8', body: '{}' });
        return;
      }
      if (url.origin === origin) {
        await route.continue();
        return;
      }
      await route.abort('blockedbyclient');
    },
  );
  const expectNoSetupGuide = async (where: string): Promise<void> => {
    await expect(page.locator('a[href*="setup"]'), `${where}: /setupへのリンク`).toHaveCount(0);
    const text = await appRoot(page).innerText();
    for (const t of ['/setup', '設定ページ', 'トークン', 'PCで', '401']) expect(text, `${where}: ${t}`).not.toContain(t);
  };

  // 有効な候補が無く503: 自然な案内と再読み込み・あとで観るだけ。
  await page.goto(`${origin}/`);
  await expect(appRoot(page)).toHaveAttribute('data-ready', 'true');
  await idle(page);
  const panel = page.locator('section.discover .state-panel');
  await expect(panel.getByRole('heading', { name: '候補を準備しています' })).toBeVisible();
  await expect(panel.getByRole('button', { name: '再読み込み' })).toBeVisible();
  await expectNoSetupGuide('準備中');

  // 候補が届いた後、残り20で送った追加取得が401: 「今は使えない」とだけ伝える。
  catalogStatus = 200;
  await page.reload();
  await expect(appRoot(page)).toHaveAttribute('data-ready', 'true');
  await expect(ticket(page)).toBeVisible();
  await idle(page);
  await page.getByRole('button', { name: /^スキップ: / }).click();
  await idle(page);
  await expect.poll(() => refills.length).toBe(1);
  await expect(page.locator('.refill-status')).toHaveText('候補の追加は現在利用できません');
  await expectNoSetupGuide('追加401');
});

test('shared: 現在カードの題名直上右寄せにTMDB作品詳細リンク（新規タブ・44px・カード内）、リンクからは判断せず周辺は従来どおりスワイプ', async ({
  page,
  context,
}, testInfo) => {
  const sharedBase = String(testInfo.config.metadata['sharedBaseURL'] ?? '');
  test.skip(sharedBase === '', 'MIRU_SHARED_E2E_BASE_URL 未指定のため shared 試験は未実施');
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 360, height: 800 });
  const origin = new URL(sharedBase).origin;
  const body = JSON.stringify(makeTestCatalog(Date.now() - 60_000));
  const TMDB_DETAIL = /^https:\/\/www\.themoviedb\.org\/(movie|tv)\/\d+$/;
  const tmdbStubbed: string[] = [];
  const externalAborted: string[] = [];
  await context.route(
    () => true,
    async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin === origin && url.pathname === '/api/catalog') {
        await route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body });
        return;
      }
      if (url.origin === origin) {
        await route.continue();
        return;
      }
      // 新規タブのTMDB詳細ページ（document）のみローカルの空HTMLで応答し、実通信はしない。
      if (req.resourceType() === 'document' && TMDB_DETAIL.test(req.url())) {
        tmdbStubbed.push(req.url());
        await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<!doctype html><title></title>' });
        return;
      }
      externalAborted.push(req.url());
      await route.abort('blockedbyclient');
    },
  );
  await page.goto(`${origin}/`);
  await expect(appRoot(page)).toHaveAttribute('data-ready', 'true');
  await expect(ticket(page)).toBeVisible();
  await idle(page);

  const card = ticket(page);
  const title = card.locator('.card-title');
  const link = card.locator('a.card-tmdb-link');
  const firstTitle = (await title.textContent()) ?? '';
  await expect(link).toHaveCount(1);
  await expect(page.locator('.ticket-peek .card-tmdb-link')).toHaveCount(0);
  await expect(link).toHaveAttribute('href', TMDB_DETAIL);
  const href = (await link.getAttribute('href')) ?? '';
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(link).toHaveAccessibleName(`「${firstTitle}」の作品情報をTMDBで開く（新しいタブ）`);
  await expect(link).toHaveAttribute('title', `「${firstTitle}」の作品情報をTMDBで開く（新しいタブ）`);
  // 文字・ロゴ画像は無く、白いフィルムの自作SVGだけ。
  await expect(link.locator('img')).toHaveCount(0);
  await expect(link.locator('svg.card-tmdb-icon')).toHaveCount(1);
  expect(((await link.textContent()) ?? '').trim()).toBe('');

  // 初回案内（実カードのtranslate/rotate）の終了とフォント読み込みを待ってから計測する。変形中の矩形は寸法判定に使わない。
  await expect(page.locator('.first-hint')).toHaveCount(0, { timeout: 15_000 });
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  expect(await card.evaluate((el) => getComputedStyle(el).rotate)).toMatch(/^(none|0deg)$/);

  const geom = async () => {
    const [c, l, t, svg] = await Promise.all([card.boundingBox(), link.boundingBox(), title.boundingBox(), link.locator('svg').boundingBox()]);
    if (!c || !l || !t || !svg) throw new Error('not visible');
    return { c, l, t, svg };
  };
  const { c, l, t, svg } = await geom();
  // 46pxの丸（白い細枠・半透明の黒）。
  expect(Math.abs(l.width - 46)).toBeLessThan(1);
  expect(Math.abs(l.height - 46)).toBeLessThan(1);
  const look = await link.evaluate((el) => {
    const s = getComputedStyle(el);
    // 指定値1.5pxは単体テストで保持。ブラウザでは実機のCSSピクセル丸め（DPR=1 Chromeでは1px等）に合わせるため、
    // 同一環境・同一文書で同じ1.5px指定の一時要素を測定し、その計算値と比較する。
    const probe = document.createElement('div');
    probe.style.cssText = 'position:absolute;visibility:hidden;border:1.5px solid rgba(255,255,255,0.9);';
    el.parentElement!.appendChild(probe);
    const expectedBorder = getComputedStyle(probe).borderTopWidth;
    probe.remove();
    return {
      radius: s.borderTopLeftRadius,
      border: s.borderTopWidth,
      expectedBorder,
      borderStyle: s.borderTopStyle,
      borderColor: s.borderTopColor,
      bg: s.backgroundColor,
    };
  });
  expect(look.radius).toBe('50%');
  // 回帰: 細枠は1.5px指定の丸め結果と一致し、消えず（>0）太くもならない（<=1.5px）。
  expect(look.border).toBe(look.expectedBorder);
  expect(parseFloat(look.border)).toBeGreaterThan(0);
  expect(parseFloat(look.border)).toBeLessThanOrEqual(1.5);
  expect(look.borderStyle).toBe('solid');
  expect(look.borderColor).toBe('rgba(255, 255, 255, 0.9)');
  expect(look.bg).toBe('rgba(0, 0, 0, 0.45)');
  // アイコンは丸の中央。
  expect(Math.abs(svg.x + svg.width / 2 - (l.x + l.width / 2))).toBeLessThan(1);
  expect(Math.abs(svg.y + svg.height / 2 - (l.y + l.height / 2))).toBeLessThan(1);
  // カード内・題名の直上・右端寄せ。
  expect(l.x).toBeGreaterThanOrEqual(c.x);
  expect(l.x + l.width).toBeLessThanOrEqual(c.x + c.width + 0.5);
  expect(l.y + l.height).toBeLessThanOrEqual(t.y + 1); // 題名の直上
  expect(l.y + l.height).toBeGreaterThan(t.y - 24);
  expect(c.x + c.width - (l.x + l.width)).toBeLessThanOrEqual(24); // 右端寄せ（本文の余白16px）

  // リンクからの横ドラッグは判断しない（色も付かない）。
  const lx = l.x + l.width / 2;
  const ly = l.y + l.height / 2;
  await page.mouse.move(lx, ly);
  await page.mouse.down();
  await page.mouse.move(lx - c.width * 0.6, ly, { steps: 8 });
  await expect(card).not.toHaveAttribute('data-lean', /.+/);
  await page.mouse.up();
  await idle(page);
  await expect(title).toHaveText(firstTitle);

  // タップは新規タブを開くだけ。判断・あらすじ展開は起きない。
  const popup = context.waitForEvent('page');
  await link.click();
  const tab = await popup;
  // 遷移完了を待ち、元リンクと完全一致（chrome-error://chromewebdata/ ではない）。
  await tab.waitForURL((u) => u.href === href);
  expect(tab.url()).toBe(href);
  expect(tab.url()).not.toMatch(/^chrome-error:/);
  // 回帰: TMDB詳細documentはスタブ応答の1件のみ、他の外部通信はTMDB詳細を含め一切通さない。
  expect(tmdbStubbed).toEqual([href]);
  expect(externalAborted.filter((u) => TMDB_DETAIL.test(u))).toEqual([]);
  await tab.close();
  await idle(page);
  await expect(title).toHaveText(firstTitle);
  await expect(card.locator('.ticket-body')).not.toHaveClass(/expanded/);

  // リンク横の行の余白からは従来どおりスワイプで判断できる。
  const sx = Math.max(c.x + 24, l.x - 24);
  await page.mouse.move(sx, ly);
  await page.mouse.down();
  await page.mouse.move(sx + c.width * 0.5, ly, { steps: 8 });
  await page.mouse.up();
  await idle(page);
  await expect(statusLine(page)).toHaveText(`『${firstTitle}』をあとで観るに保存しました`);
  await expect(ticket(page).locator('a.card-tmdb-link')).toHaveCount(1);
});
