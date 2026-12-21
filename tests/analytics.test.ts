// Google Analytics（日本は初期設定オン・他は許可制・本番トップだけ・ページ表示1回＋標準の自動計測）の回帰テスト。実際の通信はしない（DOMは最小の代用品）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import analyticsSource from '../src/analytics.ts?raw';
import infoSource from '../src/ui/info.ts?raw';
import mainSource from '../src/main.ts?raw';
import settingsSource from '../src/ui/settings.ts?raw';

const KEY = 'atomiru:analytics-consent';
const DISABLE = 'ga-disable-G-B2SXF6V4L5';

class FakeElement extends EventTarget {
  children: FakeElement[] = [];
  parent: FakeElement | null = null;
  style: Record<string, string> = {};
  attrs: Record<string, string> = {};
  className = '';
  text = '';
  offsetHeight = 100;
  [k: string]: unknown;
  constructor(readonly tag: string) {
    super();
  }
  setAttribute(k: string, v: string): void {
    this.attrs[k] = v;
  }
  append(...c: (FakeElement | { text: string })[]): void {
    for (const x of c) {
      if (x instanceof FakeElement) {
        x.parent = this;
        this.children.push(x);
      } else this.text += x.text;
    }
  }
  before(x: FakeElement): void {
    x.parent = this.parent;
    this.parent!.children.unshift(x);
  }
  remove(): void {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }
  set textContent(v: string) {
    this.text = v;
  }
  get textContent(): string {
    return this.text + this.children.map((c) => c.textContent).join('');
  }
  all(tag: string): FakeElement[] {
    return this.children.flatMap((c) => [...(c.tag === tag ? [c] : []), ...c.all(tag)]);
  }
}

interface Env {
  mod: typeof import('../src/analytics');
  win: EventTarget & Record<string, unknown>;
  body: FakeElement;
  head: FakeElement;
  app: FakeElement;
  map: Map<string, string>;
  cookies: string[];
  reload: ReturnType<typeof vi.fn>;
  fetch: ReturnType<typeof vi.fn>;
}

interface Options {
  saved?: string;
  origin?: string;
  pathname?: string;
  production?: boolean;
  storage?: 'ok' | 'readonly' | 'throws' | 'none';
  /** 国の判定APIの代用品。既定は日本以外。 */
  region?: (url: string, init: RequestInit) => Promise<unknown>;
}

const reply = (body: unknown, ok = true) => async (): Promise<unknown> => ({ ok, json: async () => body });
const JP = reply({ jp: true });

async function boot(o: Options = {}): Promise<Env> {
  const map = new Map<string, string>(o.saved ? [[KEY, o.saved]] : []);
  const kind = o.storage ?? 'ok';
  const fail = (): never => {
    throw new Error('denied');
  };
  const storage = {
    getItem: (k: string) => (kind === 'throws' ? fail() : (map.get(k) ?? null)),
    setItem: (k: string, v: string) => (kind === 'ok' ? void map.set(k, v) : fail()),
    removeItem: (k: string) => void map.delete(k),
  };
  const body = new FakeElement('body');
  const head = new FakeElement('head');
  const app = new FakeElement('div');
  body.append(app);
  const cookies: string[] = [];
  const doc = {
    head,
    referrer: 'https://example.com/?q=secret',
    createElement: (t: string) => new FakeElement(t),
    createTextNode: (text: string) => ({ text }),
    querySelector: () => app,
    set cookie(v: string) {
      cookies.push(v);
    },
  };
  const win = new EventTarget() as Env['win'];
  const reload = vi.fn();
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('localStorage', kind === 'none' ? undefined : storage);
  vi.stubGlobal('location', {
    origin: o.origin ?? 'https://atomiru.pages.dev',
    pathname: o.pathname ?? '/',
    search: '?q=secret',
    href: 'https://atomiru.pages.dev/?q=secret',
    reload,
  });
  const fetch = vi.fn(o.region ?? reply({ jp: false }));
  vi.stubGlobal('fetch', fetch);
  vi.resetModules();
  const mod = await import('../src/analytics');
  mod.initAnalytics(o.production ?? true);
  await vi.advanceTimersByTimeAsync(0);
  return { mod, win, body, head, app, map, cookies, reload, fetch };
}

const banner = (e: Env): FakeElement | undefined => e.body.children.find((c) => c.attrs['data-fid'] === 'analytics-consent');
const button = (e: Env, label: string): FakeElement => banner(e)!.all('button').find((b) => b.textContent === label)!;
const click = (el: FakeElement): boolean => el.dispatchEvent(new Event('click'));
const commands = (e: Env): unknown[][] => ((e.win['dataLayer'] as ArrayLike<unknown>[] | undefined) ?? []).map((a) => Array.from(a));

function expectSilent(e: Env): void {
  expect(e.head.children).toHaveLength(0);
  expect(e.win['dataLayer']).toBeUndefined();
  expect(e.win['gtag']).toBeUndefined();
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('許可されるまで読み込まない', () => {
  it('日本以外の初回は同意欄だけを出し、スクリプトもgtagも用意しない。ボタンは同じ見た目の2つ', async () => {
    const e = await boot();
    expectSilent(e);
    const text = banner(e)!.textContent;
    expect(text).toContain('利用者数の推移を知るため、Google AnalyticsのCookieを使ってもよいですか？ 設定から変更できます。');
    const [deny, allow] = banner(e)!.all('button');
    expect([deny!.textContent, allow!.textContent]).toEqual(['許可しない', '許可する']);
    expect(deny!.className).toBe(allow!.className);
    expect(deny!.style).toEqual(allow!.style);
    // 画面へ重ねない（操作を妨げない）。
    expect(banner(e)!.style['position']).toBeUndefined();
    expect(e.app.style['minHeight']).toBe('calc(100dvh - 100px)');
  });

  it('拒否すると記憶して閉じ、通信も再読み込みもしない。次回は尋ねない', async () => {
    const e = await boot();
    click(button(e, '許可しない'));
    expect(e.map.get(KEY)).toBe('denied');
    expect(banner(e)).toBeUndefined();
    expect(e.app.style['minHeight']).toBe('');
    expectSilent(e);
    expect(e.reload).not.toHaveBeenCalled();
    const next = await boot({ saved: 'denied' });
    expect(banner(next)).toBeUndefined();
    expectSilent(next);
  });

  it.each([
    ['開発・デモビルド', { production: false }],
    ['プレビュー配備', { origin: 'https://abc123.atomiru.pages.dev' }],
    ['localhost', { origin: 'http://127.0.0.1:4173' }],
    ['ルート以外', { pathname: '/share/movie/1' }],
  ] as const)('対象外（%s）では許可が保存済みでも何もしない', async (_name, o) => {
    const fresh = await boot({ region: JP, ...o });
    expect(fresh.fetch).not.toHaveBeenCalled();
    expectSilent(fresh);
    const e = await boot({ saved: 'granted', ...o });
    expect(banner(e)).toBeUndefined();
    expect(e.mod.analyticsAvailable()).toBe(false);
    expect(e.mod.setAnalyticsConsent('granted')).toBe(false);
    expectSilent(e);
  });

  it.each(['throws', 'none'] as const)('保存領域を読めない（%s）時は尋ねず、設定から許可しても読み込まない', async (storage) => {
    const e = await boot({ storage });
    expect(banner(e)).toBeUndefined();
    expect(e.mod.setAnalyticsConsent('granted')).toBe(false);
    expectSilent(e);
  });

  it('書き込みだけできない時は、許可を押しても読み込まずにその旨を伝える', async () => {
    const e = await boot({ storage: 'readonly' });
    click(button(e, '許可する'));
    expectSilent(e);
    expect(banner(e)!.textContent).toContain('保存できないため');
    click(button(e, '閉じる'));
    expect(banner(e)).toBeUndefined();
  });
});

describe('許可後の送信', () => {
  it('標準gtag.jsをno-referrerで1回だけ読み込み、ページ表示も1回だけ', async () => {
    const e = await boot();
    click(button(e, '許可する'));
    e.mod.setAnalyticsConsent('granted');
    expect(e.map.get(KEY)).toBe('granted');
    expect(banner(e)).toBeUndefined();
    expect(e.head.children).toHaveLength(1);
    const s = e.head.children[0]!;
    expect(s['src']).toBe('https://www.googletagmanager.com/gtag/js?id=G-B2SXF6V4L5');
    expect(s['referrerPolicy']).toBe('no-referrer');
    expect(s['async']).toBe(true);
    // ページ表示はconfigの自動送信1回に任せ、eventで二重に送らない。
    const configs = commands(e).filter((c) => c[0] === 'config');
    expect(configs).toHaveLength(1);
    expect(configs[0]![2]).not.toHaveProperty('send_page_view');
    expect(commands(e).some((c) => c[0] === 'event')).toBe(false);
  });

  it('固定URL・固定タイトル・空の参照元だけを渡し、広告機能を切り、クエリやuser_idを含めない', async () => {
    const e = await boot({ saved: 'granted' });
    const all = commands(e);
    // gtag.jsが解釈できるのはargumentsだけ。
    expect(Object.prototype.toString.call((e.win['dataLayer'] as unknown[])[0])).toBe('[object Arguments]');
    expect(all[0]).toEqual(['consent', 'default', {
      ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied', analytics_storage: 'granted',
    }]);
    const page = { page_location: 'https://atomiru.pages.dev/', page_title: 'アトミル', page_referrer: '' };
    const config = all.find((c) => c[0] === 'config')!;
    expect(config[1]).toBe('G-B2SXF6V4L5');
    expect(config[2]).toMatchObject({ ...page, ignore_referrer: true, allow_google_signals: false, allow_ad_personalization_signals: false });
    expect(JSON.stringify(all)).not.toMatch(/secret|user_id|example\.com/);
    // 参照元はGAの設定で空にするだけで、document.referrer自体は書き換えない。
    expect(document.referrer).toBe('https://example.com/?q=secret');
    expect(analyticsSource).not.toContain('defineProperty');
  });

  it('標準の滞在時間等の計測を妨げない（読み込み後・時間経過・クリックで止めない）', async () => {
    const e = await boot({ saved: 'granted' });
    e.head.children[0]!.dispatchEvent(new Event('load'));
    expect(vi.getTimerCount()).toBe(0);
    for (const type of ['click', 'auxclick']) e.win.dispatchEvent(new Event(type));
    expect(e.win[DISABLE]).toBe(false);
    expect(analyticsSource).not.toMatch(/event_callback|'(aux)?click'/);
  });
});

describe('撤回', () => {
  it('即座にga-disableし、Cookieを消して再読み込みする', async () => {
    const e = await boot({ saved: 'granted' });
    e.reload.mockImplementation(() => expect(e.win[DISABLE]).toBe(true));
    expect(e.mod.setAnalyticsConsent('denied')).toBe(true);
    expect(e.map.get(KEY)).toBe('denied');
    expect(e.reload).toHaveBeenCalledTimes(1);
    for (const name of ['_ga=', '_ga_B2SXF6V4L5=']) {
      expect(e.cookies.some((c) => c.startsWith(name) && c.includes('Max-Age=0'))).toBe(true);
    }
  });

  it('拒否を書けない時も以前の許可を消して止める。再読み込みで計測を再開させない', async () => {
    const e = await boot({ saved: 'granted', storage: 'readonly' });
    expect(e.mod.setAnalyticsConsent('denied')).toBe(false);
    expect(e.map.has(KEY)).toBe(false);
    expect(e.win[DISABLE]).toBe(true);
    expect(e.mod.analyticsState()).toBe('off');
    expect(e.reload).not.toHaveBeenCalled();
  });

  it('別のタブでの撤回・消去でもこのタブを止める', async () => {
    const e = await boot({ saved: 'granted' });
    e.map.set(KEY, 'denied');
    e.win.dispatchEvent(Object.assign(new Event('storage'), { key: KEY }));
    expect(e.win[DISABLE]).toBe(true);
  });
});

const storageEvent = (e: Env, value: string | null, key: string | null = KEY): void => {
  if (value === null) e.map.delete(KEY);
  else e.map.set(KEY, value);
  e.win.dispatchEvent(Object.assign(new Event('storage'), { key }));
};
/** 途中から保存できなくなった保存領域。 */
const breakStorage = (): void => {
  const setItem = (): never => {
    throw new Error('quota');
  };
  vi.stubGlobal('localStorage', { getItem: () => null, setItem, removeItem: () => {} });
};

describe('日本の初期設定オン', () => {
  it('未選択なら同一オリジンで判定し、同意欄なしで1回だけ計測する。選択としては保存せずCookieも消さない', async () => {
    const e = await boot({ region: JP });
    expect(e.fetch).toHaveBeenCalledTimes(1);
    expect(e.fetch.mock.calls[0]![0]).toBe('/api/analytics-region');
    expect(e.fetch.mock.calls[0]![1]).toMatchObject({ cache: 'no-store', credentials: 'omit' });
    expect(banner(e)).toBeUndefined();
    expect(e.head.children).toHaveLength(1);
    expect(commands(e).filter((c) => c[0] === 'config')).toHaveLength(1);
    expect(e.mod.analyticsState()).toBe('auto');
    expect(e.map.size).toBe(0);
    expect(e.cookies).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('日本以外で開き直すと許可制に戻り、残ったCookieを消す', async () => {
    const e = await boot();
    expect(banner(e)).toBeDefined();
    expect(e.cookies.some((c) => c.startsWith('_ga='))).toBe(true);
    expect(e.mod.analyticsState()).toBe('off');
    expectSilent(e);
  });

  it.each(['granted', 'denied'] as const)('保存済みの%sを優先し、国を判定しない', async (saved) => {
    const e = await boot({ saved, region: JP });
    expect(e.fetch).not.toHaveBeenCalled();
    expect(banner(e)).toBeUndefined();
    expect(e.mod.analyticsState()).toBe(saved);
    expect(e.head.children).toHaveLength(saved === 'granted' ? 1 : 0);
  });

  it.each([
    ['通信失敗', () => Promise.reject(new TypeError('network'))],
    ['エラー応答', reply({ jp: true }, false)],
    ['JSONでない', async () => ({ ok: true, json: () => Promise.reject(new SyntaxError()) })],
    ['null', reply(null)],
    ['真偽値以外', reply({ jp: 'true' })],
  ] as [string, NonNullable<Options['region']>][])('判定できない（%s）時は許可制', async (_name, region) => {
    const e = await boot({ region });
    expect(banner(e)).toBeDefined();
    expectSilent(e);
  });

  it('応答がなければ時間切れで許可制にする', async () => {
    const e = await boot({
      region: (_url, init) => new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('abort')))),
    });
    expect(e.mod.analyticsState()).toBe('pending');
    expect(banner(e)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(3000);
    expect(banner(e)).toBeDefined();
    expectSilent(e);
  });

  it.each(['readonly', 'throws', 'none'] as const)('選択を保存できない（%s）環境では判定も計測もしない', async (storage) => {
    const e = await boot({ storage, region: JP });
    expect(e.fetch).not.toHaveBeenCalled();
    expectSilent(e);
  });

  it('設定から停止すると保存・Cookie削除・再読み込みし、再び許可もできる', async () => {
    const e = await boot({ region: JP });
    expect(e.mod.setAnalyticsConsent('denied')).toBe(true);
    expect(e.map.get(KEY)).toBe('denied');
    expect(e.win[DISABLE]).toBe(true);
    expect(e.cookies.some((c) => c.startsWith('_ga=') && c.includes('Max-Age=0'))).toBe(true);
    expect(e.reload).toHaveBeenCalledTimes(1);
    const next = await boot({ saved: 'denied', region: JP });
    expectSilent(next);
    expect(next.mod.setAnalyticsConsent('granted')).toBe(true);
    expect(next.head.children).toHaveLength(1);
    expect(next.mod.analyticsState()).toBe('granted');
  });

  it('計測中に明示的に許可しても二重に読み込まない', async () => {
    const e = await boot({ region: JP });
    expect(e.mod.setAnalyticsConsent('granted')).toBe(true);
    expect(e.head.children).toHaveLength(1);
    expect(commands(e).filter((c) => c[0] === 'config')).toHaveLength(1);
    expect(e.mod.analyticsState()).toBe('granted');
  });

  it.each(['granted', 'denied'] as const)('計測中に保存できなくなったら、%sのどちらを選んでも止める', async (value) => {
    const e = await boot({ region: JP });
    breakStorage();
    expect(e.mod.setAnalyticsConsent(value)).toBe(false);
    expect(e.win[DISABLE]).toBe(true);
    expect(e.mod.analyticsState()).toBe('off');
    expect(e.reload).not.toHaveBeenCalled();
  });

  it.each([
    ['拒否', 'denied', KEY],
    ['全消去', null, null],
  ] as const)('計測中の別タブでの%sで止めて設定へ知らせ、許可し直せば再開する', async (_name, value, key) => {
    const e = await boot({ region: JP });
    const seen: string[] = [];
    e.mod.watchAnalytics(() => seen.push(e.mod.analyticsState()));
    storageEvent(e, value, key);
    expect(e.win[DISABLE]).toBe(true);
    expect(seen).toEqual([value ?? 'off']);
    storageEvent(e, 'granted');
    expect(e.win[DISABLE]).toBe(false);
    expect(e.head.children).toHaveLength(1);
    expect(seen.at(-1)).toBe('granted');
  });
});

describe('国の判定中の競合', () => {
  /** 中断を無視して遅れて「日本」を返す、最も不利な応答。 */
  async function held(): Promise<{ e: Env; finish: () => Promise<void> }> {
    let resolve!: (v: unknown) => void;
    const e = await boot({ region: () => new Promise((r) => (resolve = r)) });
    expect(e.mod.analyticsState()).toBe('pending');
    return {
      e,
      finish: async () => {
        resolve({ ok: true, json: async () => ({ jp: true }) });
        await vi.advanceTimersByTimeAsync(0);
      },
    };
  }

  it('設定で拒否したら、後から日本と分かっても計測しない', async () => {
    const { e, finish } = await held();
    expect(e.mod.setAnalyticsConsent('denied')).toBe(true);
    await finish();
    expectSilent(e);
    expect(banner(e)).toBeUndefined();
    expect(e.mod.analyticsState()).toBe('denied');
  });

  it('拒否を保存できなくても、このページでは計測しない', async () => {
    const { e, finish } = await held();
    breakStorage();
    expect(e.mod.setAnalyticsConsent('denied')).toBe(false);
    await finish();
    expectSilent(e);
  });

  it('設定で許可したら1回だけ読み込む', async () => {
    const { e, finish } = await held();
    e.mod.setAnalyticsConsent('granted');
    await finish();
    expect(e.head.children).toHaveLength(1);
    expect(e.mod.analyticsState()).toBe('granted');
  });

  it('別タブの拒否を優先する（イベントが届く前でも）', async () => {
    const a = await held();
    storageEvent(a.e, 'denied');
    await a.finish();
    expectSilent(a.e);
    const b = await held();
    b.e.map.set(KEY, 'denied');
    await b.finish();
    expectSilent(b.e);
    expect(banner(b.e)).toBeUndefined();
  });

  it('設定画面を開いたまま判定が終わると、表示を更新できる', async () => {
    const { e, finish } = await held();
    const seen: string[] = [];
    e.mod.watchAnalytics(() => seen.push(e.mod.analyticsState()));
    await finish();
    expect(seen).toEqual(['auto']);
  });
});

describe('組み込みと説明', () => {
  it('利用規約とお知らせにも、送信先・日本の初期設定・送る情報・停止方法を明記する', () => {
    const terms = infoSource.slice(infoSource.indexOf("'data-fid': 'terms-analytics'"), infoSource.indexOf("'6. 提供の変更"));
    const notice = infoSource.slice(infoSource.indexOf("date: '2026-12-21'"), infoSource.indexOf("title: '予告編の自動再生"));
    for (const text of [terms, notice]) {
      for (const t of ['Google LLC', '利用者数の推移', '初期設定でオン', 'Cookie', 'IPアドレス', '許可したときだけ', '「許可しない」', 'メニューの「設定」']) {
        expect(text).toContain(t);
      }
    }
    expect(terms).toContain('analyticsLinks()');
    expect(infoSource).not.toContain('許可制');
  });

  it('設定は未選択の状態（日本の初期設定・確認中・オフ）を選択済みと区別し、状態の変化に追従する', () => {
    for (const t of ["auto: 'オン（日本の初期設定）'", "pending: '初期設定を確認中'", "off: 'オフ（許可していません）'", 'watchAnalytics(refresh)']) {
      expect(settingsSource).toContain(t);
    }
  });

  it('本番ビルドかつ共通候補モードだけを対象にし、設定画面に変更欄を置く', () => {
    expect(mainSource).toContain("initAnalytics(import.meta.env.PROD && mode === 'shared')");
    const prefs = settingsSource.slice(settingsSource.indexOf('const prefsScreen'), settingsSource.indexOf('const backBtn'));
    expect(prefs).toContain('analyticsPref()');
  });

  it('プライバシーポリシーに目的・Google・送信項目・Cookie・変更方法・Googleポリシーを明記する', () => {
    const start = infoSource.indexOf("'data-fid': 'privacy-analytics'");
    const sec = infoSource.slice(start, infoSource.indexOf("'4. 本ポリシーの変更'"));
    for (const t of ['利用者数の推移', 'Google LLC', '固定のページURL', '滞在時間', '初めての訪問', '参照元のページは空の値','IPアドレス', '_ga', '最長2年間', 'バックアップには含めません', 'メニューの「設定」', 'analyticsLinks()', '日本からのアクセスと判定した場合は、初期設定でオン', '判定できない場合は、許可したときだけ', 'Cloudflare', '国やIPアドレスを保存せず']) {
      expect(sec).toContain(t);
    }
  });
});
