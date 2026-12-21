// Google Analytics 4（利用者数の推移だけを測る）。本番サイトのトップだけで使う。
// 保存済みの選択（許可・拒否）を最優先する。未選択なら同一オリジンで国を判定し、日本なら初期設定オンで計測、
// それ以外・判定できない時は許可されるまで読み込まない。自動のオンは保存せず、ページを開くたびに判定し直す。
// 拒否・保存不能の時は、スクリプトの読み込みもGoogleへの通信もしない。送るのは固定のURLとタイトルでのページ表示1回と、GA4標準の自動計測（滞在時間等）だけ。
// リンク・スクロール等の拡張計測は、GA4の管理画面でオフにしている。
import { h } from './ui/dom';

export const GA_MEASUREMENT_ID = 'G-B2SXF6V4L5';
export const GA_SCRIPT_URL = `https://www.googletagmanager.com/gtag/js?id=${GA_MEASUREMENT_ID}`;
export const GA_DISABLE_KEY = `ga-disable-${GA_MEASUREMENT_ID}`;
export const ANALYTICS_ORIGIN = 'https://atomiru.pages.dev';
/** 送信するURL・タイトルは常にこの固定値（実際のURL・クエリ・作品名は渡さない）。 */
export const ANALYTICS_PAGE = { page_location: `${ANALYTICS_ORIGIN}/`, page_title: 'アトミル', page_referrer: '' } as const;
/** 同意の保存先（localStorage）。記録のバックアップ（IndexedDBの判断だけ）には含まれない。 */
export const ANALYTICS_CONSENT_KEY = 'atomiru:analytics-consent';

/** 日本からのアクセスかどうかだけを返す同一オリジンのAPI（Pages Function）。 */
export const ANALYTICS_REGION_URL = '/api/analytics-region';
const REGION_TIMEOUT_MS = 3000;

export type AnalyticsConsent = 'granted' | 'denied';
/** 設定画面に出す状態。auto=未選択だが日本の初期設定で計測中、pending=国の判定中、off=未選択などで計測していない。 */
export type AnalyticsState = AnalyticsConsent | 'auto' | 'pending' | 'off';
type KV = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const NO_ADS = { ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied' } as const;

let enabled = false;
let started = false;
/** 日本の初期設定によるオン。保存せず、このページの間だけ有効。 */
let auto = false;
/** このページで計測を止めた（スクリプトが読み込み済みでも送信しない）。 */
let halted = false;
/** 国の判定中だけ入る。選択や別タブの変更があれば外し、遅れて届いた結果を使わない。 */
let pending: AbortController | null = null;
let notify: () => void = () => {};
let closeBanner: () => void = () => {};

function store(): KV | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** 本番ビルド（共通候補モード）かつ本番オリジンのルートだけ。プレビュー配備・localhost・共有ページは対象外。 */
export function isAnalyticsTarget(productionBuild: boolean, loc: Pick<Location, 'origin' | 'pathname'>): boolean {
  return productionBuild && loc.origin === ANALYTICS_ORIGIN && loc.pathname === '/';
}

/** 保存済みの選択。未選択・不正値はnull、保存領域を読めない時はundefined。 */
export function readAnalyticsConsent(): AnalyticsConsent | null | undefined {
  const s = store();
  if (!s) return undefined;
  try {
    const v = s.getItem(ANALYTICS_CONSENT_KEY);
    return v === 'granted' || v === 'denied' ? v : null;
  } catch {
    return undefined;
  }
}

function save(value: AnalyticsConsent): void {
  const s = store();
  try {
    s?.setItem(ANALYTICS_CONSENT_KEY, value);
  } catch {
    // 書けない時は、せめて以前の許可を残さない。
    try {
      s?.removeItem(ANALYTICS_CONSENT_KEY);
    } catch {
      // 保存できない。呼び出し側が読み直して判断する。
    }
  }
}

/** 選択を保存できるか。拒否を記憶できない環境で自動的に計測しないため、先に試す。 */
function canSave(): boolean {
  const s = store();
  const key = `${ANALYTICS_CONSENT_KEY}:check`;
  try {
    if (!s) return false;
    s.setItem(key, 'granted');
    const ok = s.getItem(key) === 'granted';
    s.removeItem(key);
    return ok;
  } catch {
    return false;
  }
}

function cancelPending(): void {
  const p = pending;
  pending = null;
  p?.abort();
}

function disable(): void {
  auto = false;
  halted = true;
  (window as unknown as Record<string, unknown>)[GA_DISABLE_KEY] = true;
}

function clearCookies(): void {
  try {
    for (const name of ['_ga', `_ga_${GA_MEASUREMENT_ID.slice(2)}`]) {
      const expired = `${name}=; Max-Age=0; Path=/; Secure; SameSite=Lax`;
      document.cookie = expired;
      document.cookie = `${expired}; Domain=${new URL(ANALYTICS_ORIGIN).hostname}`;
    }
  } catch {
    // Cookieを使えない環境では何も残っていない。
  }
}

/** 許可が保存済みか、未選択で日本の初期設定の時だけ、1ページにつき1回だけ読み込む。失敗しても本体へ影響させない。 */
function start(): void {
  if (!enabled) return;
  const consent = readAnalyticsConsent();
  if (consent !== 'granted' && !(auto && consent === null)) return;
  const w = window as unknown as Record<string, unknown>;
  halted = false;
  w[GA_DISABLE_KEY] = false;
  // 読み込み済みなら、止めていた送信を戻すだけにする（ページ表示を二重に送らない）。
  if (started) return;
  started = true;
  try {
    const layer: unknown[] = [];
    w['dataLayer'] = layer;
    // 標準スニペットと同じく、配列ではなくargumentsを積む（gtag.jsはargumentsだけを命令として扱う）。
    const gtag: (...args: unknown[]) => void = function () {
      layer.push(arguments);
    };
    w['gtag'] = gtag;

    gtag('consent', 'default', { ...NO_ADS, analytics_storage: 'granted' });
    gtag('set', 'ads_data_redaction', true);
    gtag('js', new Date());
    // ページ表示はconfigが1回だけ送る。固定値は以後の標準イベントにも引き継がれる。
    gtag('config', GA_MEASUREMENT_ID, {
      ...ANALYTICS_PAGE,
      ignore_referrer: true,
      allow_google_signals: false,
      allow_ad_personalization_signals: false,
      cookie_domain: 'none',
      cookie_flags: 'SameSite=Lax;Secure',
    });

    const script = document.createElement('script');
    script.async = true;
    script.referrerPolicy = 'no-referrer';
    script.src = GA_SCRIPT_URL;
    document.head.append(script);
  } catch {
    disable();
  }
}

/** 設定画面に項目を出すか（計測の対象にならない環境では出さない）。 */
export function analyticsAvailable(): boolean {
  return enabled;
}

/** 今の状態（保存済みの選択と、このページで実際に計測しているか）。 */
export function analyticsState(): AnalyticsState {
  const consent = readAnalyticsConsent();
  if (consent === 'denied') return 'denied';
  if (pending) return 'pending';
  if (halted) return 'off';
  if (consent === 'granted') return 'granted';
  return auto && consent === null ? 'auto' : 'off';
}

/** 状態の変化を設定画面へ知らせる。設定画面は同時に1つなので、最後に登録した1件だけを呼ぶ。 */
export function watchAnalytics(onChange: () => void): void {
  notify = onChange;
}

/**
 * 選択を保存して反映する。保存できたらtrue。
 * 許可は保存できた時だけ有効（できなければ初期設定での計測も止める）。
 * 拒否は即座に止めてCookieを消し、読み込み済みなら再読み込みでスクリプトも外す。
 */
export function setAnalyticsConsent(value: AnalyticsConsent): boolean {
  if (!enabled) return false;
  cancelPending();
  if (value === 'denied') disable();
  save(value);
  const now = readAnalyticsConsent();
  if (value === 'granted') {
    if (now !== 'granted') {
      disable();
      clearCookies();
      notify();
      return false;
    }
    auto = false;
    closeBanner();
    start();
    notify();
    return true;
  }
  clearCookies();
  closeBanner();
  notify();
  // 拒否を保存できていないまま再読み込みすると計測が再開しうるため、保存できた時だけ再読み込みする。
  if (started && now === 'denied') location.reload();
  return now === 'denied';
}

/** 初回の同意欄。画面に重ねず本文の上に置き、カードや下部の操作を隠さない。focusも奪わない。 */
function showBanner(): void {
  const app = document.querySelector<HTMLElement>('#app');
  if (!app) return;
  const text = h('p', { role: 'status' },
    '利用者数の推移を知るため、Google AnalyticsのCookieを使ってもよいですか？ 設定から変更できます。');
  const deny = h('button', { type: 'button', class: 'btn', onclick: () => void setAnalyticsConsent('denied') }, '許可しない');
  const allow = h('button', {
    type: 'button',
    class: 'btn',
    onclick: () => {
      if (setAnalyticsConsent('granted')) return;
      text.textContent = 'この端末に選択を保存できないため、Google Analyticsは使いません。';
      allow.remove();
      deny.textContent = '閉じる';
    },
  }, '許可する');
  const buttons = h('div', {}, deny, allow);
  const el = h('section', { 'aria-label': 'アクセス解析の許可', 'data-fid': 'analytics-consent' }, text, buttons);
  Object.assign(el.style, {
    maxWidth: '480px',
    margin: '0 auto',
    padding: 'max(8px, env(safe-area-inset-top)) 14px 8px',
    borderBottom: '1px solid var(--rule-strong)',
  });
  Object.assign(text.style, { fontSize: '0.75rem', lineHeight: '1.5' });
  Object.assign(buttons.style, { display: 'flex', gap: '8px', marginTop: '6px' });
  for (const b of [deny, allow]) b.style.flex = '1 1 0';

  app.before(el);
  // 同意欄の分だけ本体の最小の高さを減らし、スマホでも1画面に収める。
  const fit = (): void => {
    app.style.minHeight = `calc(100dvh - ${el.offsetHeight}px)`;
  };
  fit();
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(fit) : null;
  observer?.observe(el);
  closeBanner = () => {
    observer?.disconnect();
    el.remove();
    app.style.minHeight = '';
    closeBanner = () => {};
  };
}

/** 未選択の時に国を判定し、日本なら計測を始め、それ以外・失敗・時間切れなら許可を尋ねる。 */
async function decideByRegion(): Promise<void> {
  const ctl = new AbortController();
  pending = ctl;
  const timer = setTimeout(() => ctl.abort(), REGION_TIMEOUT_MS);
  let jp = false;
  try {
    const res = await fetch(ANALYTICS_REGION_URL, {
      signal: ctl.signal,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
    });
    jp = res.ok && ((await res.json()) as { jp?: unknown } | null)?.jp === true;
  } catch {
    // 判定できない時は許可制にする。
  } finally {
    clearTimeout(timer);
  }
  // 判定中に選択・別タブでの変更があれば、そちらを優先する。
  if (pending !== ctl) return;
  pending = null;
  // storageイベントが届く前の別タブの変更も見落とさないよう、始める直前に読み直す。
  const consent = readAnalyticsConsent();
  auto = jp && consent === null;
  if (auto || consent === 'granted') {
    start();
  } else {
    clearCookies();
    if (consent === null) showBanner();
  }
  notify();
}

/** 起動時に1回だけ呼ぶ。対象外の環境では何もしない。 */
export function initAnalytics(productionBuild: boolean): void {
  try {
    if (enabled || !isAnalyticsTarget(productionBuild, location)) return;
    enabled = true;
    // 別のタブで変更・消去された場合も、このタブの計測をすぐ止める。
    window.addEventListener('storage', (e) => {
      if (e.key !== null && e.key !== ANALYTICS_CONSENT_KEY) return;
      cancelPending();
      const now = readAnalyticsConsent();
      if (now === 'granted') {
        auto = false;
        start();
      } else {
        disable();
        clearCookies();
      }
      if (now) closeBanner();
      notify();
    });
    const consent = readAnalyticsConsent();
    if (consent === 'granted') {
      start();
      return;
    }
    // 初期設定での計測に使うCookieを毎回消さないよう、未選択なら判定が済むまで残す。
    if (consent === null && canSave()) {
      void decideByRegion().catch(() => {});
      return;
    }
    clearCookies();
    // 保存領域を読めない時は尋ねず計測もしない。書けないだけの時は、許可を押した時にその旨を伝える。
    if (consent === null) showBanner();
  } catch {
    // 計測の準備に失敗しても本体は動かす。
  }
}
