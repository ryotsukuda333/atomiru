// 「探す」現在カードのYouTube予告編の無音インライン自動再生（T90）。
// カード表示から3秒、条件を満たし続けた時だけYouTube公式IFrame Player APIを遅延ロードし、
// ポスター領域の中央に www.youtube-nocookie.com のiframeを1つだけ置く。3秒未満・対象外ではYouTubeへの通信は一切しない。
// 条件判断・配置計算・状態遷移はDOM非依存（テスト可能）にし、DOM操作は defaultTrailerEnv に閉じる。
import { isYoutubeTrailerId } from '../domain/validate';
import { TRAILER_MODE_EVENT } from './action-pref';

export const TRAILER_DELAY_MS = 3000;
/** APIの読込からPLAYINGまでの上限。超えたら（自動再生ブロック等）ポスターへ戻す。 */
export const TRAILER_LOAD_TIMEOUT_MS = 10000;
export const TRAILER_MIN_PX = 200;
/** カード右上の「×」のタップ域（px）と、カード端からの距離。動画とは重ねない。 */
export const TRAILER_CLOSE_SIZE = 44;
export const TRAILER_CLOSE_INSET = 4;
export const TRAILER_GAP = 8;
export const YT_API_SRC = 'https://www.youtube.com/iframe_api';
export const YT_EMBED_HOST = 'https://www.youtube-nocookie.com';
export const TRAILER_ALLOW = 'autoplay; fullscreen';
export const TRAILER_REFERRER_POLICY = 'strict-origin-when-cross-origin';

// ---------- 純粋関数 ----------

/** origin は http(s) のオリジン（パス・クエリなし）だけを受け付ける。 */
export function safeOrigin(origin: unknown): string | null {
  if (typeof origin !== 'string') return null;
  try {
    const u = new URL(origin);
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.origin !== origin) return null;
    return u.origin;
  } catch {
    return null;
  }
}

/** 埋め込みURL。IDは厳密検証（11文字の英数字・_・-）し、不正なら null。 */
export function trailerEmbedUrl(videoId: unknown, origin: unknown): string | null {
  if (!isYoutubeTrailerId(videoId)) return null;
  const o = safeOrigin(origin);
  if (!o) return null;
  const q = new URLSearchParams({ enablejsapi: '1', origin: o, playsinline: '1', controls: '0', mute: '1', autoplay: '0', rel: '0' });
  return `${YT_EMBED_HOST}/embed/${videoId}?${q.toString()}`;
}

export interface TrailerConditions {
  readonly mode: 'always' | 'wifi' | 'off';
  /** canAutoplayTrailer(mode, navigator.connection) の結果。 */
  readonly connectionAllows: boolean;
  readonly videoId: unknown;
  readonly realWork: boolean;
  readonly isDemo: boolean;
  readonly expired: boolean;
  readonly firstHintActive: boolean;
  readonly expanded: boolean;
  readonly dialogOpen: boolean;
  readonly hidden: boolean;
  readonly busy: boolean;
}

/** 状態として自動再生してよいか（配置・操作中は別判定）。 */
export function trailerAllowed(c: TrailerConditions): boolean {
  return (
    c.mode !== 'off' &&
    c.connectionAllows &&
    isYoutubeTrailerId(c.videoId) &&
    c.realWork &&
    !c.isDemo &&
    !c.expired &&
    !c.firstHintActive &&
    !c.expanded &&
    !c.dialogOpen &&
    !c.hidden &&
    !c.busy
  );
}

export interface Rect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface TrailerLayout {
  /** ポスター領域内での位置（px）。 */
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** プレイヤーを上寄せにする割合（余白の35%を上、65%を下）。 */
export const TRAILER_UPPER_BIAS = 0.35;

function intersects(a: { left: number; top: number; right: number; bottom: number }, b: Rect): boolean {
  return b.width > 0 && b.height > 0 && a.left < b.left + b.width && a.right > b.left && a.top < b.top + b.height && a.bottom > b.top;
}

/**
 * ポスター領域内のプレイヤー配置。幅はポスター幅いっぱい（左右余白なし）、16:9優先・最小200×200。
 * 上は右上の「×」より下かつ角丸より内側、下は作品名・タグの高さ（bottomReserve）を確保し、その間で少し上寄せ。
 * 動画には何も重ねない（×・題名とも重ならない）。余った上下は暗くしたポスターがそのまま見える。
 * 幅・高さ各200px未満、カード外にはみ出す、表示領域に半分超が見えない、追従ヘッダー・下部帯（obstacles）と重なる時は null。
 */
export function trailerLayout(input: {
  readonly poster: Rect;
  readonly card: Rect;
  readonly radius: number;
  readonly viewport: { readonly width: number; readonly height: number };
  /** ポスター下端から確保する高さ（作品名＋タグ）。 */
  readonly bottomReserve?: number;
  /** 重なってはいけない追従要素（stickyヘッダー・下部帯など）の画面上の矩形。 */
  readonly obstacles?: readonly Rect[];
}): TrailerLayout | null {
  const { poster, card, viewport } = input;
  const inset = Math.max(8, Math.ceil(Number.isFinite(input.radius) ? input.radius : 0));
  const reserve = Math.max(0, Math.ceil(Number.isFinite(input.bottomReserve) ? (input.bottomReserve as number) : 0));
  const width = Math.floor(poster.width);
  const regionTop = Math.max(inset, TRAILER_CLOSE_INSET + TRAILER_CLOSE_SIZE + TRAILER_GAP);
  const regionBottom = Math.floor(poster.height - Math.max(inset, reserve + TRAILER_GAP));
  const availH = regionBottom - regionTop;
  if (width < TRAILER_MIN_PX || availH < TRAILER_MIN_PX) return null;
  const height = Math.min(availH, Math.max(TRAILER_MIN_PX, Math.round((width * 9) / 16)));
  const left = 0;
  const top = regionTop + Math.round((availH - height) * TRAILER_UPPER_BIAS);
  const abs = { left: poster.left + left, top: poster.top + top, right: poster.left + left + width, bottom: poster.top + top + height };
  // カード内に収まり、上下は角丸より内側（角で動画の隅が切れない）。
  if (abs.left < card.left - 0.5 || abs.right > card.left + card.width + 0.5) return null;
  if (abs.top < card.top + inset || abs.bottom > card.top + card.height - inset) return null;
  // 表示領域に半分超が見えること。
  const visW = Math.max(0, Math.min(abs.right, viewport.width) - Math.max(abs.left, 0));
  const visH = Math.max(0, Math.min(abs.bottom, viewport.height) - Math.max(abs.top, 0));
  if (visW * visH <= (width * height) / 2) return null;
  // 追従ヘッダー・下部帯（メニュー・スクロールで重なる）とは1pxも重ならないこと。
  if ((input.obstacles ?? []).some((o) => intersects(abs, o))) return null;
  return { left, top, width, height };
}

// ---------- YouTube API（最小の型） ----------

export interface YTPlayer {
  mute(): void;
  playVideo(): void;
  isMuted(): boolean;
  destroy(): void;
}
export interface YTPlayerEvents {
  readonly onReady?: () => void;
  readonly onStateChange?: (e: { readonly data: number }) => void;
  readonly onError?: () => void;
  /** 自動再生がブラウザーに止められた（公式APIのイベント）。 */
  readonly onAutoplayBlocked?: () => void;
}
export interface YTApi {
  readonly Player: new (el: HTMLIFrameElement, opts: { readonly events: YTPlayerEvents }) => YTPlayer;
}
export const YT_STATE = { ENDED: 0, PLAYING: 1 } as const;

type YTWindow = Window & { YT?: Partial<YTApi>; onYouTubeIframeAPIReady?: () => void };
let apiPromise: Promise<YTApi> | null = null;

/** 公式IFrame Player APIを1回だけ読み込む（必要になった時だけ呼ぶ）。失敗時は次回また試せる。 */
export function loadYouTubeApi(win: Window = window, doc: Document = document): Promise<YTApi> {
  const w = win as YTWindow;
  if (w.YT?.Player) return Promise.resolve(w.YT as YTApi);
  if (apiPromise) return apiPromise;
  apiPromise = new Promise<YTApi>((resolve, reject) => {
    const prev = w.onYouTubeIframeAPIReady;
    w.onYouTubeIframeAPIReady = () => {
      prev?.();
      if (w.YT?.Player) resolve(w.YT as YTApi);
      else reject(new Error('YT unavailable'));
    };
    const s = doc.createElement('script');
    s.src = YT_API_SRC;
    s.async = true;
    s.referrerPolicy = TRAILER_REFERRER_POLICY;
    s.addEventListener('error', () => {
      s.remove();
      reject(new Error('YT load failed'));
    }, { once: true });
    doc.head.append(s);
  }).catch((e: unknown) => {
    apiPromise = null;
    throw e;
  });
  return apiPromise;
}

// ---------- 制御 ----------

export interface TrailerTarget {
  readonly key: string;
  readonly videoId: string;
  readonly card: HTMLElement;
  readonly poster: HTMLElement;
}

export interface MountedTrailer {
  readonly iframe: HTMLIFrameElement;
  /** 画面リサイズ等で配置を見直す（省略時は位置を保ったまま、配置不可になれば破棄）。 */
  relayout?(layout: TrailerLayout): void;
  remove(): void;
}

export interface TrailerEnv {
  /** 状態条件（設定・接続・実作品・展開・ダイアログ・非表示など）。 */
  allowed(target: TrailerTarget): boolean;
  /** 現在の配置。空間不足・画面外は null。 */
  layout(target: TrailerTarget): TrailerLayout | null;
  loadApi(): Promise<YTApi>;
  mount(target: TrailerTarget, layout: TrailerLayout, onClose: () => void): MountedTrailer | null;
  /** カードの操作（押下・離す・スワイプ開始）を監視。解除関数を返す。 */
  watchCard(target: TrailerTarget, h: { readonly down: () => void; readonly up: () => void; readonly swipe: () => void }): () => void;
  /** 全体のイベント（可視性・設定・接続・スクロール・ダイアログ閉じ）。解除関数を返す。 */
  watchGlobal(h: { readonly recheck: () => void; readonly connection: () => void; readonly hide: () => void }): () => void;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(id: unknown): void;
}

/** 常に最大1つのプレイヤー。古いタイマー・イベントは世代番号で無効化する。 */
export class TrailerController {
  private target: TrailerTarget | null = null;
  /** 再生の世代（stopで進む）。 */
  private gen = 0;
  /** カード登録の世代（detachで進む）。 */
  private cardGen = 0;
  private delayTimer: unknown = null;
  private loadTimer: unknown = null;
  private player: YTPlayer | null = null;
  private mounted: MountedTrailer | null = null;
  private active = false;
  private interacting = false;
  private unwatchCard: (() => void) | null = null;
  /** 一度でも再生を試みた作品。同じカードで勝手に繰り返さない。 */
  private readonly attempted = new Set<string>();
  private readonly unwatchGlobal: () => void;

  constructor(private readonly env: TrailerEnv) {
    this.unwatchGlobal = env.watchGlobal({
      recheck: () => this.evaluate(),
      // Chromeは同一回線の速度/rtt変動でもchangeを発火する。条件を再判定し、
      // 許可が続く限り待機・ロード中・再生中を維持、不許可になれば即停止する。
      connection: () => this.evaluate(),
      hide: () => this.stop(),
    });
  }

  get playing(): boolean {
    return this.active;
  }

  /** 現在カードを登録（前のカードは破棄）。 */
  attach(target: TrailerTarget): void {
    this.detach();
    if (!isYoutubeTrailerId(target.videoId)) return;
    this.target = target;
    const cardGen = this.cardGen;
    this.unwatchCard = this.env.watchCard(target, {
      down: () => {
        if (cardGen !== this.cardGen) return;
        this.interacting = true;
        this.clearDelay();
      },
      up: () => {
        if (cardGen !== this.cardGen) return;
        this.interacting = false;
        this.evaluate();
      },
      swipe: () => {
        if (cardGen === this.cardGen) this.stop();
      },
    });
    this.evaluate();
  }

  /** 切替・再描画・判断時。カード登録も外す。 */
  detach(): void {
    this.stop();
    this.unwatchCard?.();
    this.unwatchCard = null;
    this.target = null;
    this.interacting = false;
    this.cardGen++;
  }

  /** 再生・待機を破棄してポスターに戻す（カード登録は保持）。 */
  stop(): void {
    this.gen++;
    this.clearDelay();
    if (this.loadTimer !== null) this.env.clearTimer(this.loadTimer);
    this.loadTimer = null;
    const p = this.player;
    this.player = null;
    try {
      p?.destroy();
    } catch {
      // 破棄失敗は無視（iframeは下で外す）。
    }
    this.mounted?.remove();
    this.mounted = null;
    this.active = false;
  }

  dispose(): void {
    this.detach();
    this.unwatchGlobal();
  }

  /** 条件の再評価。満たさなくなれば破棄、満たし続ければ3秒の待機を開始する。 */
  evaluate(): void {
    const t = this.target;
    if (!t) return;
    const ok = this.env.allowed(t) && !this.interacting;
    if (this.active) {
      const layout = ok ? this.env.layout(t) : null;
      if (!layout) return this.stop();
      this.mounted?.relayout?.(layout);
      return;
    }
    if (!ok || this.attempted.has(t.key)) {
      this.clearDelay();
      return;
    }
    if (this.delayTimer !== null) return;
    const gen = this.gen;
    this.delayTimer = this.env.setTimer(() => {
      this.delayTimer = null;
      if (gen === this.gen) this.begin(t);
    }, TRAILER_DELAY_MS);
  }

  private clearDelay(): void {
    if (this.delayTimer !== null) this.env.clearTimer(this.delayTimer);
    this.delayTimer = null;
  }

  private begin(t: TrailerTarget): void {
    if (this.target !== t || this.active || this.interacting || this.attempted.has(t.key)) return;
    if (!this.env.allowed(t) || !this.env.layout(t)) return;
    this.attempted.add(t.key);
    this.active = true;
    const gen = this.gen;
    const live = (): boolean => gen === this.gen && this.target === t;
    this.loadTimer = this.env.setTimer(() => {
      this.loadTimer = null;
      if (live()) this.stop();
    }, TRAILER_LOAD_TIMEOUT_MS);
    this.env.loadApi().then(
      (api) => {
        if (!live()) return;
        const layout = this.env.allowed(t) && !this.interacting ? this.env.layout(t) : null;
        const mounted = layout ? this.env.mount(t, layout, () => live() && this.stop()) : null;
        if (!mounted) return this.stop();
        this.mounted = mounted;
        try {
          this.player = new api.Player(mounted.iframe, {
            events: {
              onReady: () => {
                if (!live() || !this.player) return;
                // 音声つき自動再生はしない：必ず先に消音してから再生。
                this.player.mute();
                this.player.playVideo();
              },
              onStateChange: (e) => {
                if (!live()) return;
                if (e.data === YT_STATE.ENDED) return this.stop();
                if (e.data === YT_STATE.PLAYING && this.loadTimer !== null) {
                  this.env.clearTimer(this.loadTimer);
                  this.loadTimer = null;
                  if (this.player && !this.player.isMuted()) this.stop();
                }
              },
              onError: () => {
                if (live()) this.stop();
              },
              // 自動再生ブロックはタイムアウトを待たず、すぐポスターへ戻す。
              onAutoplayBlocked: () => {
                if (live()) this.stop();
              },
            },
          });
        } catch {
          this.stop();
        }
      },
      () => {
        if (live()) this.stop();
      },
    );
  }
}

// ---------- DOM既定実装 ----------

/** 再生中にポスター下部へ残す作品名＋タグの高さ（あらすじ・TMDBは再生中に隠すので含めない）。位置に依存しない。 */
export function trailerBottomReserve(card: HTMLElement): number {
  const body = card.querySelector<HTMLElement>('.ticket-body');
  const title = body?.querySelector<HTMLElement>('.card-title');
  if (!body || !title) return 0;
  const tags = body.querySelector<HTMLElement>('.tags');
  const last = tags ?? title;
  const px = (el: Element, prop: 'marginTop' | 'marginBottom' | 'paddingBottom'): number => parseFloat(getComputedStyle(el)[prop]) || 0;
  const span = last.getBoundingClientRect().bottom - title.getBoundingClientRect().top;
  return Math.ceil(span + px(title, 'marginTop') + px(last, 'marginBottom') + px(body, 'paddingBottom'));
}

const CARD_LOCK_PROPS = ['height', 'min-height', 'max-height', 'flex', 'box-sizing'] as const;

/** 再生中のカード高を実寸で固定（.discover-fitのflex伸長やmin-heightより優先させるためimportant）。 */
export function lockCardHeight(card: HTMLElement, height: number): void {
  if (!(height > 0)) return;
  const px = `${height}px`;
  card.style.setProperty('box-sizing', 'border-box', 'important');
  card.style.setProperty('height', px, 'important');
  card.style.setProperty('min-height', px, 'important');
  card.style.setProperty('max-height', px, 'important');
  card.style.setProperty('flex', '0 0 auto', 'important');
  card.classList.add('trailer-lock');
}

/** ×・失敗・終了・カード送りなどで固定を解除して元の配置へ戻す。 */
export function unlockCardHeight(card: HTMLElement): void {
  for (const p of CARD_LOCK_PROPS) card.style.removeProperty(p);
  card.classList.remove('trailer-lock');
}

type NetConnection = EventTarget & { readonly type?: string; readonly saveData?: boolean };

export function navigatorConnection(): NetConnection | null {
  return ((navigator as Navigator & { connection?: NetConnection }).connection ?? null) as NetConnection | null;
}

/** ブラウザー用の既定環境。allowedはApp側の条件判定を渡す。 */
export function defaultTrailerEnv(allowed: (t: TrailerTarget) => boolean): TrailerEnv {
  return {
    allowed,
    layout: (t) => {
      if (!t.poster.isConnected || !t.card.isConnected) return null;
      const r = (el: Element): Rect => {
        const b = el.getBoundingClientRect();
        return { left: b.left, top: b.top, width: b.width, height: b.height };
      };
      const card = r(t.card);
      // 再生中に幅が変わった（回転・リサイズ）らカード高の固定が合わないので破棄してポスターへ戻す。
      const mountedW = Number(t.card.dataset['trailerW']);
      if (t.card.classList.contains('trailer-on') && Number.isFinite(mountedW) && Math.abs(mountedW - card.width) > 1) return null;
      const obstacles: Rect[] = [];
      for (const el of document.querySelectorAll<HTMLElement>('.top, .dock, .shelf-sticky')) {
        const pos = getComputedStyle(el).position;
        if (pos === 'sticky' || pos === 'fixed') obstacles.push(r(el));
      }
      const vv = window.visualViewport;
      return trailerLayout({
        poster: r(t.poster),
        card,
        radius: parseFloat(getComputedStyle(t.card).borderTopLeftRadius) || 0,
        viewport: { width: vv?.width ?? window.innerWidth, height: vv?.height ?? window.innerHeight },
        bottomReserve: trailerBottomReserve(t.card),
        obstacles,
      });
    },
    loadApi: () => loadYouTubeApi(),
    mount: (t, layout, onClose) => {
      const src = trailerEmbedUrl(t.videoId, window.location.origin);
      if (!src) return null;
      const iframe = document.createElement('iframe');
      iframe.className = 'trailer-frame';
      iframe.title = '予告編（YouTube）';
      iframe.allow = TRAILER_ALLOW;
      iframe.allowFullscreen = true;
      iframe.referrerPolicy = TRAILER_REFERRER_POLICY;
      iframe.width = String(layout.width);
      iframe.height = String(layout.height);
      iframe.style.width = `${layout.width}px`;
      iframe.style.height = `${layout.height}px`;
      iframe.src = src;
      // カード右上の小さな丸い×（動画には重ねない）。閉じた作品は同じカードで再生しない（attemptedで保持）。
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'trailer-close';
      close.dataset['fid'] = 'trailer-close';
      close.setAttribute('aria-label', '予告編を閉じる');
      close.innerHTML =
        '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" fill="none"/></svg>';
      close.addEventListener('click', () => {
        const hadFocus = document.activeElement === close;
        onClose();
        if (hadFocus) t.card.focus({ preventScroll: true });
      });
      const layer = document.createElement('div');
      layer.className = 'trailer-layer';
      const place = (l: TrailerLayout): void => {
        layer.style.setProperty('--trailer-top', `${l.top}px`);
        layer.style.setProperty('--trailer-left', `${l.left}px`);
        layer.style.setProperty('--trailer-w', `${l.width}px`);
        iframe.width = String(l.width);
        iframe.height = String(l.height);
        iframe.style.width = `${l.width}px`;
        iframe.style.height = `${l.height}px`;
      };
      place(layout);
      layer.append(iframe, close);
      // 再生中だけ、再生直前のカード実寸（高さ）を厳密に固定する。min-heightだけだとflexの余白分まで伸び、
      // 上下に跳ねる（T97）。高さ・最小・最大を同値にし、flexの伸縮も止める。幅は変えない。
      const cb = t.card.getBoundingClientRect();
      t.card.dataset['trailerW'] = String(cb.width);
      lockCardHeight(t.card, t.card.offsetHeight || cb.height);
      t.poster.append(layer);
      t.card.classList.add('trailer-on');
      return {
        iframe,
        relayout: place,
        remove: () => {
          layer.remove();
          t.card.classList.remove('trailer-on');
          unlockCardHeight(t.card);
          delete t.card.dataset['trailerW'];
        },
      };
    },
    watchCard: (t, h) => {
      const isClose = (e: Event): boolean => e.target instanceof Element && e.target.closest('.trailer-close') !== null;
      const down = (e: PointerEvent): void => {
        if (!isClose(e)) h.down();
      };
      const up = (): void => h.up();
      t.card.addEventListener('pointerdown', down);
      t.card.addEventListener('pointerup', up);
      t.card.addEventListener('pointercancel', up);
      const mo = new MutationObserver(() => {
        if (t.card.classList.contains('dragging')) h.swipe();
      });
      mo.observe(t.card, { attributes: true, attributeFilter: ['class'] });
      return () => {
        t.card.removeEventListener('pointerdown', down);
        t.card.removeEventListener('pointerup', up);
        t.card.removeEventListener('pointercancel', up);
        mo.disconnect();
      };
    },
    watchGlobal: (h) => {
      let frame = 0;
      const recheckSoon = (): void => {
        if (frame) return;
        frame = requestAnimationFrame(() => {
          frame = 0;
          h.recheck();
        });
      };
      const vis = (): void => {
        if (document.visibilityState === 'hidden') h.hide();
        else h.recheck();
      };
      const conn = navigatorConnection();
      const onConn = (): void => h.connection();
      const onClose = (): void => recheckSoon();
      document.addEventListener('visibilitychange', vis);
      document.addEventListener(TRAILER_MODE_EVENT, h.recheck);
      document.addEventListener('close', onClose, true);
      window.addEventListener('pagehide', h.hide);
      window.addEventListener('scroll', recheckSoon, { passive: true });
      window.addEventListener('resize', recheckSoon);
      conn?.addEventListener('change', onConn);
      return () => {
        cancelAnimationFrame(frame);
        document.removeEventListener('visibilitychange', vis);
        document.removeEventListener(TRAILER_MODE_EVENT, h.recheck);
        document.removeEventListener('close', onClose, true);
        window.removeEventListener('pagehide', h.hide);
        window.removeEventListener('scroll', recheckSoon);
        window.removeEventListener('resize', recheckSoon);
        conn?.removeEventListener('change', onConn);
      };
    },
    setTimer: (fn, ms) => window.setTimeout(fn, ms),
    clearTimer: (id) => window.clearTimeout(id as number),
  };
}
