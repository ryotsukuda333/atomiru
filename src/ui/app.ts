// 探す/あとで観るの2画面。状態はメモリーに持ち、判断はMiruStorage経由でだけ保存する。
import {
  FRESH_MS,
  MAX_CATALOG_AGE_MS,
  getFreshness,
  WAITING_UNTIL_MS,
  buildQueue,
  matchesFilter,
  mediaTypeOfKey,
  parseIsoDateTime,
  reshuffleQueue,
  resolveCurrentKey,
  toJstDate,
  isSoleJpService,
  type DecisionStatus,
  type Filter,
  type FreshnessStatus,
  type SavedMetadata,
  type SoleJpService,
  type Work,
  type WorkKey,
} from '../domain/index';
import { makeDemoCatalog } from '../demo/catalog';
import { postTimelineEvent, shouldPostTimeline, timelineLink } from './timeline';
import {
  MAX_DECISIONS,
  isStorageError,
  openMiruStorage,
  type MiruStorage,
  type Snapshot,
  type UndoRecord,
} from '../storage/index';
import { keyToDecision } from '../gestures/keyboard';
import type { SwipeDecision } from '../gestures/swipe';
import { bindCardGesture } from './card-gesture';
import { h, prefersReducedMotion } from './dom';
import { FirstSwipeHint, firstHintElement } from './first-hint';
import {
  SHOW_ACTIONS_CLASS,
  TRAILER_MODE_EVENT,
  canAutoplayTrailer,
  defaultPrefStorage,
  readPosterZoom,
  readShowActions,
  readTrailerMode,
  writePosterZoom,
  writeShowActions,
  writeTrailerMode,
  type TrailerMode,
} from './action-pref';
import { openDraw } from './draw';
import { TrailerController, defaultTrailerEnv, navigatorConnection, trailerAllowed, type TrailerTarget } from './trailer';
import { onFontsLoaded } from './fonts';
import { icon, tmdbFilmIcon } from './icons';
import {
  FILTER_LABELS,
  FILTER_ORDER,
  formatJst,
  idOfKey,
  isDemoCatalogVersion,
  cardMetaText,
  cardTags,
  mediaLabel,
  movieInfoText,
  OVERVIEW_UNAVAILABLE,
  posterSource,
  RATING_PENDING_TEXT,
  ratingView,
  tmdbUrl,
  tmdbWatchUrl,
  type RatingView,
} from './format';
import {
  B_MOVIE_GENRE_LABEL,
  NO_GENRE,
  NO_GENRE_LABEL,
  genreKeptAfterKindChange,
  genreLabels,
  genreOptions,
  genreRefillId,
  matchesGenre,
} from './genres';
import { loadLocalNotes, type LocalNotes } from './local-notes';
import { ABOUT_LEAD, ABOUT_PARAGRAPHS, ABOUT_TITLE, contactLink, openInfo, type InfoPage, type SourceInfo } from './info';
import { lineShareUrl, runtimePublicUrl, shareIntentUrl, shareWorkUrl } from './share';

// 共有に添える公開URL。ビルド時のVITE_PUBLIC_SITE_URLだけを使い、現在のURL（location）は使わない。
const PUBLIC_SITE_URL = runtimePublicUrl(import.meta.env['VITE_PUBLIC_SITE_URL']);
import { openSettings, type WorkCounts } from './settings';
import {
  BusyGate,
  CatalogRefill,
  CatalogSync,
  LibraryFeed,
  dbNameForMode,
  REFILL_COOLDOWN_MS,
  REFILL_THRESHOLD,
  type CatalogMode,
  type FetchPort,
  type RefillRequest,
  type RefillStatus,
  type SyncOutcome,
} from '../catalog-client/index';

export interface AppOptions {
  /** 'shared'は共通キャッシュ（/api/catalog）、既定'demo'は架空デモ。 */
  readonly mode?: CatalogMode;
  /** sharedモードのfetch（試験で注入）。 */
  readonly fetch?: FetchPort;
  /** PCプレビュー専用：起動時に/local-notes.jsonを1回だけ読む（VITE_LOCAL_NOTES=1）。 */
  readonly localNotes?: boolean;
}

type Screen = 'discover' | 'shelf';

/** 探すの直前1判断の取消（非表示の「戻る」用）。あとで観るからの削除は取り消せない。 */
interface UndoState {
  readonly record: UndoRecord;
  readonly label: string;
  /** 取消で戻すカード。 */
  readonly restoreKey: WorkKey;
}

type DbProblem = 'unavailable' | 'blocked' | 'closed' | null;

interface ShelfEntry {
  readonly key: WorkKey;
  readonly updatedAt: string;
  readonly work: Work | null;
  readonly meta: SavedMetadata | null;
  readonly title: string | null;
  readonly isJapaneseAnime: boolean | null;
  readonly posterPath: string | null;
}

const MAX_TIMEOUT = 2_147_483_647;
/** 通信中・クールダウン中の自動追加の再予約の上限（条件変更ごとに数え直す）。 */
const REFILL_MAX_RETRIES = 3;
/** 初回案内の表示中に「寄る」の開始を待つ間隔。 */
const POSTER_PUSH_WAIT_MS = 150;
/** S7枠の点灯演出の長さ（CSSの追いかけ520ms＋明るさの波500〜800ms）。 */
const S7_PREMIERE_MS = 800;

export class App {
  private storage: MiruStorage | null = null;
  private snap: Snapshot | null = null;
  private dbProblem: DbProblem = null;
  private catalogProblem = false;
  private loading = true;
  private screen: Screen = 'discover';
  private filter: Filter = 'all';
  private filterLoaded = false;
  /** ジャンル絞り込み（このセッションのメモリーだけ。保存・バックアップしない）。 */
  private genre: string = NO_GENRE;
  private currentKey: WorkKey | null = null;
  /**
   * 絞り込みの実変更で引き直した、この画面だけの順列（端末には保存しない）。
   * 保存済み順列と同じ版・同じ件数の間だけ使い、版が変われば保存済み順列に戻る。
   */
  private deck: { readonly catalogVersion: string; readonly keys: readonly WorkKey[] } | null = null;
  private expandedKey: WorkKey | null = null;
  /** あらすじ展開時の自動スクロール待ち（requestAnimationFrameのID。0=なし）。 */
  private revealFrame = 0;
  /** 「続きを表示/閉じる」を最後に押したカード。再描画直後もボタンを表示しfocusを保つ。 */
  private toggledKey: WorkKey | null = null;
  /** 表示中のカード（折りたたみ中）のあらすじのはみ出しを測り直す。書体の読み込み完了後に呼ぶ。 */
  private measureOverview: (() => void) | null = null;
  private detailKey: WorkKey | null = null;
  private shelfScrollY = 0;
  private detailReturnFid: string | null = null;
  private ignorePop = false;
  /** /timeline 等から来た #notices / #menu（起動完了後に1回だけ対応するダイアログを開く）。 */
  private pendingHash: 'notices' | 'menu' | null =
    location.hash === '#notices' ? 'notices' : location.hash === '#menu' ? 'menu' : null;
  private undo: UndoState | null = null;
  private busy = false;
  private pendingFocus: string | null = null;
  private notice = '';
  private enterNext = false;
  // 直近に描画した先頭カードの作品キー（S7の点灯演出を新しい作品で1回だけ流すため）。
  private frameTopKey: WorkKey | null = null;
  private framePremiereAt: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private unbindGesture: (() => void) | null = null;
  private readonly mode: CatalogMode;
  private readonly fetchPort: FetchPort;
  private readonly localNotesEnabled: boolean;
  /** 表示専用の補足説明（カタログ・保存には書かない）。 */
  private notes: LocalNotes = new Map();
  private readonly gate = new BusyGate({ onBusy: (b) => this.setBusy(b) });
  private sync: CatalogSync | null = null;
  /** sharedモード: 直近の確認が失敗したか（有効な旧版は維持して表示する）。 */
  private sharedFailed = false;
  /** sharedモード: 有効な候補が無く/api/catalogが503（準備中の可能性）。自動再確認はしない。 */
  private sharedPreparing = false;
  /** 起動時の共通キャッシュ確認が終わったか（終わるまで自動追加しない）。 */
  private initialSyncSettled = false;
  private refill: CatalogRefill | null = null;
  /** 長期作品DBの読込状態（sharedで/api/libraryが使えた時だけ）。判断は従来どおりIndexedDB。 */
  private library: LibraryFeed | null = null;
  /** 起動時の/api/library初回読込中。 */
  private libraryStarting = false;
  /** 長期DBを最後まで読んだ後の従来カタログ確認（1回だけ）。 */
  private legacyChecked = false;
  /** IndexedDBから読んだままのsnapshot（library表示の重ね合わせ前）。 */
  private baseSnap: Snapshot | null = null;
  private libraryApplyTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly libraryStatusEl: HTMLElement = h('div', { class: 'refill-status library-status', 'data-fid': 'library-status', 'aria-live': 'polite' });
  private refillTimer: ReturnType<typeof setTimeout> | null = null;
  private refillRetries = 0;
  /** 件数の近くに出す追加取得の状態（通知欄とは別。再描画でも同じ要素を使う）。 */
  private readonly refillStatusEl: HTMLElement = h('p', { class: 'refill-status', 'data-fid': 'refill-status', 'aria-live': 'polite' });

  /** 初回訪問時だけの短いスワイプ案内（表示専用・モード別に1回）。 */
  private readonly firstHint: FirstSwipeHint;
  /** 「寄る」を開始した作品と開始時刻。再描画（補充・展開など）では最初からやり直さず続きから描く。 */
  private readonly posterPushStarted = new Map<WorkKey, number>();
  /** 「寄る」を使うか（メニューで切替・標準オン）。保存不可でもこのページ内では有効。 */
  private posterZoom = readPosterZoom(defaultPrefStorage());
  /** YouTube予告編の自動再生モード（メニューで変更。再生側はTRAILER_MODE_EVENTで追従する）。 */
  private trailerMode: TrailerMode = readTrailerMode(defaultPrefStorage());
  /** 「探す」現在カードの予告編（常に最大1つ。対象外・3秒未満はYouTubeへ通信しない）。 */
  private readonly trailer = new TrailerController(defaultTrailerEnv((t) => this.trailerAllowedFor(t)));
  /** 直近に描いた現在カードのポスター（再オン時にその場で開始するため）。 */
  private posterPushCurrent: { readonly key: WorkKey; readonly poster: HTMLElement } | null = null;
  /** 次の1枚だけのポスター先読み（既存のポスターCDNのみ・上流APIは呼ばない）。同じURLは重ねない。 */
  private prefetchedPoster: HTMLImageElement | null = null;
  private prefetchedPosterSrc = '';

  private readonly view: HTMLElement;
  private readonly actions: HTMLElement;
  private readonly live: HTMLElement;
  private readonly nav: HTMLElement;
  private readonly settingsButton: HTMLButtonElement;
  private readonly noticesButton: HTMLButtonElement;
  /** 上部（ヘッダー＋一覧の絞り込み）と下部帯の追従状態・高さを測り直す。 */
  private measureChrome: (() => void) | null = null;

  constructor(
    private readonly root: HTMLElement,
    options: AppOptions = {},
  ) {
    this.mode = options.mode ?? 'demo';
    this.fetchPort = options.fetch ?? ((input, init) => fetch(input, init));
    this.localNotesEnabled = options.localNotes === true;
    // 初回案内の終了（時間切れ・入力）で予告編の3秒待機を自動で始める。
    this.firstHint = new FirstSwipeHint({ mode: this.mode, onDone: () => this.trailer.evaluate() });
    // スマホ（狭いタッチ端末）でもスキップ・あとで観るボタンを常に表示する設定（メニューで切替）。
    root.classList.toggle(SHOW_ACTIONS_CLASS, readShowActions(defaultPrefStorage()));
    // ヘッダー右は線画アイコンだけ（名前はaria-label、タップ領域44px）。
    this.settingsButton = h(
      'button',
      {
        type: 'button', class: 'header-button', 'data-fid': 'settings', 'data-lock': true, 'aria-haspopup': 'dialog',
        'aria-label': 'メニュー', title: 'メニュー', onclick: () => this.openSettings(),
      },
      icon('menu'),
    );
    // 案内（お知らせ等）は記録DBを使わないので、処理中・DB障害中でも開ける（data-lockなし）。
    this.noticesButton = h(
      'button',
      {
        type: 'button', class: 'header-button', 'data-fid': 'notices', 'aria-haspopup': 'dialog',
        'aria-label': 'お知らせ', title: 'お知らせ', onclick: () => this.openInfo('notices', this.noticesButton),
      },
      icon('bell'),
    );
    this.view = h('div', { class: 'view' });
    this.actions = h('div', { class: 'actions' });
    this.live = h('p', { class: 'live', 'aria-live': 'polite', role: 'status' });
    this.nav = h('nav', { class: 'tabs', 'aria-label': '画面' });
    root.replaceChildren(
      h(
        'header',
        { class: 'top' },
        h(
          'div',
          { class: 'brand' },
          // 黒猫＋アトミルのSVGロゴ（viewBox 1040×256、幅140px・縦横比維持）。名称はaltで読み上げる。
          // ロゴはボタン（クリック・Enter/Spaceで探すTOPへ）。名前はimgのaltで「アトミル」のまま。
          h(
            'h1',
            { class: 'logo' },
            h(
              'button',
              { type: 'button', class: 'logo-button', 'data-fid': 'home', title: '探すのトップへ', onclick: () => this.goHome() },
              h('img', { src: '/brand/atomiru.svg', alt: 'アトミル', width: 140, height: 34, decoding: 'async' }),
            ),
            // 起動後もサイトの見出しをDOMに残す（ボタンの名前は「アトミル」のまま。見た目の高さは変えない）。
            h('span', { class: 'visually-hidden', 'data-fid': 'site-title' }, ABOUT_TITLE.replace(/^アトミル/, '')),
          ),
          // 使い方の短い説明も起動後に残す（上部の見た目・カード寸法は変えない。詳しくはメニューの「アトミルとは」）。
          h('p', { class: 'visually-hidden', 'data-fid': 'site-lead' }, ABOUT_LEAD),
          // 架空デモのビルドだけ開発用の表示を残す。通常（共通）モードは名称だけ。
          this.mode === 'demo' ? h('p', { class: 'dev-notice' }, '開発用・架空データ') : null,
        ),
        h('div', { class: 'header-actions' }, this.mode === 'shared' ? timelineLink() : null, this.noticesButton, this.settingsButton),
      ),
      this.view,
      h('div', { class: 'dock' }, h('div', { class: 'status-row' }, this.live), this.nav),
    );
    // 文字拡大（ルート200%等）で下部帯が画面の大部分を占めるなら、stickyを解除して本文を覆わない。
    // 文字は縮めず、帯は文書の末尾に置く（スクロールで戻る・スキップ・あとで観るに届く）。
    const dock = root.querySelector<HTMLElement>('.dock');
    const top = root.querySelector<HTMLElement>('.top');
    // 一覧の上部追従（ヘッダー＋絞り込み・ランダム）。低い画面・文字拡大で画面の4割を超えるなら追従をやめ、
    // 一覧を覆わない。追従中はfocus移動のスクロールが上下の帯に隠れないよう scroll-padding を合わせる。
    this.measureChrome = (): void => {
      if (!top) return;
      const topH = top.offsetHeight;
      root.style.setProperty('--top-h', `${topH}px`);
      const sticky = root.querySelector<HTMLElement>('.shelf-sticky');
      const list = root.classList.contains('shelf-list');
      const tall = list && topH + (sticky?.offsetHeight ?? 0) > window.innerHeight * 0.4;
      if (root.classList.contains('chrome-tall') !== tall) root.classList.toggle('chrome-tall', tall);
      const pinned = list && getComputedStyle(top).position === 'sticky';
      const html = document.documentElement.style;
      html.scrollPaddingTop = pinned ? `${topH + (sticky?.offsetHeight ?? 0) + 8}px` : '';
      const dockPinned = dock !== null && getComputedStyle(dock).position === 'sticky';
      html.scrollPaddingBottom = dockPinned ? `${dock.offsetHeight + 8}px` : '';
    };
    const checkDock = (): void => {
      if (!dock) return;
      const tall = dock.offsetHeight > window.innerHeight * 0.3;
      if (root.classList.contains('dock-tall') !== tall) root.classList.toggle('dock-tall', tall);
      this.measureChrome?.();
    };
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(checkDock);
      if (dock) ro.observe(dock);
      if (top) ro.observe(top);
    }
    window.addEventListener('resize', checkDock);
    checkDock();
    // 書体の読み込み完了（swapで差し替わった後）に、あらすじのはみ出しを測り直す。
    onFontsLoaded(() => {
      requestAnimationFrame(() => this.measureOverview?.());
    });
    root.dataset['ready'] = 'true';

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void this.tick();
    });
    window.addEventListener('popstate', () => this.onPopState());
    document.addEventListener('keydown', (e) => this.onGlobalKey(e));

    // ソフトキーボード等で表示領域が大きく縮んだら、下部帯のstickyを解除して本文を覆わない。
    const vv = window.visualViewport;
    if (vv) {
      const update = (): void => {
        root.classList.toggle('viewport-squeezed', vv.height < window.innerHeight * 0.75 || vv.height < 420);
        this.measureChrome?.();
      };
      vv.addEventListener('resize', update);
      update();
    }
  }

  // ---------- 起動・同期 ----------

  async start(): Promise<void> {
    this.render();
    // 補足説明は起動時に1回だけ、DBを開くのと並行して読む（短い時間切れ付き・失敗は無視）。
    const notesLoad = this.localNotesEnabled ? loadLocalNotes(this.fetchPort) : null;
    try {
      this.storage = await openMiruStorage({
        dbName: dbNameForMode(this.mode),
        onClosed: () => {
          this.storage = null;
          this.dbProblem = 'closed';
          this.undo = null;
          this.render();
        },
      });
    } catch (e) {
      this.dbProblem = isStorageError(e, 'blocked') ? 'blocked' : 'unavailable';
      this.loading = false;
      this.render();
      return;
    }
    if (this.mode === 'demo') await this.ensureDemoCatalog();
    await this.cleanup();
    if (notesLoad) this.notes = await notesLoad;
    // sharedでもDBの有効catalogを先に表示してから、共通キャッシュを1回だけ確認する。
    await this.refresh();
    if (this.mode === 'shared') {
      const storage = this.storage;
      if (storage) {
        this.sync = new CatalogSync({
          storage,
          fetch: this.fetchPort,
          now: () => Date.now(),
          exclusive: this.gate,
          onAdopted: () => {
            // 新しい版の採用でUndoを解除し、表示対象は保存済みの固定順列から選び直す。
            // 長期DB表示中は短期版を補助に使うだけなので、表示中のカードは変えない。
            this.undo = null;
            if (this.library) return;
            this.currentKey = null;
            this.expandedKey = null;
          },
        });
        this.refill = new CatalogRefill({
          storage,
          fetch: this.fetchPort,
          now: () => Date.now(),
          exclusive: this.gate,
          onStatus: (s) => this.renderRefillStatus(s),
        });
        // 長期作品DBを優先する（正常時は/api/catalogを並行取得しない）。使えなければ従来の確認へ。
        if (await this.startLibrary()) return;
      }
      void this.checkShared();
    }
  }

  /** /api/libraryの初回ページを読む。使えればtrue（以後はページ単位で読み足す）。 */
  private async startLibrary(): Promise<boolean> {
    this.libraryStarting = true;
    this.render();
    let ok = false;
    try {
      const decided = new Set(this.baseSnap?.decisions.map((d) => d.key) ?? []);
      const r = await LibraryFeed.start({ fetch: this.fetchPort, now: () => Date.now() }, decided);
      if (r.kind === 'ok') {
        this.library = r.feed;
        this.sharedFailed = false;
        this.sharedPreparing = false;
        this.catalogProblem = false;
        this.initialSyncSettled = true;
        ok = true;
      }
    } catch {
      ok = false;
    } finally {
      this.libraryStarting = false;
    }
    if (!ok) return false;
    this.applyLibrary();
    this.scheduleRefill();
    return true;
  }

  /** 長期DB表示: IndexedDBのsnapshotに、読込済みの作品・順列・画像設定・鮮度を重ねる（判断・保存棚はそのまま）。 */
  private overlay(raw: Snapshot): Snapshot {
    const lib = this.library;
    if (!lib) return raw;
    const nowMs = Date.now();
    const rawLive = raw.catalog !== null && raw.order !== null && ['fresh', 'waiting', 'stale'].includes(raw.freshness?.status ?? '');
    // 従来の短期版（最後まで見た後の追加取得分を含む）は、長期DBに無い作品だけ後ろに続ける。
    const extra = rawLive ? (raw.catalog?.items ?? []) : [];
    const extraKeys = rawLive ? (raw.order?.keys ?? []) : [];
    const catalog = lib.catalog(extra);
    const freshness = getFreshness(catalog, nowMs);
    if (freshness.status === 'expired') return { ...raw, catalog: null, order: null, freshness: null };
    const img = catalog.imageConfig;
    const imgExp = parseIsoDateTime(img?.expiresAt ?? '');
    const imageConfig = img && imgExp !== null && nowMs < imgExp ? img : raw.imageConfig;
    return { ...raw, catalog, order: lib.order(extraKeys), freshness, imageConfig };
  }

  /** snapshotを差し替える。引き直した順列には、追加された作品を末尾に足して保つ（表示中のカードと順番を変えない）。 */
  private setSnap(raw: Snapshot): void {
    this.baseSnap = raw;
    // 長期DBのcontext（短期版の日時）が期限切れになったら重ね合わせをやめ、従来の確認（もう一度確認）へ戻す。
    if (this.library && getFreshness(this.library.context, Date.now()).status === 'expired') {
      this.library = null;
      this.libraryStatusEl.replaceChildren();
    }
    const snap = this.overlay(raw);
    this.snap = snap;
    const order = snap.order;
    const deck = this.deck;
    if (order && deck && deck.catalogVersion === order.catalogVersion && deck.keys.length !== order.keys.length) {
      const have = new Set(deck.keys);
      const add = order.keys.filter((k) => !have.has(k));
      const all = new Set(order.keys);
      this.deck = { catalogVersion: deck.catalogVersion, keys: [...deck.keys.filter((k) => all.has(k)), ...add] };
    }
  }

  /** 読み足したページを表示へ反映する。判断の保存中・ドラッグ中は終わってから（保存完了時のrefreshでも反映される）。 */
  private applyLibrary(): void {
    if (!this.baseSnap) return;
    if (this.busy || this.root.querySelector('.dragging')) {
      if (this.libraryApplyTimer === null) {
        this.libraryApplyTimer = setTimeout(() => {
          this.libraryApplyTimer = null;
          this.applyLibrary();
        }, 300);
      }
      return;
    }
    this.setSnap(this.baseSnap);
    this.render();
  }

  /**
   * 長期DBの次ページ。残り（絞り込み後の未判断）が閾値以下なら読む。続きがある間はtrue（従来の追加取得はしない）。
   * 最後まで読んだらfalseを返し、従来の短期版の確認・ジャンル追加取得へ進む。
   */
  private async runLibraryPage(): Promise<boolean> {
    const lib = this.library;
    if (!lib) return false;
    const remaining = this.visibleQueue().length;
    if (lib.nextBefore !== null) {
      if (lib.shouldAutoLoad(remaining)) await this.loadLibraryPage(false);
      else this.renderLibraryStatus();
      return true;
    }
    this.renderLibraryStatus();
    // B級映画は長期DBだけが出どころ。最後まで読んだら短期版・汎用追加取得へ進まない。
    if (this.genre === B_MOVIE_GENRE_LABEL) return true;
    if (remaining > REFILL_THRESHOLD || !this.sync) return true;
    if (!this.legacyChecked) {
      // 最後まで見たときだけ従来の短期版を1回読み、そのジャンル追加取得を使えるようにする。
      this.legacyChecked = true;
      await this.sync.check();
      await this.gate.run(async () => {
        await this.cleanup();
        await this.refresh();
      });
    }
    return false;
  }

  private async loadLibraryPage(manual: boolean): Promise<void> {
    const lib = this.library;
    if (!lib || lib.loading) return;
    const decided = new Set(this.snap?.decisions.map((d) => d.key) ?? []);
    const pending = lib.loadMore(decided, manual);
    this.renderLibraryStatus();
    const st = await pending;
    this.applyLibrary();
    this.renderLibraryStatus();
    // まだ少なければ続きへ（連続上限・同じカーソルの再要求なしで有限）。
    if (st === 'added' || st === 'none' || st === 'end') this.scheduleRefill(100);
  }

  /** 長期DBの読込状態。追加の成功は件数で分かるため表示しない。 */
  private renderLibraryStatus(): void {
    const el = this.libraryStatusEl;
    const lib = this.library;
    el.replaceChildren();
    if (!lib) return;
    if (lib.loading) {
      el.append(h('p', {}, '続きの候補を読み込んでいます…'));
      return;
    }
    if (this.loading || this.dbProblem || !this.canExplore()) return;
    const remaining = this.visibleQueue().length;
    if (!lib.needsManualContinue(remaining)) return;
    el.append(
      h('p', {}, lib.failed ? '続きの候補を読み込めませんでした' : 'この条件の候補が少ないため、自動の読み込みを止めました'),
      h(
        'button',
        { type: 'button', class: 'btn', 'data-fid': 'library-more', onclick: () => void this.loadLibraryPage(true) },
        lib.failed ? 'もう一度読み込む' : 'さらに候補を読み込む',
      ),
    );
  }

  /** 共通キャッシュを1回確認する（起動時と「もう一度確認」だけ）。同時要求はCatalogSyncが1つにまとめる。 */
  private async checkShared(): Promise<void> {
    const sync = this.sync;
    if (!sync) return;
    const joined = sync.isChecking;
    // 既に候補一覧を持っていた場合だけ「更新しました」と案内する（初回取得では案内しない）。
    const hadCatalog = !!this.snap?.catalog;
    const pending = sync.check();
    this.render();
    const outcome = await pending;
    if (joined) return;
    this.applySyncOutcome(outcome, hadCatalog);
    await this.gate.run(async () => {
      await this.cleanup();
      await this.refresh();
    });
    if (outcome.kind === 'error') this.sharedPreparing = outcome.reason === 'http-status' && outcome.status === 503 && !this.snap?.catalog;
    else this.sharedPreparing = false;
    this.initialSyncSettled = true;
    if (!this.busy) this.render();
    this.scheduleRefill();
  }

  private applySyncOutcome(o: SyncOutcome, hadCatalog: boolean): void {
    if (o.kind === 'error') {
      this.sharedFailed = true;
      this.catalogProblem = true;
      this.announce('最新の候補を確認できませんでした。保存済みの候補があればそのまま表示します');
      return;
    }
    this.sharedFailed = false;
    this.sharedPreparing = false;
    this.catalogProblem = false;
    if (o.kind === 'adopted' && hadCatalog) this.announce('新しい候補に更新しました');
  }

  /**
   * 自動追加取得の予約（デバウンス）。探す画面・表示中・起動時確認の完了後・有効な共通カタログだけ。
   * 判断/絞り込み/起動時確認/探すへの切替のあとに呼ぶ。送るかどうかはCatalogRefillが版×種類で1回に絞る。
   */
  private scheduleRefill(delayMs = 250, retry = false): void {
    if (!this.refill || this.mode !== 'shared') return;
    // 外からの予約（条件・判断の変化）は再予約回数を数え直す。通信中/クールダウン中の再予約だけ有限回数える。
    if (!retry) this.refillRetries = 0;
    if (this.refillTimer !== null) clearTimeout(this.refillTimer);
    this.refillTimer = setTimeout(() => {
      this.refillTimer = null;
      void this.runRefill();
    }, delayMs);
  }

  private async runRefill(): Promise<void> {
    const refill = this.refill;
    if (!refill || !this.snap?.catalog || !this.snap.order) return;
    if (!this.initialSyncSettled || this.sync?.isChecking || this.loading || this.dbProblem) return;
    if (this.screen !== 'discover' || this.detailKey || document.visibilityState === 'hidden') return;
    if (this.isDemo || !this.canExplore() || this.limitReached) return;
    // 長期DB表示中は続きのページを優先し、最後まで読んだ後だけ従来の追加取得（端末の短期版が対象）へ進む。
    if (this.library && (await this.runLibraryPage())) return;
    if (this.genre === B_MOVIE_GENRE_LABEL) return;
    const snap = this.library ? this.baseSnap : this.snap;
    if (!snap?.catalog || !snap.order) return;
    if (this.library && !['fresh', 'waiting', 'stale'].includes(snap.freshness?.status ?? '')) return;
    // ジャンル指定中はジャンル適用後の実際の未判断数で判定し、ジャンルIDを添える。全件なら従来どおり種類だけ。
    const genreId = genreRefillId(this.genre, this.filter);
    const req: RefillRequest = {
      version: snap.catalog.version,
      filter: this.filter,
      remaining: this.visibleQueue().length,
      ...(genreId !== null ? { genreId } : {}),
    };
    const pending = refill.maybeRefill(req);
    if (!pending) {
      // 通信中・クールダウン中に条件が変わった場合、新しい条件での補充を失わないよう有限回だけ再予約する。
      const wait = refill.deferMs(req);
      if (wait !== null && this.refillRetries < REFILL_MAX_RETRIES) {
        this.refillRetries++;
        this.scheduleRefill(wait + 100, true);
      }
      return;
    }
    const status = await pending;
    if (status.kind !== 'added' && status.kind !== 'none') return;
    // 判断の保存中ならその完了時のrefreshが新しい順列を読む。ドラッグ中は終わってから描画する。
    if (!this.busy && !this.root.querySelector('.dragging')) await this.refresh();
    if (status.kind === 'added') this.scheduleRefill(REFILL_COOLDOWN_MS + 100);
  }

  private renderRefillStatus(s: RefillStatus = this.refill?.status ?? { kind: 'idle' }): void {
    const el = this.refillStatusEl;
    el.replaceChildren();
    el.className = `refill-status refill-${s.kind}`;
    switch (s.kind) {
      case 'loading':
        el.append('候補を追加しています…');
        break;
      // 追加成功は件数の更新で分かるため表示しない（空のまま=:emptyで場所も取らない）。
      case 'added':
        break;
      case 'none':
      case 'end':
        el.append('今は追加できる候補がありません');
        break;
      case 'limit':
        el.append('本日の候補追加の上限に達しました');
        break;
      // 401（未設定）も利用者には「今は使えない」とだけ伝える（設定ページやトークンの案内は出さない）。
      case 'unauthorized':
      case 'unavailable':
        el.append('候補の追加は現在利用できません');
        break;
      case 'error':
        el.append('候補を追加できませんでした');
        break;
      default:
        break;
    }
  }

  /**
   * 架空デモカタログをローカル生成して採用する（通信なし）。
   * JST日付の0時を基準に生成するので、同じ日は同じversion・同じ日時になり、起動ごとに更新しない。
   * 採用済みが同じ版なら何もしない。
   */
  private async ensureDemoCatalog(): Promise<void> {
    const storage = this.storage;
    if (!storage) return;
    const nowMs = Date.now();
    const today = toJstDate(nowMs);
    const dayStart = Date.parse(`${today}T00:00:00+09:00`);
    try {
      const snap = await storage.readSnapshot();
      if (snap.catalog?.version === `demo-${today}`) {
        this.catalogProblem = false;
        return;
      }
      await storage.adoptCatalog(makeDemoCatalog(dayStart));
      this.catalogProblem = false;
    } catch (e) {
      // 同日別版・古い版の拒否は既存の採用済みを使い続ける。読めない場合はrefreshで表示する。
      this.catalogProblem = !isStorageError(e, 'catalog-rejected');
      if (isStorageError(e, 'closed') || isStorageError(e, 'unavailable')) this.dbProblem = 'unavailable';
    }
  }

  private async cleanup(): Promise<void> {
    try {
      await this.storage?.cleanupExpired();
    } catch {
      /* 清掃失敗は表示を止めない */
    }
  }

  private async refresh(): Promise<void> {
    const storage = this.storage;
    if (!storage) {
      this.loading = false;
      this.render();
      return;
    }
    try {
      this.setSnap(await storage.readSnapshot());
      this.dbProblem = null;
    } catch (e) {
      this.dbProblem = isStorageError(e, 'blocked') ? 'blocked' : 'unavailable';
      // 最新状態を確認できないため、取消を成功扱いで残さない。
      this.undo = null;
    }
    this.loading = false;
    if (this.snap) {
      if (!this.filterLoaded) {
        this.filter = this.snap.filter;
        this.filterLoaded = true;
      }
      if (this.undo && this.undo.record.afterToken !== this.snap.mutationToken) {
        this.undo = null;
        this.announce('別の画面で変更されたため取り消せません。最新の状態に合わせました');
      }
    }
    this.scheduleTimer();
    this.render();
  }

  /** 期限タイマー/画面復帰: 日付が変わればデモを再生成し、期限切れを掃除して表示を更新。 */
  private async tick(): Promise<void> {
    if (this.busy) {
      this.scheduleTimer(1000);
      return;
    }
    if (!this.storage) return;
    this.setBusy(true);
    try {
      if (this.mode === 'demo') await this.ensureDemoCatalog();
      await this.cleanup();
      await this.refresh();
    } finally {
      this.setBusy(false);
    }
  }

  private scheduleTimer(forceMs?: number): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    const now = Date.now();
    let delay = forceMs;
    if (delay === undefined) {
      const cands: number[] = [];
      const cat = this.snap?.catalog;
      if (cat) {
        const src = parseIsoDateTime(cat.sourceFetchedAt);
        if (src !== null) cands.push(src + FRESH_MS, src + WAITING_UNTIL_MS, src + MAX_CATALOG_AGE_MS);
        for (const v of [cat.freshUntil, cat.expiresAt]) {
          const t = parseIsoDateTime(v);
          if (t !== null) cands.push(t);
        }
      }
      const img = parseIsoDateTime(this.snap?.imageConfig?.expiresAt ?? '');
      if (img !== null) cands.push(img);
      for (const m of this.snap?.savedMetadata.values() ?? []) {
        const t = parseIsoDateTime(m.expiresAt);
        if (t !== null) cands.push(t);
      }
      // デモは翌日のJST 0時に新しい版をローカル生成する。
      // sharedモードは期限表示の更新だけで、タイマーからfetchしない。
      if (this.mode === 'demo') {
        const tomorrow = Date.parse(`${toJstDate(now)}T00:00:00+09:00`) + 24 * 3600_000;
        cands.push(tomorrow);
      }
      const next = Math.min(...cands.filter((t) => t > now));
      if (!Number.isFinite(next)) return;
      delay = next - now + 500;
    }
    this.timer = setTimeout(() => void this.tick(), Math.min(Math.max(delay, 0), MAX_TIMEOUT));
  }

  // ---------- 派生状態 ----------

  /**
   * 作品情報Map。時刻未確認（unverified）ではstorageが時計警告用にcatalog本体を返すが、
   * その作品情報は棚・カードに使わない（棚はIDと有効な保存metadataだけで表示する）。
   */
  private get works(): Map<WorkKey, Work> {
    if (!this.canExplore()) return new Map();
    return new Map(this.snap?.catalog?.items.map((w) => [w.key, w]) ?? []);
  }

  private get isDemo(): boolean {
    return isDemoCatalogVersion(this.snap?.catalog ?? null);
  }

  private get limitReached(): boolean {
    return (this.snap?.counts.total ?? 0) >= MAX_DECISIONS;
  }

  private canExplore(): boolean {
    const s = this.snap?.freshness?.status;
    return s === 'fresh' || s === 'waiting' || s === 'stale';
  }

  private queue(filter: Filter): WorkKey[] {
    const snap = this.snap;
    if (!snap?.catalog || !snap.order) return [];
    return buildQueue({
      orderKeys: this.orderKeys(),
      works: this.works,
      filter,
      decidedKeys: new Set(snap.decisions.map((d) => d.key)),
    });
  }

  /** 探索に使う順列。引き直した順列が今の版に合う間はそれを、そうでなければ保存済み順列を使う。 */
  private orderKeys(): readonly WorkKey[] {
    const order = this.snap?.order;
    if (!order) return [];
    const deck = this.deck;
    if (deck && deck.catalogVersion === order.catalogVersion && deck.keys.length === order.keys.length) return deck.keys;
    return order.keys;
  }

  /**
   * 種類・ジャンルの実変更の直後に呼ぶ。新しい条件の未判断候補だけを引き直し、
   * 2件以上なら今の作品とは別の候補から始める（1件ならそのまま、0件は既存の空表示）。
   * 判断の記録・保存済み順列・通信には触れない。
   */
  private reshuffleDeck(): void {
    const order = this.snap?.order;
    if (!order || !this.snap?.catalog) return;
    const queue = this.visibleQueue();
    if (queue.length === 0) return;
    const keys = reshuffleQueue(this.orderKeys(), queue, this.currentKey);
    this.deck = { catalogVersion: order.catalogVersion, keys };
    this.currentKey = keys[0] ?? null;
  }

  /** 種類フィルターとジャンルのAND。自動追加の判定にもこの件数を使う（ジャンル指定なしなら種類だけと同じ）。 */
  private visibleQueue(): WorkKey[] {
    const q = this.queue(this.filter);
    if (this.genre === NO_GENRE) return q;
    const works = this.works;
    return q.filter((k) => matchesGenre(works.get(k)?.genreIds, this.genre));
  }

  /**
   * 今回読み込んだ有効な候補の総数（種類を問わず1作品1件。アニメの重複計上なし）。
   * カタログ未読込・DB障害中はnull（0と誤表示しない）。
   */
  private loadedCount(): number | null {
    const snap = this.snap;
    if (this.loading || this.dbProblem || !snap?.catalog || !snap.order) return null;
    return buildQueue({ orderKeys: snap.order.keys, works: this.works, filter: 'all', decidedKeys: new Set() }).length;
  }

  /**
   * 設定画面の作品数（探すTOPには出さない）。全体（長期DBのみ）・読み込み済み・読み込み済みの未判断（全種類）と、
   * 絞り込み中だけ選択中の種類・ジャンルで未判断の件数（いずれも表示中の1枚を含む）。
   */
  private workCounts(): WorkCounts {
    const loaded = this.loadedCount();
    if (loaded === null) return { state: this.loading ? 'loading' : 'unavailable' };
    const parts = [this.filter === 'all' ? null : FILTER_LABELS[this.filter], this.genre === NO_GENRE ? null : this.genre].filter(
      (p): p is string => Boolean(p),
    );
    return {
      state: 'ready',
      library: this.library !== null,
      total: this.library ? this.library.total : loaded,
      loaded,
      remaining: this.queue('all').length,
      scope: parts.length ? parts.join('・') : null,
      remainingInScope: this.visibleQueue().length,
    };
  }

  private shelfEntries(): ShelfEntry[] {
    const snap = this.snap;
    if (!snap) return [];
    const works = this.works;
    return snap.decisions
      .filter((d) => d.status === 'saved')
      .map((d) => {
        const work = works.get(d.key) ?? null;
        const meta = snap.savedMetadata.get(d.key) ?? null;
        const title = work ? work.title : meta ? meta.title : null;
        return {
          key: d.key,
          updatedAt: d.updatedAt,
          work,
          meta,
          title,
          isJapaneseAnime: work ? work.isJapaneseAnime : meta ? meta.isJapaneseAnime : null,
          posterPath: work ? work.posterPath : meta ? meta.posterPath : null,
        };
      })
      .sort((a, b) => {
        const ta = parseIsoDateTime(a.updatedAt) ?? 0;
        const tb = parseIsoDateTime(b.updatedAt) ?? 0;
        if (ta !== tb) return tb - ta;
        return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
      });
  }

  // ---------- 通知・ロック ----------

  private announce(text: string): void {
    this.notice = text;
    this.setLive(text);
  }

  /** 探すの判断結果・判断中の文はaria-liveだけで通知し、視覚的には場所を取らない（エラー等は見せる）。 */
  private setLive(text: string): void {
    this.live.textContent = text;
    const quiet =
      this.screen === 'discover' &&
      (text === '保存中…' || (this.undo !== null && text === this.undo.label));
    this.live.classList.toggle('live-quiet', quiet);
  }

  private setBusy(busy: boolean, text?: string): void {
    this.busy = busy;
    this.gate.set(busy);
    for (const el of this.root.querySelectorAll<HTMLButtonElement | HTMLInputElement>('[data-lock]')) {
      el.disabled = busy || el.dataset['lockedOff'] === 'true';
    }
    this.root.toggleAttribute('aria-busy', busy);
    if (text !== undefined) this.setLive(text);
    if (!busy) {
      this.settingsButton.disabled = false;
      this.setLive(this.undo ? this.undo.label : this.notice);
      // busy中の再描画で無効だったため戻せなかったフォーカスを、解除後に戻す。
      const fid = this.pendingFocus;
      this.pendingFocus = null;
      const active = document.activeElement;
      if (fid && (active === null || active === document.body || !this.root.contains(active))) {
        const el = this.root.querySelector<HTMLElement>(`[data-fid="${CSS.escape(fid)}"]`);
        if (el && !(el as HTMLButtonElement).disabled) el.focus({ preventScroll: true });
      }
      // busy中に登録したカード（判断直後の次カード等）は条件不成立で待機を始めていないため、解除直後に再評価する。
      this.trailer.evaluate();
    }
  }

  private errorText(e: unknown): string {
    if (isStorageError(e)) {
      switch (e.code) {
        case 'conflict':
          return '別の画面で変更されたため、最新の状態に合わせました。もう一度操作してください';
        case 'limit':
          return `記録の上限（${MAX_DECISIONS.toLocaleString('ja-JP')}件）に達しました。メニュー→データ管理から書き出し・スキップ見直しができます`;
        case 'quota':
          return 'この端末に保存できませんでした（空き容量不足）。書き出しや記録の整理をお試しください';
        case 'closed':
        case 'blocked':
          return 'データベースが別の画面で更新されました。ページを再読み込みしてください';
        case 'not-found':
          return '対象の記録が見つかりませんでした。最新の状態に合わせました';
        default:
          return 'この端末に保存できませんでした。記録は変更されていません';
      }
    }
    return 'この端末に保存できませんでした。記録は変更されていません';
  }

  // ---------- 操作 ----------

  /** 判断を受け付けなかった/失敗した時、カードを中央へ戻す（CSSのtransitionでばね戻り）。 */
  private restCard(card: HTMLElement | undefined): void {
    if (!card) return;
    card.classList.remove('leaving');
    card.style.transform = '';
    for (const el of [card, card.parentElement]) {
      if (!el) continue;
      delete el.dataset['lean'];
      delete el.dataset['armed'];
      el.style.removeProperty('--swipe-strength');
    }
  }

  /** 次に出るカードの見た目だけの下敷き（inert・id/操作なし・画像は既存CDNのみ）。 */
  private nextKeyAfter(currentKey: WorkKey): WorkKey | null {
    const q = this.visibleQueue();
    const i = q.indexOf(currentKey);
    return (i >= 0 ? q[i + 1] : undefined) ?? null;
  }

  private nextPeek(currentKey: WorkKey): HTMLElement | null {
    const next = this.nextKeyAfter(currentKey);
    const work = next ? this.works.get(next) : undefined;
    if (!work) return null;
    const peek = h(
      'div',
      { class: 'ticket ticket-peek', 'aria-hidden': 'true', 'data-peek': work.key },
      this.posterEl(work.id, work.posterPath, work.title, 'card-poster'),
      h('div', { class: 'ticket-body' }, h('p', { class: 'card-title' }, work.title || '作品名未登録')),
    );
    peek.inert = true;
    return peek;
  }

  /**
   * 離した位置（offset）から判断方向の画面外まで、傾きと色を保ったまま投げるように送り出す（flyOutPlan）。
   * 中断・非表示でも必ず有限時間で解決する。
   */
  private flyOut(card: HTMLElement, decision: SwipeDecision, offset: number): { done: Promise<void>; cancel: () => void } {
    const dir = decision === 'save' ? 1 : -1;
    const stage = card.parentElement;
    card.dataset['lean'] = decision;
    card.dataset['armed'] = 'true';
    card.style.setProperty('--swipe-strength', '1');
    if (stage) {
      // 背景の色は次のカードの下敷きに譲る（無い場合はフェードで消える）。
      delete stage.dataset['lean'];
      delete stage.dataset['armed'];
      stage.style.removeProperty('--swipe-strength');
    }
    card.classList.add('leaving');
    const rect = card.getBoundingClientRect();
    const plan = flyOutPlan({
      dir,
      offset,
      rectLeft: rect.left,
      rectWidth: rect.width,
      cardWidth: card.offsetWidth || rect.width,
      cardHeight: card.offsetHeight || rect.height,
      viewportWidth: document.documentElement.clientWidth || window.innerWidth,
    });
    const { duration } = plan;
    const anims: Animation[] = [];
    try {
      anims.push(card.animate([{ transform: plan.from }, { transform: plan.to }], { duration, easing: plan.easing, fill: 'forwards' }));
      const badge = card.querySelector<HTMLElement>('.swipe-badge');
      if (badge) {
        anims.push(badge.animate([{ opacity: 1 }, { opacity: 1, offset: 0.7 }, { opacity: 0 }], { duration, fill: 'forwards' }));
      }
    } catch {
      /* WAAPI非対応時は即時 */
    }
    card.style.transform = plan.to;
    let timer = 0;
    const done = new Promise<void>((resolve) => {
      timer = window.setTimeout(resolve, duration + 160); // 非表示・中断でも必ず解決
      void Promise.all(anims.map((a) => a.finished)).then(
        () => resolve(),
        () => resolve(),
      );
    }).finally(() => window.clearTimeout(timer));
    return {
      done,
      cancel: () => {
        for (const a of anims) a.cancel();
      },
    };
  }

  private async decide(decision: SwipeDecision, card?: HTMLElement, offset = 0): Promise<void> {
    const storage = this.storage;
    const snap = this.snap;
    const key = this.currentKey;
    if (this.busy || !storage || !snap || !key || !this.canExplore()) {
      this.restCard(card);
      return;
    }
    if (this.limitReached) {
      this.restCard(card);
      this.announce(this.errorText({ code: 'limit' }));
      return;
    }
    // 判断の確定で予告編を破棄（スワイプ開始時はカード側の監視で既に破棄済み）。
    this.trailer.detach();
    const status: DecisionStatus = decision === 'save' ? 'saved' : 'skipped';
    const title = this.works.get(key)?.title || '作品名未登録';
    this.setBusy(true, '保存中…');
    const animate = card !== undefined && card.isConnected && !prefersReducedMotion();
    let peek: HTMLElement | null = null;
    let motion: { done: Promise<void>; cancel: () => void } | null = null;
    // 確定操作の時点で次の作品と「寄る」の開始時刻を取っておく（適用は保存成功時だけ）。
    const pushNext = animate ? { key: this.nextKeyAfter(key), startedAt: performance.now() } : null;
    if (card && animate) motion = this.flyOut(card, decision, offset);
    // 保存とアニメーションを並行し、両方が終わるまでbusyを保つ（速い書込みでも途中で消さない）。
    // 長期DBの作品は端末catalogに無いため、作品と元の取得日時を渡して棚の表示情報を作る（期限は元取得から）。
    const source = this.library?.entry(key);
    const save = storage.decide(key, status, snap.mutationToken, source ? { work: source.work, sourceFetchedAt: source.sourceFetchedAt } : undefined).then(
      (r) => ({ ok: true as const, r }),
      (e: unknown) => ({ ok: false as const, e }),
    );
    const result = await save;
    if (!result.ok) {
      // 失敗：送り出しを取り消して中央へ戻す（次のカードは見せない）。
      motion?.cancel();
      this.restCard(card);
    } else {
      // 保存が確定してから次のカードを下敷きに出す（失敗時に誤ったカードを見せない）。
      if (card && motion && card.isConnected) {
        peek = this.nextPeek(key);
        if (peek) {
          if (pushNext?.key && peek.dataset['peek'] === pushNext.key) this.peekPush(pushNext.key, peek, pushNext.startedAt);
          card.parentElement?.insertBefore(peek, card);
        }
      }
      await motion?.done;
    }
    if (result.ok) {
      const label = status === 'saved' ? `『${title}』をあとで観るに保存しました` : `『${title}』をスキップしました`;
      this.undo = { record: result.r.undo, label, restoreKey: key };
      this.expandedKey = null;
      // 下敷きで既に次のカードを見せた場合は入場アニメーションを重ねない（ちらつき防止）。
      this.enterNext = peek === null;
      this.announce(label);
      // sharedの探すで新しく「あとで観る」に保存できた時だけ、匿名で送りっぱなしにする（全員自動・設定なし）。
      if (shouldPostTimeline({ mode: this.mode, status })) {
        postTimelineEvent(this.fetchPort, key);
      }
      this.refill?.noteUserProgress();
      this.library?.noteUserProgress();
    } else {
      // 失敗した判断の後に前回のUndoを残すと、通知が前回の成功文言に戻り、取消対象も曖昧になる。
      this.undo = null;
      this.announce(this.errorText(result.e));
    }
    // snapshot更新・描画まで busy を保ち、古いカード/tokenでの再操作を防ぐ。
    try {
      await this.refresh();
    } finally {
      this.setBusy(false);
    }
    if (result.ok) this.keepCardTopVisible();
    this.scheduleRefill();
  }

  private async doUndo(): Promise<void> {
    const storage = this.storage;
    const u = this.undo;
    if (this.busy || !storage || !u) return;
    this.setBusy(true, '取り消し中…');
    try {
      await storage.undo(u.record);
      this.undo = null;
      this.currentKey = u.restoreKey;
      this.expandedKey = null;
      this.announce('前の作品に戻りました');
    } catch (e) {
      this.undo = null;
      this.announce(isStorageError(e, 'conflict') ? '別の画面で変更されたため取り消せません' : this.errorText(e));
    }
    try {
      await this.refresh();
    } finally {
      this.setBusy(false);
    }
    this.keepCardTopVisible();
    this.focusFid('card');
  }

  /**
   * 一覧の右上×／詳細の「あとで観るから消す」から開く削除確認。「消さない」が初期focusで、Escapeもキャンセル。
   * キャンセル時は×へfocusとスクロール位置を戻す。「消す」の時だけ1回removeSavedする。
   */
  private confirmRemove(entry: ShelfEntry, openerFid: string): void {
    if (this.busy || !this.storage || !this.snap || document.querySelector('dialog.remove-confirm')) return;
    const scrollY = window.scrollY;
    const keep = h('button', { type: 'button', class: 'btn', 'data-fid': 'remove-keep', autofocus: true }, '消さない');
    const ok = h('button', { type: 'button', class: 'btn danger', 'data-fid': 'remove-ok' }, '消す');
    const dialog = h(
      'dialog',
      { class: 'settings remove-confirm', 'aria-labelledby': 'remove-confirm-title', 'aria-describedby': 'remove-confirm-text' },
      h('h2', { id: 'remove-confirm-title', class: 'remove-confirm-title' }, this.entryTitle(entry)),
      h('p', { id: 'remove-confirm-text', class: 'remove-confirm-text' }, 'あとで観るから消しますか？'),
      h('div', { class: 'remove-confirm-actions' }, keep, ok),
    );
    let confirmed = false;
    keep.addEventListener('click', () => dialog.close());
    ok.addEventListener('click', () => {
      if (confirmed) return;
      confirmed = true;
      dialog.close();
    });
    dialog.addEventListener('cancel', (e) => {
      e.preventDefault();
      dialog.close();
    });
    dialog.addEventListener('close', () => {
      dialog.remove();
      window.scrollTo(0, scrollY);
      if (confirmed) {
        void this.removeSaved(entry, openerFid);
        return;
      }
      this.root.querySelector<HTMLElement>(`[data-fid="${CSS.escape(openerFid)}"]`)?.focus({ preventScroll: true });
    });
    document.body.append(dialog);
    dialog.showModal();
    keep.focus();
  }

  /** あとで観る一覧のポスター右上×（親の作品ボタンとは別要素。押しても詳細は開かない）。詳細は下部の通常ボタン。 */
  private removeButton(entry: ShelfEntry, fid: string): HTMLElement {
    return h('button', {
      type: 'button', class: 'poster-remove', 'data-fid': fid, 'data-lock': true, disabled: this.busy,
      'aria-haspopup': 'dialog', 'aria-label': `あとで観るから外す: ${this.entryTitle(entry)}`,
      onclick: ((ev: Event) => {
        ev.stopPropagation();
        this.confirmRemove(entry, fid);
      }) as EventListener,
    }, h('span', { class: 'poster-remove-dot', 'aria-hidden': 'true' }, icon('cross')));
  }

  /**
   * 確認で「消す」を選んだ後の削除（取り消しはできない）。
   * 成功後は一覧で次の作品（無ければ前の作品）へ、一覧が空になれば次の操作（作品を探す/すべてを見る）へfocusする。
   * 失敗時は押した×へfocusを戻す。
   */
  private async removeSaved(entry: ShelfEntry, openerFid: string): Promise<void> {
    const storage = this.storage;
    const snap = this.snap;
    if (this.busy || !storage || !snap) return;
    if (!this.detailKey) this.shelfScrollY = window.scrollY;
    // 削除前の表示順で隣の作品を決めておく。
    const shown = this.visibleShelf();
    const index = shown.findIndex((e) => e.key === entry.key);
    const neighbors = [shown[index + 1], shown[index - 1]].filter((e): e is ShelfEntry => e !== undefined && index >= 0);
    this.setBusy(true, '処理中…');
    let removed = false;
    try {
      await storage.removeSaved(entry.key, snap.mutationToken);
      removed = true;
      // 探すの取消対象も古くなるので解除する。
      this.undo = null;
      this.announce(`『${this.entryTitle(entry)}』をあとで観るから外しました`);
      this.closeDetail(false);
    } catch (e) {
      this.announce(this.errorText(e));
    }
    try {
      await this.refresh();
    } finally {
      this.setBusy(false);
    }
    if (!removed) {
      this.focusFid(openerFid);
      return;
    }
    if (this.detailKey || this.screen !== 'shelf') return;
    window.scrollTo(0, this.shelfScrollY);
    const target = [...neighbors.map((e) => `shelf-${e.key}`), 'shelf-empty-discover', 'shelf-see-all', 'shelf-heading'].find(
      (fid) => this.root.querySelector(`[data-fid="${CSS.escape(fid)}"]`) !== null,
    );
    if (target) this.focusFid(target);
  }

  private async changeFilter(filter: Filter): Promise<void> {
    if (this.busy || filter === this.filter) return;
    this.undo = null;
    this.filter = filter;
    this.expandedKey = null;
    this.library?.noteUserProgress();
    // 新しい種類に無い/合わないジャンル（例: 映画にTV専用のリアリティ）は解除する。
    const kept =
      genreKeptAfterKindChange(this.works.values(), this.genre, filter) ||
      (this.genre === B_MOVIE_GENRE_LABEL && this.bMovieGenreReachable(filter));
    const dropped = !kept ? this.genre : null;
    if (dropped !== null) this.genre = NO_GENRE;
    this.reshuffleDeck();
    this.announce(dropped !== null ? `この種類にないためジャンル「${dropped}」の指定を解除しました` : '');
    const storage = this.storage;
    if (!storage) {
      this.render();
      return;
    }
    // 設定書き込み中は判断・取消・画面切替を止める（書き込み中のtoken競合を避ける）。
    this.setBusy(true);
    this.render();
    try {
      await storage.setFilter(filter);
      await this.refresh();
    } catch {
      this.announce('絞り込みを端末に保存できませんでした（この画面では適用中）');
    } finally {
      this.setBusy(false);
    }
    this.scheduleRefill();
  }

  /** ジャンルの変更（端末に保存しない）。探すではジャンル適用後の残りで自動追加を予約する。 */
  private changeGenre(genre: string): void {
    if (this.busy || genre === this.genre) return;
    this.undo = null;
    this.genre = genre;
    this.expandedKey = null;
    this.reshuffleDeck();
    this.announce(genre === NO_GENRE ? 'ジャンル指定を解除しました' : `ジャンル「${genre}」で絞り込みました`);
    this.render();
    // ジャンルの選び直しは利用者の操作なので自動連鎖を数え直す（版×種類×ジャンル1回・クールダウンは維持）。
    this.refill?.noteUserProgress();
    this.library?.noteUserProgress();
    this.scheduleRefill();
  }

  /** 絞り込みをすべて解除する（種類=すべて、ジャンル指定なし）。 */
  private resetFilters(): void {
    if (this.busy) return;
    const genreChanged = this.genre !== NO_GENRE;
    this.genre = NO_GENRE;
    // 種類も変わる時はchangeFilter側で1回だけ引き直す。
    if (this.filter !== 'all') void this.changeFilter('all');
    else {
      if (genreChanged) this.reshuffleDeck();
      this.render();
      if (genreChanged) this.scheduleRefill();
    }
  }

  /**
   * ヘッダーのロゴ: 探すのトップへ（種類=すべて・ジャンル解除・先頭へスクロール）。
   * 記録（あとで観る・スキップ）は変更しない。処理中は何もしない。
   */
  private goHome(): void {
    if (this.busy) return;
    // 取消の対象が消えるので、その判断の結果文（取消用に静かに出していたもの）だけを消す。エラー文は残す。
    if (this.undo && this.notice === this.undo.label) this.notice = '';
    this.undo = null;
    const hadDetail = this.detailKey !== null;
    if (this.detailKey) this.closeDetail(false);
    const screenChanged = this.screen !== 'discover';
    this.screen = 'discover';
    const expandedChanged = this.expandedKey !== null;
    this.expandedKey = null;
    const genreChanged = this.genre !== NO_GENRE;
    this.genre = NO_GENRE;
    if (!hadDetail && !screenChanged && !expandedChanged && !genreChanged && this.filter === 'all') {
      // 既に探すTOP（既定の状態）なら、カードを作り直さない（予告編・ポスターの演出を保つ）。取消表示だけ更新する。
      this.renderActions();
      this.setLive(this.notice);
    } else if (this.filter !== 'all') void this.changeFilter('all');
    else {
      if (genreChanged) this.reshuffleDeck();
      this.render();
      if (genreChanged || screenChanged) this.scheduleRefill();
    }
    // 移動そのものは通知しない（画面とカードが変わるだけ）。絞り込みの保存失敗などの実エラーはchangeFilterが通知する。
    window.scrollTo(0, 0);
  }

  private setScreen(screen: Screen): void {
    if (this.busy || this.screen === screen) return;
    this.undo = null;
    this.announce('');
    if (this.detailKey) this.closeDetail(false);
    this.screen = screen;
    this.render();
    window.scrollTo(0, 0);
    this.focusFid(screen === 'discover' ? 'discover-heading' : 'shelf-heading');
    if (screen === 'discover') this.scheduleRefill();
  }

  private openDetail(key: WorkKey, returnFid: string | null = null): void {
    if (this.busy) return;
    this.shelfScrollY = window.scrollY;
    this.detailReturnFid = returnFid;
    this.detailKey = key;
    history.pushState({ miruDetail: key }, '');
    this.render();
    window.scrollTo(0, 0);
    this.focusFid('detail-heading');
  }

  /** 詳細を閉じて棚へ戻る。fromUserがtrueならhistoryを戻し、popstateで描画する。 */
  private closeDetail(fromUser: boolean): void {
    const key = this.detailKey;
    if (!key) return;
    const pushed = (history.state as { miruDetail?: string } | null)?.miruDetail !== undefined;
    if (fromUser && pushed) {
      history.back();
      return;
    }
    this.detailKey = null;
    if (pushed) {
      this.ignorePop = true;
      history.back();
    }
    this.render();
    window.scrollTo(0, this.shelfScrollY);
    this.focusFid(this.takeReturnFid(key));
  }

  private takeReturnFid(key: WorkKey): string {
    const fid = this.detailReturnFid;
    this.detailReturnFid = null;
    if (fid && this.root.querySelector(`[data-fid="${fid}"]`)) return fid;
    return `shelf-${key}`;
  }

  /**
   * 表示中（絞り込み後）の保存作品をカードくじ（src/ui/draw.ts）で並べ、めくった1枚の詳細を開く。判断は変更しない。
   * 表面（ポスター＋作品名）はめくった時だけ作る。
   */
  private pickRandom(): void {
    if (this.busy || this.detailKey) return;
    const shown = this.visibleShelf();
    if (shown.length === 0) return;
    const byKey = new Map(shown.map((e) => [e.key, e] as const));
    openDraw<WorkKey>({
      items: shown.map((e) => ({ key: e.key })),
      reducedMotion: prefersReducedMotion(),
      renderFront: (key) => {
        const e = byKey.get(key)!;
        const title = this.entryTitle(e);
        return { face: this.posterEl(idOfKey(e.key), e.posterPath, e.title ?? '', 'draw-poster'), title };
      },
      onPick: (key) => {
        if (this.busy) this.focusFid('shelf-random');
        else this.openDetail(key, 'shelf-random');
      },
      onClose: () => this.focusFid('shelf-random'),
    });
  }

  private visibleShelf(): ShelfEntry[] {
    return this.shelfEntries().filter(
      (e) =>
        matchesFilter({ key: e.key, isJapaneseAnime: e.isJapaneseAnime, genreIds: e.work?.genreIds ?? null }, this.filter) &&
        matchesGenre(e.work?.genreIds, this.genre),
    );
  }

  private onPopState(): void {
    if (this.ignorePop) {
      this.ignorePop = false;
      return;
    }
    if (this.detailKey) {
      const key = this.detailKey;
      this.detailKey = null;
      this.render();
      window.scrollTo(0, this.shelfScrollY);
      this.focusFid(this.takeReturnFid(key));
    }
  }

  private onGlobalKey(e: KeyboardEvent): void {
    if (e.key === 'Escape' && this.detailKey && !document.querySelector('dialog[open]')) {
      e.preventDefault();
      this.closeDetail(true);
    }
  }

  /** メニューを開く。initial='data'ならデータ管理画面から（戻るでメニュー一覧へ）。 */
  private openSettings(initial: 'menu' | 'data' = 'menu'): void {
    if (this.busy || !this.storage || !this.snap) {
      if (!this.storage) this.announce('データベースを利用できないため、データ管理は使えません');
      return;
    }
    const storage = this.storage;
    this.trailer.stop();
    openSettings({
      opener: this.settingsButton,
      storage,
      isDemo: this.isDemo,
      getSnapshot: () => this.snap,
      isBusy: () => this.busy,
      setBusy: (b) => this.setBusy(b),
      onDataChanged: async (message) => {
        this.undo = null;
        this.currentKey = null;
        this.announce(message);
        await this.refresh();
      },
      openInfo: (page, opener, closeSettings) => this.openInfo(page, opener, closeSettings),
      initial,
      getWorkCounts: () => this.workCounts(),
      actionButtons: {
        get: () => this.root.classList.contains(SHOW_ACTIONS_CLASS),
        set: (on) => {
          this.root.classList.toggle(SHOW_ACTIONS_CLASS, on);
          writeShowActions(defaultPrefStorage(), on);
        },
      },
      posterZoom: {
        get: () => this.posterZoom,
        set: (on) => this.setPosterZoom(on),
      },
      trailerMode: {
        get: () => this.trailerMode,
        set: (mode) => this.setTrailerMode(mode),
      },
      timeline: this.mode === 'shared',
    });
    this.addSettingsContact();
  }

  /** メニューの項目一覧の末尾に、問い合わせ先（X）を直接開くリンクを足す。 */
  private addSettingsContact(): void {
    const links = document.querySelector<HTMLElement>('dialog.settings[aria-labelledby="settings-title"] .settings-links');
    if (!links || links.querySelector('[data-fid="contact"]')) return;
    links.append(h('li', {}, contactLink('btn settings-link settings-contact')));
  }

  /**
   * 展開時だけ、レイアウト確定後（2フレーム後）に本文冒頭が画面上部2割付近へ来るよう滑らかにスクロールする。
   * タイトル・タグは可能な限り画面内に残す。減速モーション設定では即時。
   * 折りたたみ後はカードを画面内へ即時に戻す（focusはpreventScrollのため自前で動かす）。
   */
  private revealTicket(expanded: boolean): void {
    cancelAnimationFrame(this.revealFrame);
    this.revealFrame = 0;
    const card = this.root.querySelector<HTMLElement>('.ticket');
    if (!card) return;
    if (expanded) {
      const key = this.expandedKey;
      this.revealFrame = requestAnimationFrame(() => {
        this.revealFrame = requestAnimationFrame(() => {
          this.revealFrame = 0;
          // 別作品への切替・折りたたみ・再描画で古いカードになっていたら何もしない。
          if (key === null || this.expandedKey !== key || !card.isConnected) return;
          const title = card.querySelector<HTMLElement>('.card-title');
          const overview = card.querySelector<HTMLElement>('.overview');
          if (!title || !overview) return;
          const doc = document.scrollingElement ?? document.documentElement;
          const top = overviewRevealTop({
            scrollY: window.scrollY,
            viewportHeight: window.visualViewport?.height ?? window.innerHeight,
            titleTop: title.getBoundingClientRect().top,
            overviewTop: overview.getBoundingClientRect().top,
            maxScroll: Math.max(0, doc.scrollHeight - window.innerHeight),
          });
          if (top === null) return;
          window.scrollTo({ top, behavior: prefersReducedMotion() ? 'instant' : 'smooth' });
        });
      });
    } else {
      const top = card.getBoundingClientRect().top;
      if (top < 0 || top > window.innerHeight / 2) {
        window.scrollTo({ top: Math.max(0, top + window.scrollY - 8), behavior: 'instant' });
      }
    }
  }

  /** 次の作品・取り消しで差し替えたカードの先頭が画面上端で切れていれば、カード先頭まで即時に戻す。 */
  private keepCardTopVisible(): void {
    cancelAnimationFrame(this.revealFrame);
    this.revealFrame = 0;
    const card = this.root.querySelector<HTMLElement>('.ticket');
    if (!card) return;
    const top = card.getBoundingClientRect().top;
    if (top < 0) window.scrollTo({ top: Math.max(0, top + window.scrollY - 8), behavior: 'instant' });
  }

  private focusFid(fid: string): void {
    const el = this.root.querySelector<HTMLElement>(`[data-fid="${CSS.escape(fid)}"]`);
    el?.focus({ preventScroll: fid.startsWith('shelf-') && fid !== 'shelf-heading' ? false : true });
  }

  // ---------- 描画 ----------

  /**
   * 起動時の読み込み中。DBを開いて読むまでと、sharedで有効な手元カタログが無い初回確認中だけ。
   * DB障害・確認の完了（失敗/503含む）後や、裏での更新・再試行・自動追加では出さない。
   */
  private get booting(): boolean {
    if (this.dbProblem) return false;
    if (this.loading) return true;
    if (this.mode !== 'shared' || this.initialSyncSettled) return false;
    // 手元の候補が無い、または見終わった（端末の古いキュー）だけなら、サーバー確認が終わるまで空表示を出さない。
    return !(this.snap?.catalog && this.snap.order) || this.visibleQueue().length === 0;
  }

  /** #notices / #menu を1回だけ実ダイアログで開き、URLからハッシュを消す（他のハッシュは触らない）。 */
  private dispatchHash(): void {
    const target = this.pendingHash;
    if (!target || this.booting || this.busy) return;
    if (target === 'menu' && !this.dbProblem && (!this.storage || !this.snap)) return;
    this.pendingHash = null;
    if (location.hash === `#${target}`) history.replaceState(history.state, '', location.pathname + location.search);
    if (document.querySelector('dialog[open]')) return;
    if (target === 'notices') this.openInfo('notices', this.noticesButton);
    else this.openSettings();
  }

  private render(): void {
    const active = document.activeElement as HTMLElement | null;
    const fid = active && this.root.contains(active) ? active.dataset['fid'] : undefined;

    this.unbindGesture?.();
    this.unbindGesture = null;
    // 再描画では予告編を必ず破棄してポスターに戻す（現在カードなら renderCard で登録し直す）。
    this.trailer.detach();
    const booting = this.booting;
    // 初期HTMLと同じ要素・位置の「読み込み中」。ヘッダー・下部帯は.bootingで隠す。
    this.root.classList.toggle('booting', booting);
    this.view.replaceChildren(
      booting
        ? h(
            'div',
            { class: 'boot' },
            h('span', { class: 'boot-logo', 'aria-hidden': 'true' }),
            // h1はヘッダーのロゴだけにする（初期HTMLのh1は起動時に置き換わる）。文と見た目は初期HTMLと同じ。
            h('p', { class: 'boot-title' }, ABOUT_TITLE),
            h('p', { class: 'boot-lead' }, ABOUT_LEAD),
            h('div', { class: 'boot-status', 'data-nosnippet': '' }, h('p', { class: 'boot-text', role: 'status' }, '読み込み中')),
            // 初期HTMLの「アトミルとは」と同じ本文（起動後はメニューの「アトミルとは」で読める）。
            h(
              'section',
              { class: 'boot-about', 'aria-labelledby': 'boot-about-title' },
              h('h2', { id: 'boot-about-title' }, 'アトミルとは'),
              ...ABOUT_PARAGRAPHS.map((p) => h('p', {}, p)),
            ),
          )
        : this.screen === 'discover'
          ? this.renderDiscover()
          : this.renderShelf(),
    );
    // あとで観る一覧の間だけ、ヘッダーと絞り込み・ランダムを上部に追従させる（詳細・探すでは通常の流れ）。
    this.root.classList.toggle('shelf-list', this.view.querySelector('.shelf-sticky') !== null);
    // 探すで折りたたみ中のカードがある間だけ、狭いタッチ端末ではカードを空き領域いっぱいに広げる（条件はCSSのメディア側）。
    // 展開中は通常の流れ（ポスター2:3＋全文、縦スクロール）に戻す。
    // 幅・左右余白は展開中も折りたたみ時と同じにする（高さだけ伸ばす）。条件はCSSのメディア側。
    this.root.classList.toggle(
      'discover-wide',
      !booting && this.screen === 'discover' && this.view.querySelector('.ticket:not(.ticket-peek)') !== null,
    );
    this.root.classList.toggle(
      'discover-fit',
      !booting &&
        this.screen === 'discover' &&
        this.view.querySelector('.ticket:not(.ticket-peek)') !== null &&
        this.view.querySelector('.ticket-body.expanded') === null,
    );
    this.measureChrome?.();
    this.renderActions();
    this.renderNav();
    this.setLive(this.busy ? (this.live.textContent ?? '') : this.undo ? this.undo.label : this.notice);
    this.settingsButton.disabled = this.busy;
    if (this.pendingHash && !booting) setTimeout(() => this.dispatchHash(), 0);

    if (fid) {
      const again = this.root.querySelector<HTMLElement>(`[data-fid="${CSS.escape(fid)}"]`);
      if (again && !(again as HTMLButtonElement).disabled) again.focus({ preventScroll: true });
      else if (again && this.busy) this.pendingFocus = fid;
      else if (fid === 'skip' || fid === 'save' || fid === 'back' || fid === 'card') {
        // 次カードが無い等でfocus先が消えた場合は画面の見出しへ。
        const fallback =
          this.root.querySelector<HTMLElement>('[data-fid="card"]') ??
          this.root.querySelector<HTMLElement>('[data-fid="discover-heading"], [data-fid="shelf-heading"]');
        fallback?.focus({ preventScroll: true });
      }
    }
  }

  /** 種類（横4等分の連結した切替）と、その下の行（左ジャンル・右に任意の件数など）。 */
  private filterGroup(name: string, aside: HTMLElement | null = null): HTMLElement {
    const fs = h('fieldset', { class: 'filters' }, h('legend', { class: 'visually-hidden' }, '種類で絞り込み'));
    for (const f of FILTER_ORDER) {
      const id = `${name}-${f}`;
      const input = h('input', {
        type: 'radio',
        name,
        id,
        value: f,
        'data-fid': id,
        'data-lock': true,
        checked: this.filter === f,
        disabled: this.busy,
        onchange: () => void this.changeFilter(f),
      });
      fs.append(h('label', { class: 'chip', for: id }, input, h('span', {}, FILTER_LABELS[f])));
    }
    return h('div', { class: 'filter-row' }, fs, h('div', { class: 'filter-sub' }, this.genreSelect(name), aside));
  }

  /**
   * 長期DBの続きがあれば、読み込み済みに無くてもB級映画を選べる（初回分が判断済みで除かれても選んで続きを読める）。
   * 共通モード・長期DBあり・続きあり・種類が「すべて」か「映画」の時だけ。
   */
  private bMovieGenreReachable(filter: Filter): boolean {
    return this.mode === 'shared' && !!this.library?.hasMore && (filter === 'all' || filter === 'movie');
  }

  /** ジャンル選択肢（既存のgenreOptionsに、続きから読めるB級映画を重複なく加えて同じ順に並べる）。 */
  private genreChoices(): string[] {
    const options = genreOptions(this.works.values(), this.genre, this.filter);
    if (!this.bMovieGenreReachable(this.filter) || options.includes(B_MOVIE_GENRE_LABEL)) return options;
    return [...options, B_MOVIE_GENRE_LABEL].sort((a, b) => a.localeCompare(b, 'ja'));
  }

  /**
   * ネイティブselectを透明にして、見える「ジャンル⌄」（選択中はジャンル名）の上に重ねる。
   * タップ・キー操作・読み上げはselectそのまま（名前は視覚的に隠したlabel「ジャンル」）。
   */
  private genreSelect(name: string): HTMLElement {
    const id = `${name}-genre`;
    const select = h(
      'select',
      { id, class: 'genre-select', 'data-fid': id, 'data-lock': true, disabled: this.busy, onchange: () => this.changeGenre(select.value) },
      h('option', { value: NO_GENRE, selected: this.genre === NO_GENRE }, NO_GENRE_LABEL),
      ...this.genreChoices().map((g) => h('option', { value: g, selected: this.genre === g }, g)),
    ) as HTMLSelectElement;
    const chosen = this.genre !== NO_GENRE;
    return h(
      'div',
      { class: chosen ? 'genre-field chosen' : 'genre-field' },
      h('label', { for: id, class: 'visually-hidden' }, 'ジャンル'),
      h('span', { class: 'genre-display', 'aria-hidden': 'true' }, h('span', { class: 'genre-text' }, chosen ? this.genre : 'ジャンル'), icon('chevron')),
      select,
    );
  }

  private posterEl(id: number, posterPath: string | null, title: string, className: string): HTMLElement {
    const src = posterSource(id, posterPath, this.snap?.imageConfig ?? null);
    const box = h('div', { class: `poster ${className}` });
    const placeholder = (text: string): HTMLElement =>
      h('div', { class: 'poster-missing' }, h('span', { class: 'poster-missing-title' }, title || '作品名未登録'), h('span', {}, text));
    if (src.kind === 'none' || !src.src) {
      box.append(placeholder('画像なし'));
      return box;
    }
    // 隣接する題名と重複するためaltは空。
    const img = h('img', { src: src.src, alt: '', width: 200, height: 300, decoding: 'async', draggable: 'false', referrerpolicy: 'no-referrer' });
    img.addEventListener(
      'error',
      () => {
        img.remove();
        box.append(placeholder('画像を読み込めません'));
      },
      { once: true },
    );
    box.append(img);
    return box;
  }

  private renderDiscover(): HTMLElement {
    const sec = h('section', { class: 'screen discover', 'aria-labelledby': 'discover-heading' });
    // 見出しは視覚的に隠す（下部ナビの選択で画面が分かる）。画面切替時のfocus先としては残す。
    sec.append(h('h2', { id: 'discover-heading', class: 'screen-title visually-hidden', tabindex: -1, 'data-fid': 'discover-heading' }, '探す'));
    const refill = this.mode === 'shared' ? this.refillStatusEl : null;

    if (this.loading || this.dbProblem) {
      // 件数は設定画面へ移した。自動追加の状態がある時だけ行を置く（空の行で余白を作らない）。
      if (refill) sec.append(h('div', { class: 'discover-head' }, refill));
      sec.append(this.loading ? h('div', { class: 'state-panel ticket-frame' }, h('p', {}, '候補を読み込んでいます')) : this.dbProblemPanel());
      return sec;
    }
    sec.append(this.filterGroup('discover-filter'));
    if (refill) sec.append(refill);
    if (this.library) {
      this.renderLibraryStatus();
      sec.append(this.libraryStatusEl);
    }

    const snap = this.snap;
    if ((!snap?.catalog || !snap.order) && this.mode === 'shared' && this.sharedPreparing) {
      sec.append(
        h(
          'div',
          { class: 'state-panel' },
          h('h3', {}, '候補を準備しています'),
          h('p', {}, '候補一覧はまだ用意されていないか、準備中です。しばらくしてから再読み込みしてください。'),
          h('p', {}, '「あとで観る」に保存した作品は、この間も確認できます。'),
          h('div', { class: 'row' },
            h('button', { type: 'button', class: 'btn', onclick: () => location.reload() }, '再読み込み'),
            h('button', { type: 'button', class: 'btn', 'data-lock': true, onclick: () => this.setScreen('shelf') }, 'あとで観る'),
          ),
        ),
      );
      return sec;
    }
    if (!snap?.catalog || !snap.order) {
      sec.append(
        h(
          'div',
          { class: 'state-panel' },
          h('h3', {}, '候補を更新できません'),
          h('p', {}, this.catalogProblem
            ? (this.mode === 'shared' ? '候補を取得できませんでした。' : '候補の準備に失敗しました。')
            : this.sync?.isChecking || this.libraryStarting ? '最新の候補を確認しています。' : '有効期限内の候補がありません。'),
          h('div', { class: 'row' },
            h('button', { type: 'button', class: 'btn', 'data-lock': true, onclick: () => this.recheck() }, 'もう一度確認'),
            h('button', { type: 'button', class: 'btn', 'data-lock': true, onclick: () => this.setScreen('shelf') }, 'あとで観る'),
          ),
        ),
      );
      return sec;
    }
    const fresh = snap.freshness;
    if (fresh?.status === 'unverified') {
      sec.append(
        h('div', { class: 'state-panel' },
          h('h3', {}, '端末の時刻を確認してください'),
          h('p', {}, `端末の時刻が候補の取得日時（${formatJst(snap.catalog.sourceFetchedAt)}）より前になっています。時刻を確認するまで新しい判断を止めています。`),
        ),
      );
      return sec;
    }
    if (this.limitReached) {
      sec.append(
        h('p', { class: 'banner', role: 'alert' },
          `記録の上限（${MAX_DECISIONS.toLocaleString('ja-JP')}件）に達しました。新しい判断は受け付けません。メニュー→データ管理から書き出し・スキップの見直し、または「あとで観る」から外す操作ができます。古い記録は自動では消しません。`),
      );
    }

    const queue = this.visibleQueue();
    this.currentKey = resolveCurrentKey(this.orderKeys(), queue, this.currentKey);
    const work = this.currentKey ? this.works.get(this.currentKey) : undefined;
    if (!work) {
      sec.append(this.emptyDiscover());
    } else {
      sec.append(this.renderCard(work));
      this.prefetchNextPoster(work.key);
    }
    // 操作ボタンはカード直下の通常フロー（下部帯に重ねない）。カードがないときもDOMに残す（hiddenのまま）。
    sec.append(this.actions);
    const problem = this.sharedProblemLine();
    if (problem) sec.append(problem);
    return sec;
  }

  /** 明示的な「もう一度確認」。demoはローカル再生成、sharedは共通キャッシュを1回。 */
  private recheck(): void {
    if (this.mode === 'shared') void this.checkShared();
    else void this.tick();
  }

  private dbProblemPanel(): HTMLElement {
    const msg =
      this.dbProblem === 'blocked'
        ? '別のタブで古い版のアプリが開いているため、記録を開けません。他のタブを閉じてから再読み込みしてください。'
        : this.dbProblem === 'closed'
          ? '別のタブでデータベースが更新されたため接続を閉じました。再読み込みしてください。'
          : 'この端末に保存できませんでした。ブラウザーの保存設定（プライベートブラウズ等）を確認してください。判断の記録は行いません。';
    return h(
      'div',
      { class: 'state-panel', role: 'alert' },
      h('h3', {}, '記録を利用できません'),
      h('p', {}, msg),
      h('button', { type: 'button', class: 'btn', onclick: () => location.reload() }, '再読み込み'),
    );
  }

  /** 今回の一覧に、選択中の種類・ジャンルの作品が判断済みも含めて1件でもあるか（見終わり/未入手の区別）。 */
  private hasAnyInScope(filter: Filter, genre: string): boolean {
    for (const w of this.works.values()) {
      if (matchesFilter(w, filter) && matchesGenre(w.genreIds, genre)) return true;
    }
    return false;
  }

  /** 今回の一覧にまだ1件も無い（未入手）ときの文。見終わったとは断定しない（追加の状態は上の欄に出る）。 */
  private notYetText(): string {
    return this.mode === 'shared'
      ? 'この条件の候補はまだ届いていません。候補が少ないときは自動で追加を試みます。'
      : 'この条件の候補はまだありません。';
  }

  private emptyDiscover(): HTMLElement {
    // 長期DBに続きがある間は「見終わり」とは言わない（自動で読むか、止まっていれば上の欄のボタンで続ける）。
    const lib = this.library;
    if (lib && lib.nextBefore !== null) {
      return h(
        'div',
        { class: 'state-panel ticket-frame', 'data-fid': 'library-pending' },
        h('h3', {}, lib.needsManualContinue(0) ? '読み込み済みの候補は見終わりました' : '続きの候補を読み込んでいます'),
        lib.needsManualContinue(0) ? h('p', {}, '続きは上の「読み込む」ボタンで探せます。') : null,
      );
    }
    if (this.genre !== NO_GENRE && this.queue(this.filter).length > 0) {
      const scope = this.filter === 'all' ? '' : `${FILTER_LABELS[this.filter]}・`;
      const seen = this.hasAnyInScope(this.filter, this.genre);
      return h(
        'div',
        { class: 'state-panel ticket-frame', 'data-fid': seen ? 'genre-done' : 'genre-none' },
        h('h3', {}, seen ? `「${scope}${this.genre}」の候補は見終わりました` : `「${scope}${this.genre}」の候補はありません`),
        seen ? null : h('p', {}, this.notYetText()),
        h('div', { class: 'row' },
          h('button', { type: 'button', class: 'btn', 'data-lock': true, 'data-fid': 'genre-reset', onclick: () => this.changeGenre(NO_GENRE) }, 'ジャンル指定を解除'),
          this.filter !== 'all'
            ? h('button', { type: 'button', class: 'btn', 'data-lock': true, 'data-fid': 'see-all', onclick: () => this.resetFilters() }, 'すべてを見る')
            : null,
        ),
      );
    }
    if (this.filter !== 'all' && this.queue('all').length > 0) {
      const seen = this.hasAnyInScope(this.filter, NO_GENRE);
      return h(
        'div',
        { class: 'state-panel ticket-frame' },
        h('h3', {}, seen ? `「${FILTER_LABELS[this.filter]}」の候補は見終わりました` : `「${FILTER_LABELS[this.filter]}」の候補はありません`),
        seen ? null : h('p', {}, this.notYetText()),
        h('button', { type: 'button', class: 'btn', 'data-lock': true, 'data-fid': 'see-all', onclick: () => this.resetFilters() }, 'すべてを見る'),
      );
    }
    const skipped = this.snap?.counts.skipped ?? 0;
    return h(
      'div',
      { class: 'state-panel ticket-frame' },
      h('h3', {}, '今回の候補は見終わりました'),
      h('p', {}, '保存した作品は「あとで観る」で確認できます。絞り込みを変えると別の候補が見つかる場合があります。'),
      h('p', { class: 'note' }, `残りが${REFILL_THRESHOLD}件以下になると候補を自動で追加します（1日の追加には上限があります）。保存数の上限ではありません。`),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'btn', 'data-lock': true, onclick: () => this.setScreen('shelf') }, 'あとで観る'),
        skipped > 0
          ? h('button', { type: 'button', class: 'btn', 'data-lock': true, onclick: () => this.openSettings('data') }, 'スキップを見直す')
          : null,
      ),
    );
  }

  /**
   * 最新版の確認に失敗した時だけの案内と再確認ボタン。
   * 配信元・取得日時・鮮度は探す画面に出さず、案内の「配信情報・クレジット」に表示する。
   */
  private sharedProblemLine(): HTMLElement | null {
    if (this.mode !== 'shared' || !this.sharedFailed || !this.snap?.catalog) return null;
    return h(
      'div',
      { class: 'source' },
      h('p', { class: 'warn' }, '最新の候補を確認できませんでした。保存済みの候補を表示しています'),
      h('button', { type: 'button', class: 'btn', 'data-lock': true, disabled: this.busy, onclick: () => this.recheck() }, 'もう一度確認'),
    );
  }

  /** 案内の「配信情報・クレジット」に渡す現在の候補一覧の情報。 */
  private sourceInfo(): SourceInfo {
    const cat = this.dbProblem ? null : (this.snap?.catalog ?? null);
    const lib = this.library;
    return {
      kind: !cat ? 'none' : this.isDemo ? 'demo' : 'real',
      // 長期DB表示中のcatalogの日時は予備の短期一覧（context）のもの。案内では長期DB時に使わず、読込成功時刻を出す。
      fetchedAt: cat?.sourceFetchedAt ?? null,
      preparedAt: cat?.publishPreparedAt ?? null,
      freshness: cat ? (this.snap?.freshness?.status ?? null) : null,
      checkFailed: this.mode === 'shared' && this.sharedFailed,
      library: lib !== null,
      libraryLoadedAt: lib?.loadedAt ?? null,
      libraryFailed: lib?.failed ?? false,
    };
  }

  private openInfo(page: InfoPage, opener: HTMLElement, closeSettings?: () => void): void {
    this.trailer.stop();
    openInfo(
      {
        opener,
        getSource: () => this.sourceInfo(),
        fromSettings: closeSettings !== undefined,
        ...(closeSettings ? { onCloseAll: closeSettings } : {}),
      },
      page,
    );
  }

  /** 本物の現在カードだけ、題名の直上右寄せにTMDB作品詳細への小さな外部リンクを置く（デモ・無効キーは無し）。 */
  private cardTmdbLink(key: WorkKey, title: string): HTMLElement[] {
    const url = this.isDemo ? null : tmdbUrl(key);
    if (!url) return [];
    const label = `「${title}」の作品情報をTMDBで開く（新しいタブ）`;
    // 行自体は通常のカード面（スワイプ可）。リンク(a[href])だけがINTERACTIVE_SELECTORでスワイプ開始対象外。
    return [
      h(
        'div',
        { class: 'card-tmdb-row' },
        h(
          'a',
          {
            class: 'card-tmdb-link',
            href: url,
            target: '_blank',
            rel: 'noopener noreferrer',
            draggable: 'false',
            'data-fid': 'card-tmdb',
            title: label,
            'aria-label': label,
          },
          // 46pxの丸（半透明の黒・白い細枠）に白いフィルムの自作SVGだけ。文字・ロゴは置かない。
          tmdbFilmIcon(),
        ),
      ),
    ];
  }

  /**
   * 「寄る」：探すの現在カードの実ポスター画像だけを100→109%へ4秒で滑らかに減速して寄せ、そのまま保持（1回）。
   * 画像の読み込み成功から開始し、初回案内の表示中は終わるまで待つ。欠損・reduced-motion・設定オフでは動かさない。
   * 同じ作品の再描画では開始時刻からの経過を負のdelayで渡し、最初からやり直さない。
   * 画像要素だけに掛けるので、カードのスワイプtransformや題名まわりのボタンとは独立。
   */
  private posterPush(key: WorkKey, poster: HTMLElement): void {
    this.posterPushCurrent = { key, poster };
    const img = poster.querySelector('img');
    if (!img || !this.posterZoom || prefersReducedMotion()) return;
    const apply = (startedAt: number): void => {
      img.style.setProperty('--push-elapsed', `-${Math.round(Math.max(0, performance.now() - startedAt))}ms`);
      img.classList.add('poster-push');
    };
    const started = this.posterPushStarted.get(key);
    if (started !== undefined) {
      apply(started);
      return;
    }
    const begin = (): void => {
      // 差し替え済み（再描画・判断・読み込み失敗）の古い要素からは開始しない。
      // オフにされたら待機中のタイマー・読み込み待ちからも再開しない。
      if (!this.posterZoom || !img.isConnected || !img.closest('.ticket:not(.ticket-peek)') || prefersReducedMotion()) return;
      const prev = this.posterPushStarted.get(key);
      if (prev !== undefined) return apply(prev);
      if (this.firstHint.active) {
        setTimeout(begin, POSTER_PUSH_WAIT_MS);
        return;
      }
      const now = performance.now();
      this.posterPushStarted.set(key, now);
      apply(now);
    };
    if (img.complete && img.naturalWidth > 0) requestAnimationFrame(begin);
    else img.addEventListener('load', begin, { once: true });
  }

  /**
   * 下敷き（次のカード）の画像に、確定操作時刻を起点とした「寄る」を最初から掛け、同じ時計を正式カードへ引き継ぐ。
   * 保存成功後にだけ呼ぶ。設定オフ・reduced-motion・初回案内中・画像欠損では何もしない（正式カードの通常の開始に任せる）。
   * 画像が未読込なら読み込み成功時に開始（下敷きのままの間だけ。差し替え後は正式カードが自分で開始する）。
   */
  private peekPush(key: WorkKey, peek: HTMLElement, startedAt: number): void {
    const img = peek.querySelector<HTMLImageElement>('.card-poster img');
    if (!img || !this.posterZoom || prefersReducedMotion() || this.firstHint.active) return;
    const apply = (from: number): void => {
      const started = this.posterPushStarted.get(key) ?? from;
      this.posterPushStarted.set(key, started);
      img.style.setProperty('--push-elapsed', `-${Math.round(Math.max(0, performance.now() - started))}ms`);
      img.classList.add('poster-push');
    };
    // 先読み済みなら挿入前に掛ける（現れた最初のフレームから寄り始める）。
    if (img.complete && img.naturalWidth > 0) apply(startedAt);
    else
      img.addEventListener(
        'load',
        () => {
          // 差し替え済みの下敷き・オフ・reduced-motionからは開始しない（正式カードが自分で開始する）。
          if (!img.isConnected || !img.closest('.ticket-peek') || !this.posterZoom || prefersReducedMotion()) return;
          apply(performance.now());
        },
        { once: true },
      );
  }

  /** 次の1枚のポスターだけを先読みする（既存のポスターCDNのURLそのまま。描画時はブラウザのキャッシュから出る）。 */
  private prefetchNextPoster(currentKey: WorkKey): void {
    const next = this.nextKeyAfter(currentKey);
    const work = next ? this.works.get(next) : undefined;
    if (!work) return;
    const src = posterSource(work.id, work.posterPath, this.snap?.imageConfig ?? null);
    if (src.kind === 'none' || !src.src || this.prefetchedPosterSrc === src.src) return;
    const img = new Image();
    img.referrerPolicy = 'no-referrer';
    img.decoding = 'async';
    img.src = src.src;
    this.prefetchedPosterSrc = src.src;
    this.prefetchedPoster = img;
  }

  /**
   * 「寄る」のオン・オフ（メニュー）。オフは表示中のポスターも即座に100%で静止し、以降も動かさない。
   * 再オンは現在カードを最初から開始し、次のカードからも有効。スワイプ・初回案内とは独立。
   */
  /** 予告編の自動再生モードを変え、保存（不可でもページ内で有効）してdocumentへ通知する。拡大設定とは独立。 */
  private setTrailerMode(mode: TrailerMode): void {
    if (this.trailerMode === mode) return;
    this.trailerMode = mode;
    writeTrailerMode(defaultPrefStorage(), mode);
    document.dispatchEvent(new CustomEvent<{ mode: TrailerMode }>(TRAILER_MODE_EVENT, { detail: { mode } }));
  }

  /** 予告編の状態条件。設定・接続（wifiはtype==='wifi'時だけ、saveData不可）・実作品・非デモ・非期限切れ・操作可能な時だけ。 */
  private trailerAllowedFor(t: TrailerTarget): boolean {
    const work = this.works.get(t.key as WorkKey);
    return (
      this.screen === 'discover' &&
      this.detailKey === null &&
      this.currentKey === t.key &&
      !this.limitReached &&
      this.canExplore() &&
      trailerAllowed({
        mode: this.trailerMode,
        connectionAllows: canAutoplayTrailer(this.trailerMode, navigatorConnection()),
        videoId: work?.youtubeTrailerId === t.videoId ? t.videoId : null,
        realWork: tmdbUrl(t.key as WorkKey) !== null,
        isDemo: this.isDemo,
        expired: this.snap?.freshness?.status === 'expired',
        firstHintActive: this.firstHint.active,
        expanded: this.expandedKey !== null,
        dialogOpen: document.querySelector('dialog[open]') !== null,
        hidden: document.visibilityState !== 'visible',
        busy: this.busy,
      })
    );
  }

  private setPosterZoom(on: boolean): void {
    this.posterZoom = on;
    writePosterZoom(defaultPrefStorage(), on);
    if (!on) {
      this.posterPushStarted.clear();
      for (const img of this.root.querySelectorAll<HTMLElement>('img.poster-push')) {
        img.classList.remove('poster-push');
        img.style.removeProperty('--push-elapsed');
      }
      return;
    }
    const cur = this.posterPushCurrent;
    if (cur && cur.poster.isConnected) this.posterPush(cur.key, cur.poster);
  }

  private renderCard(work: Work): HTMLElement {
    const title = work.title || '作品名未登録';
    const wrap = h('div', { class: 'card-wrap' });
    const poster = this.posterEl(work.id, work.posterPath, work.title, 'card-poster');
    this.posterPush(work.key, poster);
    // 選択中のジャンルは3つ以上あっても必ず表示する2つに含める（先頭）。
    // B級映画は黄色の目立つ札で常に先頭（選択中でも1回だけ）、続いて選択中の通常ジャンル、残り。最大2つ。黄黒枠（B2）も併用。
    const labels = genreLabels(work.genreIds);
    const isBMovie = labels.includes(B_MOVIE_GENRE_LABEL);
    const allGenres = labels.filter((g) => g !== B_MOVIE_GENRE_LABEL);
    const first = [this.genre].filter((g) => g !== NO_GENRE && allGenres.includes(g));
    const genres = [...(isBMovie ? [B_MOVIE_GENRE_LABEL] : []), ...first, ...allGenres.filter((g) => !first.includes(g))].slice(0, 2);
    if (genres.length) {
      poster.append(
        h(
          'ul',
          { class: 'poster-genres', 'aria-label': 'ジャンル' },
          ...genres.map((g) => h('li', { class: g === B_MOVIE_GENRE_LABEL ? 'poster-genre poster-genre-b' : 'poster-genre' }, g)),
        ),
      );
    }
    const overviewId = 'card-overview';
    const expanded = this.expandedKey === work.key;
    const text = this.overviewText(work);
    const overview = text.value
      ? h(
          'p',
          { id: overviewId, class: expanded ? 'overview' : 'overview clamp', 'data-source': text.source },
          text.value,
        )
      : h('p', { id: overviewId, class: 'overview missing' }, OVERVIEW_UNAVAILABLE);
    const rating = ratingView(work);
    const sole = soleServiceTag(work, { isDemo: this.isDemo, freshness: this.snap?.freshness?.status });
    const tags = h(
      'ul',
      { class: 'meta tags', 'aria-label': '作品の種類', 'data-meta': cardMetaText(work.mediaType, work.isJapaneseAnime, work.year, work.genreIds) },
      // 配信タグはタグ列の一番左。既存の種類・年タグはそのまま後ろに続く。
      ...(sole ? [h('li', { class: 'tag tag-sole', 'data-svc': sole.service, 'data-fid': 'sole-service' }, sole.label)] : []),
      ...cardTags(work.mediaType, work.isJapaneseAnime, work.year, work.genreIds).map((t) => h('li', { class: `tag tag-${t.kind}` }, t.label)),
    );
    const ribbon = this.ratingRibbon(rating);
    // 装飾枠（文字なし・aria-hidden・pointer-events none・寸法不変）。B級映画はB2（黄黒の注意帯）が★★★より優先、
    // それ以外の★★★はS7（映画館の赤枠と電球）。
    const frameKind = isBMovie ? 'b2' : ribbon && rating?.stars === 3 ? 's7' : null;
    // S7の点灯演出は先頭の作品キーが変わったときに1回だけ（約800ms）。同じ作品の再描画では最初からやり直さない：
    // 演出中の再描画（判断直後の描画→busy解除など）は経過時間ぶん先へ進めて続きから、終了後は付けない（タイマーは使わない）。
    const now = performance.now();
    if (this.frameTopKey !== work.key) {
      this.frameTopKey = work.key;
      this.framePremiereAt = frameKind === 's7' && !prefersReducedMotion() ? now : null;
    }
    const premiereElapsed = this.framePremiereAt === null ? null : now - this.framePremiereAt;
    const premiere = frameKind === 's7' && premiereElapsed !== null && premiereElapsed < S7_PREMIERE_MS;
    const frame = frameKind
      ? h('div', { class: `ticket-frame frame-${frameKind}${premiere ? ' frame-s7-premiere' : ''}`, 'aria-hidden': 'true', 'data-frame': frameKind })
      : null;
    if (frame && premiere && premiereElapsed) frame.style.setProperty('--s7-skip', `-${Math.round(premiereElapsed)}ms`);
    // 傾き中にカード上へ重ねる記号と短い文言（読み上げはボタン・通知が担うのでaria-hidden）。
    const badge = h(
      'div',
      { class: 'swipe-badge', 'aria-hidden': 'true' },
      h('span', { class: 'swipe-badge-save' }, h('span', { class: 'swipe-symbol' }, icon('heart')), h('span', { class: 'swipe-word' }, 'あとで観る')),
      h('span', { class: 'swipe-badge-skip' }, h('span', { class: 'swipe-symbol' }, icon('cross')), h('span', { class: 'swipe-word' }, 'スキップ')),
    );
    const card = h(
      'article',
      {
        class: `ticket${this.enterNext && !prefersReducedMotion() ? ' enter' : ''}`,
        tabindex: 0,
        'data-fid': 'card',
        'aria-labelledby': 'card-title',
        'aria-describedby': 'card-hint',
      },
      poster,
      h('div', { class: 'perf', 'aria-hidden': 'true' }),
      h(
        'div',
        { class: expanded ? 'ticket-body expanded' : 'ticket-body' },
        ...this.cardTmdbLink(work.key, title),
        h('h3', { id: 'card-title', class: 'card-title' }, title),
        tags,
        overview,
      ),
      ...(ribbon ? [ribbon] : []),
      badge,
      ...(frame ? [frame] : []),
    );
    this.enterNext = false;
    const body = card.querySelector('.ticket-body') as HTMLElement;
    this.measureOverview = null;
    if (text.value) {
      const keepToggle = expanded || this.toggledKey === work.key;
      const toggle = h(
        'button',
        {
          type: 'button',
          // 折りたたみ中の「続きを表示」はキーボード/スクリーンリーダー向け：見た目は隠し、focus-visible時だけ出す。
          // 視覚利用者はあらすじ本文のタップで展開する。展開中の「閉じる」は常に表示。
          class: 'link-button expand-toggle',
          'data-fid': 'expand',
          'data-lock': true,
          disabled: this.busy,
          'aria-expanded': String(expanded),
          'aria-controls': overviewId,
          // 展開中、または直前にこのカードで押した直後は最初から表示する（押したボタンへfocusを保つため）。
          // 押せた＝はみ出していたので、折りたたみ後も表示したままでよい。それ以外は描画後に計測して出す。
          hidden: !keepToggle,
          onclick: () => {
            if (this.busy) return;
            this.toggledKey = work.key;
            this.expandedKey = expanded ? null : work.key;
            this.render();
            this.focusFid('expand');
            this.revealTicket(!expanded);
          },
        },
        expanded ? '閉じる' : '続きを表示',
      );
      body.append(toggle);
      if (keepToggle && !expanded) body.classList.add('has-more');
      // 折りたたみ中のあらすじはどこをタップしても展開する。横スワイプ・文字選択の後のclickは無視する。
      if (!expanded) {
        let downAt: { x: number; y: number } | null = null;
        overview.addEventListener('pointerdown', (e) => {
          downAt = { x: e.clientX, y: e.clientY };
        });
        overview.addEventListener('click', (e) => {
          const start = downAt;
          downAt = null;
          if (this.busy || toggle.hidden || !start) return;
          if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 8) return;
          const selection = window.getSelection();
          if (selection && !selection.isCollapsed) return;
          if (card.classList.contains('dragging')) return;
          toggle.click();
        });
      }
      if (!keepToggle) {
        // 描画後に計測。書体の読み込み完了で行数が変わるので、その後も（App側から）測り直す。
        // はみ出さなくなったら隠す（ただしfocus中のボタンは隠さない）。
        const measure = (): void => {
          if (!overview.isConnected) return;
          const over = overview.scrollHeight > overview.clientHeight + 1;
          if (!over && document.activeElement === toggle) return;
          toggle.hidden = !over;
          body.classList.toggle('has-more', over);
        };
        this.measureOverview = measure;
        requestAnimationFrame(measure);
      }
    }
    card.addEventListener('keydown', (e) => {
      const selection = window.getSelection();
      const d = keyToDecision({
        key: e.key,
        repeat: e.repeat,
        isComposing: e.isComposing,
        altKey: e.altKey,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        shiftKey: e.shiftKey,
        targetIsControl: e.target === card,
        activeIsControl: document.activeElement === card,
        hasTextSelection: selection !== null && !selection.isCollapsed,
        disabled: this.busy || this.limitReached,
      });
      if (!d) return;
      e.preventDefault();
      void this.decide(d, card);
    });
    // カードの背後で静止したまま色が満ちる背景。
    const stage = h(
      'div',
      { class: 'swipe-stage' },
      h('div', { class: 'swipe-bg', 'aria-hidden': 'true' },
        h('span', { class: 'swipe-bg-skip' }, h('span', { class: 'swipe-bg-symbol' }, icon('cross')), 'スキップ'),
        h('span', { class: 'swipe-bg-save' }, 'あとで観る', h('span', { class: 'swipe-bg-symbol' }, icon('heart'))),
      ),
      card,
    );
    this.unbindGesture = bindCardGesture({
      card,
      stage,
      isDisabled: () => this.busy || this.limitReached || !this.canExplore(),
      onDecide: (d, offset) => void this.decide(d, card, offset),
    });
    // 正規の動画IDがある本物の作品だけ予告編の候補に登録（条件・3秒待機・配置判定はTrailerController側）。
    if (work.youtubeTrailerId !== undefined && !this.isDemo && tmdbUrl(work.key) !== null) {
      this.trailer.attach({ key: work.key, videoId: work.youtubeTrailerId, card, poster });
    }
    // 初回だけ、操作できるカードが出たら案内を重ねる（再描画では同じ要素を付け直して続きから）。
    if (!this.busy && !this.limitReached && this.canExplore() && this.firstHint.offer((this.snap?.counts.total ?? 0) > 0)) {
      const hint = this.firstHint.element(() => firstHintElement(prefersReducedMotion()));
      if (hint) stage.append(hint);
    }
    wrap.append(stage);
    if ((this.snap?.counts.total ?? 0) === 0) {
      wrap.append(h('p', { id: 'card-hint', class: 'visually-hidden' }, 'カードを左右に動かすか、下のボタンで選べます。カードを選んで←→キーでも操作できます。'));
    } else {
      wrap.append(h('p', { id: 'card-hint', class: 'visually-hidden' }, 'カード選択中は←でスキップ、→であとで観る'));
    }
    return wrap;
  }

  private entryTitle(e: ShelfEntry): string {
    if (e.title) return e.title;
    if (e.title === '') return '作品名未登録';
    return `保存した${mediaTypeOfKey(e.key) === 'movie' ? '映画' : 'シリーズ'} ${e.key}`;
  }

  private renderShelf(): HTMLElement {
    if (this.detailKey) {
      const entry = this.shelfEntries().find((e) => e.key === this.detailKey);
      if (entry) return this.renderDetail(entry);
      this.detailKey = null;
    }
    const sec = h('section', { class: 'screen shelf', 'aria-labelledby': 'shelf-heading' });
    // 見出しは読み上げ用にだけ残し、画面には出さない（下部タブで画面名が分かるため）。
    sec.append(h('h2', { id: 'shelf-heading', class: 'screen-title visually-hidden', tabindex: -1, 'data-fid': 'shelf-heading' }, 'あとで観る'));
    if (this.loading) {
      sec.append(h('p', {}, '記録を読み込んでいます'));
      return sec;
    }
    if (this.dbProblem) {
      sec.append(this.dbProblemPanel());
      return sec;
    }
    const all = this.shelfEntries();
    const shown = this.visibleShelf();
    // 保存数・保存先の行は画面に出さない（読み上げ用にだけ残す）。
    sec.append(
      h('p', { class: 'lead visually-hidden' }, `${all.length}作品 · この端末に保存`, this.filter !== 'all' || this.genre !== NO_GENRE ? `（表示中 ${shown.length}作品）` : ''),
    );
    // 一覧のスクロール中も、種類・ジャンルとランダムで選ぶを上部（ヘッダーの直下）に追従させる。
    const sticky = h('div', { class: 'shelf-sticky' }, this.filterGroup('shelf-filter'));
    sec.append(sticky);
    if (all.length === 0) {
      sec.append(
        h('div', { class: 'state-panel shelf-empty' },
          h('p', { class: 'empty-title' }, '気になる1本を、ここに。'),
          h('button', { type: 'button', class: 'btn primary', 'data-fid': 'shelf-empty-discover', 'data-lock': true, onclick: () => this.setScreen('discover') }, '作品を探す'),
        ),
      );
      return sec;
    }
    if (this.filter === 'anime' && all.some((e) => e.isJapaneseAnime === null)) {
      sec.append(h('p', { class: 'note' }, '作品情報がない記録はアニメの絞り込みに含まれません'));
    }
    if (this.filter === 'tv' && all.some((e) => !e.work && mediaTypeOfKey(e.key) === 'tv')) {
      sec.append(h('p', { class: 'note' }, '今回の一覧に作品情報がない記録はドラマの絞り込みに含まれません（すべてで表示されます）'));
    }
    if (this.genre !== NO_GENRE && all.some((e) => !e.work)) {
      sec.append(h('p', { class: 'note' }, '今回の一覧に作品情報がない記録はジャンルの絞り込みに含まれません'));
    }
    if (shown.length === 0) {
      sec.append(
        h('div', { class: 'state-panel' },
          h('p', {}, this.genre !== NO_GENRE ? 'この条件の保存作品はありません' : 'この種類の保存作品はありません'),
          h('button', { type: 'button', class: 'btn', 'data-lock': true, 'data-fid': 'shelf-see-all', onclick: () => this.resetFilters() }, 'すべてを見る'),
        ),
      );
      return sec;
    }
    sticky.append(
      h('div', { class: 'shelf-tools' },
        h('button', {
          type: 'button', class: 'btn random-pick', 'data-fid': 'shelf-random', 'data-lock': true, disabled: this.busy,
          'aria-haspopup': 'dialog', 'aria-label': `ランダムで選ぶ（表示中の${shown.length}作品から）`, onclick: () => this.pickRandom(),
        }, icon('dice'), 'ランダムで選ぶ'),
        h('p', { class: 'sort-note' }, '記録更新順（新しい順）'),
      ),
    );
    const list = h('ul', { class: 'shelf-grid' });
    for (const e of shown) {
      const title = this.entryTitle(e);
      const label = e.work || e.meta ? mediaLabel(mediaTypeOfKey(e.key), e.isJapaneseAnime, e.work?.genreIds) : '情報未取得';
      list.append(
        h(
          'li',
          { class: 'shelf-cell' },
          h(
            'button',
            { type: 'button', class: 'shelf-item', 'data-fid': `shelf-${e.key}`, 'data-lock': true, onclick: () => this.openDetail(e.key) },
            this.posterEl(idOfKey(e.key), e.posterPath, e.title ?? '', 'shelf-poster'),
            h('span', { class: 'shelf-title' }, title),
            h('span', { class: 'shelf-meta' }, label),
          ),
          this.removeButton(e, `remove-${e.key}`),
        ),
      );
    }
    sec.append(list);
    return sec;
  }

  /** 日本語あらすじ→PCプレビューの補足説明の順。どちらも無ければ空。 */
  private overviewText(work: Work): { readonly value: string; readonly source: 'catalog' | 'local-note' } {
    if (work.overview) return { value: work.overview, source: 'catalog' };
    return { value: this.notes.get(work.key) ?? '', source: 'local-note' };
  }

  /** CSSで描く1〜3個の星（★・★★は銀、★★★は金。空星なし。装飾で読み上げは親のaria-labelが担う）。評価保留（1～29票）はnull。 */
  private starsEl(r: RatingView): HTMLElement | null {
    if (r.stars === 0 || r.medal === null) return null;
    return h(
      'span',
      { class: `stars stars-${r.medal}`, 'aria-hidden': 'true', 'data-stars': r.stars },
      ...Array.from({ length: r.stars }, () => h('span', { class: 'star' })),
    );
  }

  /**
   * カード右上の星だけの表示（帯・背景なし・数値なし。操作不可・pointer-events noneでスワイプは透過）。
   * 評価が無い・1～29票（評価保留）なら何も出さない（偽の星やバッジ・読み上げを出さない）。
   */
  private ratingRibbon(r: RatingView | null): HTMLElement | null {
    if (!r || r.pending || r.starLabel === null) return null;
    const stars = this.starsEl(r);
    if (!stars) return null;
    return h(
      'div',
      {
        class: `rating-ribbon ribbon-${r.medal}`,
        role: 'img',
        title: r.starLabel,
        'aria-label': r.starLabel,
        'data-fid': 'rating',
        'data-stars': r.stars,
      },
      stars,
    );
  }

  /**
   * 詳細の外部リンク2つ（「作品を確認」＝TMDB作品ページ、「配信先を確認」＝TMDBの日本の配信先ページ）。
   * 検証済みの実作品キーだけ。押した時だけ新しいタブで開き、自動通信はしない。架空デモはnull。
   */
  private detailLinksEl(e: ShelfEntry, title: string): HTMLElement | null {
    const work = this.isDemo ? null : tmdbUrl(e.key);
    const watch = this.isDemo ? null : tmdbWatchUrl(e.key);
    if (!work || !watch) return null;
    const ext = (): SVGElement => {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 16 16');
      svg.setAttribute('width', '12');
      svg.setAttribute('height', '12');
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('focusable', 'false');
      svg.setAttribute('class', 'detail-link-ext');
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', 'M6 3h7v7M13 3 4 12');
      p.setAttribute('fill', 'none');
      p.setAttribute('stroke', 'currentColor');
      p.setAttribute('stroke-width', '1.8');
      p.setAttribute('stroke-linecap', 'round');
      p.setAttribute('stroke-linejoin', 'round');
      svg.append(p);
      return svg;
    };
    const link = (href: string, label: string, fid: string, aria: string): HTMLElement =>
      h('a', { class: 'detail-link', href, target: '_blank', rel: 'noopener noreferrer', 'data-fid': fid, 'aria-label': aria },
        h('span', { class: 'detail-link-label' }, label), ext());
    return h(
      'div',
      { class: 'detail-links', 'data-fid': 'detail-links' },
      link(work, '作品を確認', 'detail-tmdb', `作品を確認: ${title}（TMDB・新しいタブ）`),
      link(watch, '配信先を確認', 'detail-watch', `配信先を確認: ${title}（TMDB・新しいタブ）`),
    );
  }

  /** 詳細上部の丸い44pxアイコンボタン（SVGは装飾、名前はaria-label）。 */
  private detailIconBtn(fid: string, label: string, d: string, onclick: () => void, extra: Record<string, string> = {}): HTMLElement {
    const btn = h('button', { type: 'button', class: 'detail-icon-btn', 'data-fid': fid, 'aria-label': label, title: label, onclick: () => onclick(), ...extra });
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '22');
    svg.setAttribute('height', '22');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', d);
    p.setAttribute('fill', 'none');
    p.setAttribute('stroke', 'currentColor');
    p.setAttribute('stroke-width', '2');
    p.setAttribute('stroke-linecap', 'round');
    p.setAttribute('stroke-linejoin', 'round');
    svg.append(p);
    btn.append(svg);
    return btn;
  }

  /**
   * 共有シート（下から出る小さなdialog）。実作品だけ。開いただけでは外部通信しない。
   * X（投稿画面）・LINE（共有画面）・リンクをコピー・その他（navigator.share対応時のみ）・キャンセル。
   * 渡すのは作品名と作品別共有ページの公開URL（TMDBの公開番号のみ）だけで、記録・履歴・現在のURLは渡さない。
   * Escape・キャンセル・×で閉じ、開いたボタンへfocusを戻す。
   */
  private openShareSheet(e: ShelfEntry, opener: HTMLElement): void {
    const isReal = !this.isDemo && tmdbUrl(e.key) !== null;
    const target = { title: e.title, isReal, publicUrl: PUBLIC_SITE_URL, key: isReal ? e.key : null };
    const xHref = shareIntentUrl(target);
    const lineHref = lineShareUrl(target);
    const pageUrl = isReal ? shareWorkUrl(PUBLIC_SITE_URL, e.key) : null;
    const name = (e.title ?? '').trim();
    const dlg = h('dialog', { class: 'share-sheet', 'aria-labelledby': 'share-sheet-title', 'data-fid': 'share-sheet' }) as HTMLDialogElement;
    const status = h('p', { class: 'share-sheet-status', role: 'status', 'aria-live': 'polite' });
    const close = (): void => {
      if (dlg.open) dlg.close();
    };
    dlg.addEventListener('close', () => {
      window.removeEventListener('popstate', close);
      dlg.remove();
      if (opener.isConnected) opener.focus();
    });
    window.addEventListener('popstate', close);
    const extLink = (href: string, label: string, fid: string, aria: string): HTMLElement =>
      h('a', {
        class: 'share-sheet-item', href, target: '_blank', rel: 'noopener noreferrer', referrerpolicy: 'no-referrer',
        'data-fid': fid, 'aria-label': aria, onclick: () => close(),
      }, label);
    const items: HTMLElement[] = [];
    if (xHref) items.push(extLink(xHref, 'X', 'share-x', `Xでシェア: ${name}（新しいタブ。投稿前に内容を確認できます）`));
    if (lineHref) items.push(extLink(lineHref, 'LINE', 'share-line', `LINEで送る: ${name}（新しいタブ）`));
    if (pageUrl) {
      items.push(h('button', {
        type: 'button', class: 'share-sheet-item', 'data-fid': 'share-copy',
        onclick: async () => {
          let ok = false;
          try {
            if (navigator.clipboard?.writeText) {
              await navigator.clipboard.writeText(pageUrl);
              ok = true;
            }
          } catch {
            ok = false;
          }
          if (ok) {
            status.textContent = 'リンクをコピーしました';
          } else {
            // コピーできない環境では選択可能な欄にURLを出す。
            status.replaceChildren(
              'コピーできませんでした。下のリンクを選んでコピーしてください。',
              h('input', { type: 'text', class: 'share-sheet-url', readonly: true, value: pageUrl, 'aria-label': '共有リンク', onfocus: (ev: Event) => (ev.target as HTMLInputElement).select() }),
            );
          }
        },
      }, 'リンクをコピー'));
      if (typeof navigator.share === 'function') {
        items.push(h('button', {
          type: 'button', class: 'share-sheet-item', 'data-fid': 'share-more',
          onclick: async () => {
            try {
              await navigator.share({ title: name, url: pageUrl });
              close();
            } catch {
              // 利用者の取消は何もしない。
            }
          },
        }, 'その他'));
      }
    }
    dlg.append(
      h('h2', { class: 'share-sheet-title', id: 'share-sheet-title' }, '共有'),
      h('div', { class: 'share-sheet-items' }, ...items),
      status,
      h('button', { type: 'button', class: 'btn share-sheet-cancel', 'data-fid': 'share-cancel', onclick: () => close() }, 'キャンセル'),
    );
    // Escapeはdialogのcancel→closeで閉じる（closeでfocus復帰）。
    dlg.addEventListener('click', (ev) => {
      if (ev.target === dlg) close();
    });
    document.body.append(dlg);
    dlg.showModal();
    (items[0] ?? dlg.querySelector<HTMLElement>('.share-sheet-cancel'))?.focus();
  }

  /** 詳細の評価。点数・件数は常に残し、1～29票は星を出さず「評価保留」を明示する。 */
  private ratingEl(tag: 'li' | 'p', r: RatingView, cls: string): HTMLElement {
    const el = h(
      tag,
      { class: r.pending ? `${cls} rating-pending` : cls, title: r.label, 'aria-label': r.label, 'data-fid': 'rating' },
    );
    const stars = this.starsEl(r);
    if (stars) el.append(stars);
    el.append(
      h('span', { class: 'rating-score', 'aria-hidden': 'true' }, r.score),
      h('span', { class: 'rating-count', 'aria-hidden': 'true' }, r.count),
    );
    if (r.pending) el.append(h('span', { class: 'rating-count rating-pending-note', 'aria-hidden': 'true' }, RATING_PENDING_TEXT));
    return el;
  }

  /** 長期DB表示中に、今の一覧より前の取得時点の作品ならその取得日時（現在の配信を保証しない旨の案内用）。 */
  private pastSourceAt(e: ShelfEntry): string | null {
    const cat = this.library ? this.snap?.catalog : null;
    if (!cat) return null;
    const at = this.library?.entry(e.key)?.sourceFetchedAt ?? e.meta?.sourceFetchedAt ?? null;
    const t = parseIsoDateTime(at ?? '');
    const cur = parseIsoDateTime(cat.sourceFetchedAt);
    return at !== null && t !== null && cur !== null && t < cur ? at : null;
  }

  private renderDetail(e: ShelfEntry): HTMLElement {
    const title = this.entryTitle(e);
    const sec = h('section', { class: 'screen detail', 'aria-labelledby': 'detail-heading' });
    // 上部：左に戻る（←）、右に共有（トレイから上向き矢印）。どちらも44pxの丸ボタンで名前はaria-label。
    const bar = h('div', { class: 'detail-topbar' },
      this.detailIconBtn('detail-back', 'あとで観るに戻る', 'M15 5l-7 7 7 7', () => this.closeDetail(true)),
    );
    const canShare = !this.isDemo && tmdbUrl(e.key) !== null && !!(e.title ?? '').trim();
    if (canShare) {
      const shareBtn: HTMLElement = this.detailIconBtn('detail-share', '共有', 'M12 15V4M7.5 8.5 12 4l4.5 4.5M5 13v6h14v-6',
        () => this.openShareSheet(e, shareBtn), { 'aria-haspopup': 'dialog' });
      bar.append(shareBtn);
    }
    sec.append(
      bar,
      h('div', { class: 'detail-figure' }, this.posterEl(idOfKey(e.key), e.posterPath, e.title ?? '', 'detail-poster')),
      h('h2', { id: 'detail-heading', class: 'detail-title', tabindex: -1, 'data-fid': 'detail-heading' }, title),
    );
    // 映画の上映時間・監督（作品が一覧に無く保存棚だけのときも保存時の値で）。
    const mk = mediaTypeOfKey(e.key);
    const info = mk !== null ? movieInfoText(mk, e.work?.movieInfo ?? e.meta?.movieInfo) : null;
    if (info) sec.append(h('p', { class: 'meta detail-movie-info', 'data-fid': 'detail-movie-info' }, info));
    const links = this.detailLinksEl(e, title);
    if (links) sec.append(links, h('p', { class: 'note tmdb-about' }, 'TMDBは映画やドラマの情報を集めたデータベースです。'));
    const past = this.pastSourceAt(e);
    if (past) {
      sec.append(
        h('p', { class: 'note', 'data-fid': 'detail-past' }, `${formatJst(past)}の取得時点の候補です。現在も配信されているとは限りません。視聴前に各配信サービスで確認してください。`),
      );
    }
    if (e.work) {
      const meta = [mediaLabel(e.work.mediaType, e.work.isJapaneseAnime, e.work.genreIds), e.work.year !== null ? String(e.work.year) : null]
        .filter(Boolean)
        .join(' · ');
      const text = this.overviewText(e.work);
      const rating = ratingView(e.work);
      sec.append(h('p', { class: 'meta' }, meta));
      const gl = genreLabels(e.work.genreIds);
      if (gl.length) {
        sec.append(h('ul', { class: 'detail-genres', 'aria-label': 'ジャンル' }, ...gl.map((g) => h('li', { class: 'tag tag-genre' }, g))));
      }
      if (rating) sec.append(this.ratingEl('p', rating, 'rating detail-rating'));
      sec.append(
        text.value
          ? h('p', { class: 'overview', 'data-source': text.source }, text.value)
          : h('p', { class: 'overview missing' }, OVERVIEW_UNAVAILABLE),
      );
    } else if (e.meta) {
      sec.append(
        h('p', { class: 'meta' }, mediaLabel(e.meta.mediaType, e.meta.isJapaneseAnime)),
        h('p', { class: 'note' }, '今回の一覧では確認できません'),
        h('p', { class: 'overview missing' }, '現在の一覧に作品情報がありません'),
      );
    } else {
      sec.append(h('p', { class: 'meta' }, '情報未取得'), h('p', { class: 'overview missing' }, '現在の一覧に作品情報がありません'));
    }
    if (!links) sec.append(h('p', { class: 'note' }, '架空デモ作品のため外部リンクはありません'));
    // 削除はポスター上の×ではなく、下部の通常ボタンから（確認ダイアログは一覧の×と共通）。
    sec.append(
      h('div', { class: 'detail-remove-row' },
        h('button', {
          type: 'button', class: 'btn detail-remove', 'data-fid': 'detail-remove', 'data-lock': true, disabled: this.busy,
          'aria-haspopup': 'dialog', onclick: () => this.confirmRemove(e, 'detail-remove'),
        }, 'あとで観るから消す'),
      ),
    );
    return sec;
  }

  private renderActions(): void {
    this.actions.replaceChildren();
    if (this.screen !== 'discover' || this.dbProblem || this.loading || !this.canExplore() || !this.snap?.catalog) {
      this.actions.hidden = true;
      return;
    }
    const canBack = this.undo !== null;
    if (!this.currentKey && !canBack) {
      this.actions.hidden = true;
      return;
    }
    // 操作帯はカードがある時だけ見せる（カードが無い時は非表示の「戻る」だけが残る）。
    this.actions.hidden = !this.currentKey;
    // 直前の判断を1つだけ取り消して前の作品へ戻る（最初の判断前は無効）。
    // 現在は画面に出さない：hidden属性とCSSで完全に非表示、Tab対象外。処理（doUndo）は将来用に残す。
    this.actions.append(
      h('button', {
        type: 'button', class: 'act back', 'data-fid': 'back', 'data-lock': true, 'data-locked-off': String(!canBack),
        disabled: this.busy || !canBack, title: '直前の判断を取り消して前の作品に戻る',
        hidden: true, tabindex: -1,
        onclick: () => void this.doUndo(),
      }, h('span', { class: 'act-symbol', 'aria-hidden': 'true' }, '↶'), h('span', { class: 'act-label' }, '戻る')),
    );
    if (!this.currentKey) return;
    const off = this.limitReached;
    const title = this.works.get(this.currentKey)?.title || '作品名未登録';
    this.actions.append(
      h('button', {
        type: 'button', class: 'act skip', 'data-fid': 'skip', 'data-lock': true, 'data-locked-off': String(off),
        disabled: this.busy || off, 'aria-label': `スキップ: ${title}`,
        onclick: () => void this.decide('skip', this.view.querySelector<HTMLElement>('.ticket') ?? undefined),
      }, h('span', { class: 'act-label' }, 'スキップ')),
      h('button', {
        type: 'button', class: 'act save', 'data-fid': 'save', 'data-lock': true, 'data-locked-off': String(off),
        disabled: this.busy || off, 'aria-label': `あとで観る: ${title}`,
        onclick: () => void this.decide('save', this.view.querySelector<HTMLElement>('.ticket') ?? undefined),
      }, h('span', { class: 'act-symbol', 'aria-hidden': 'true' }, icon('heart')), 'あとで観る'),
    );
  }

  private renderNav(): void {
    const saved = this.snap?.counts.saved ?? 0;
    const tab = (s: Screen, label: string, extra?: string): HTMLElement =>
      h('button', {
        type: 'button', class: 'tab', 'data-fid': `tab-${s}`, 'data-lock': true, disabled: this.busy,
        'aria-current': this.screen === s ? 'page' : null, onclick: () => this.setScreen(s),
      }, icon(s === 'discover' ? 'film' : 'bookmark'), h('span', { class: 'tab-label' }, label), extra ? h('span', { class: 'count' }, extra) : null);
    this.nav.replaceChildren(tab('discover', '探す'), tab('shelf', 'あとで観る', String(saved)));
  }
}

export interface FlyOutInput {
  /** 右（あとで観る）=1、左（スキップ）=-1。 */
  readonly dir: 1 | -1;
  /** 指を離した時点の横ずれ（ボタン・キーは0）。 */
  readonly offset: number;
  /** 離した時点の見た目の外接矩形（傾き込み）。 */
  readonly rectLeft: number;
  readonly rectWidth: number;
  /** 傾ける前のカードの実寸。 */
  readonly cardWidth: number;
  readonly cardHeight: number;
  readonly viewportWidth: number;
}

export interface FlyOutPlan {
  readonly from: string;
  readonly to: string;
  readonly duration: number;
  readonly easing: string;
  /** 横の移動先（translateX）。 */
  readonly targetX: number;
  readonly targetY: number;
  readonly fromRotate: number;
  readonly toRotate: number;
}

export interface OverviewRevealInput {
  readonly scrollY: number;
  /** 見えている高さ（モバイルはvisualViewport）。 */
  readonly viewportHeight: number;
  /** タイトル・本文の上端（画面座標。getBoundingClientRect().top）。 */
  readonly titleTop: number;
  readonly overviewTop: number;
  /** 文書の最大スクロール量。 */
  readonly maxScroll: number;
}

/** 「見放題は◯◯のみ」タグの表示名（各社の正式な表記）。 */
export const SOLE_SERVICE_LABELS: Readonly<Record<SoleJpService, string>> = {
  netflix: 'Netflix',
  primeVideo: 'Prime Video',
  unext: 'U-NEXT',
  hulu: 'Hulu',
  abema: 'ABEMA',
};

/**
 * 探すの現在カードに出す「見放題は◯◯のみ」タグ。
 * 期限切れ・鮮度未確認・デモ・情報なし（未知値を含む）は出さない。
 */
export function soleServiceTag(
  work: Pick<Work, 'soleJpService'>,
  ctx: { readonly isDemo: boolean; readonly freshness: FreshnessStatus | null | undefined },
): { readonly service: SoleJpService; readonly label: string } | null {
  if (ctx.isDemo || !ctx.freshness || ctx.freshness === 'expired' || ctx.freshness === 'unverified') return null;
  const s = work.soleJpService;
  if (!isSoleJpService(s)) return null;
  return { service: s, label: `見放題は${SOLE_SERVICE_LABELS[s]}のみ` };
}

/** 本文冒頭を置く位置（画面上端からの割合）。 */
export const OVERVIEW_READ_LINE = 0.2;
/** タイトルの上に残す余白（px）。 */
export const OVERVIEW_TITLE_MARGIN = 12;

/**
 * あらすじ展開時のスクロール先。本文冒頭を画面上部2割付近へ置くが、タイトル（とその下のタグ）は
 * 上端で切らない側を優先する。文書の範囲内に収め、短い本文で届かない分は届く所まで（少しだけ動く）。
 * 動かす必要がほぼ無ければnull。
 */
export function overviewRevealTop(input: OverviewRevealInput): number | null {
  const { scrollY, viewportHeight, titleTop, overviewTop, maxScroll } = input;
  if (![scrollY, viewportHeight, titleTop, overviewTop, maxScroll].every(Number.isFinite) || viewportHeight <= 0) return null;
  const delta = Math.min(overviewTop - viewportHeight * OVERVIEW_READ_LINE, titleTop - OVERVIEW_TITLE_MARGIN);
  const top = Math.round(Math.max(0, Math.min(Math.max(0, maxScroll), scrollY + delta)));
  return Math.abs(top - scrollY) < 2 ? null : top;
}

export const FLY_OUT_DURATION_MS = 350;
/** 初速を持って出て、後半にかけて加速する（投げた札が抜けていく動き）。 */
export const FLY_OUT_EASING = 'cubic-bezier(.35,.16,.65,.65)';
/** 画面外へ抜けたあとに足す小さな余白（px）。 */
const FLY_OUT_GAP = 12;

/**
 * 送り出しの経路。離した位置と傾きから始め、少しだけ傾きを増しながら軽く上へ、
 * 傾いた札の外接幅が実際に画面外へ抜ける距離＋少しの所まで動かす（遠くへ飛ばしすぎない）。
 */
export function flyOutPlan(input: FlyOutInput): FlyOutPlan {
  const { dir, offset } = input;
  const fromRotate = Math.max(-24, Math.min(24, offset / 60));
  const toRotate = dir * Math.min(24, Math.max(dir * fromRotate, 0) + 8);
  const rad = (Math.abs(toRotate) * Math.PI) / 180;
  const halfWidth = (input.cardWidth / 2) * Math.cos(rad) + (input.cardHeight / 2) * Math.sin(rad);
  const centerX = input.rectLeft + input.rectWidth / 2;
  const endCenter = dir > 0 ? input.viewportWidth + halfWidth + FLY_OUT_GAP : -halfWidth - FLY_OUT_GAP;
  const targetX = offset + dir * Math.max(dir * (endCenter - centerX), 0);
  const targetY = -Math.round(Math.min(64, input.cardHeight * 0.1));
  const r = (n: number): number => Math.round(n * 100) / 100;
  return {
    from: `translate(${r(offset)}px, 0px) rotate(${r(fromRotate)}deg)`,
    to: `translate(${r(targetX)}px, ${targetY}px) rotate(${r(toRotate)}deg)`,
    duration: FLY_OUT_DURATION_MS,
    easing: FLY_OUT_EASING,
    targetX,
    targetY,
    fromRotate,
    toRotate,
  };
}

export async function startApp(root: HTMLElement, options: AppOptions = {}): Promise<App> {
  const app = new App(root, options);
  await app.start();
  return app;
}
