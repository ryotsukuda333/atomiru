// 個人PC用ローカルpreview。127.0.0.1:45283だけで待受け、Hostは厳密一致。
// - /           : 共通キャッシュ版の組込み済みアプリ（dist-pc/site内の静的ファイルのみ）
// - /api/catalog: GETのみ。ローカルの非公開キャッシュを読むだけで上流は呼ばない
// - /setup      : 手動の1回更新。POSTされたJWTはその1バッチの間だけメモリに置く（保存・表示・記録しない）
// - /status     : 段階・件数・エラー分類だけ
// キャッシュは os.homedir()/.miru-swipe-private に正規化済みカタログだけ（画像は保存しない）。72hで削除。
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { homedir } from 'node:os';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { buildCatalog, toImageConfig, type SlotName, type SlotPages } from '../worker/catalog-builder';
import { createTmdbAdapter, resolveNetflixProviderId, type ResolveResult, type TmdbRequest, type TmdbResponseMap } from '../worker/tmdb-adapter';
import type { DiscoverPage, FetchPort, GenreEntry } from '../worker/types';
import {
  INITIAL_REFILL_CURSORS,
  MAX_SLOT_PAGE,
  SLOT_ORDER,
  compareRequestedVersion,
  isRefillFilter,
  isValidCursors,
  parseRefillVersion,
  refillCatalog,
  type RefillCursors,
  type RefillDiscoverOutcome,
  type SlotCursor,
} from '../worker/refill';
import { MAX_CATALOG_AGE_MS, toJstDate } from '../src/domain/time';
import { INITIAL_MAX_ITEMS, MAX_CATALOG_BYTES, isPosterPath, parseCatalogJson } from '../src/domain/validate';

export const PREVIEW_HOSTNAME = '127.0.0.1';
export const PREVIEW_PORT = 45283;
export const DAILY_CALL_LIMIT = 18;
export const MIN_CALL_INTERVAL_MS = 1000;
export const CACHE_TTL_MS = 72 * 60 * 60 * 1000;
export const MAX_FORM_BYTES = 4096;
export const STATE_DIR_NAME = '.miru-swipe-private';
/** ja-JPのAnimationは「アニメーション」または「アニメ」。英語名も許容。 */
export const PREVIEW_ANIMATION_GENRE_NAMES: readonly string[] = ['アニメーション', 'アニメ', 'Animation'];
/** 1 config + 2 providers + 2 genres + 3 movie + 3 tv + 2 animeMovie + 2 animeTv。 */
export const SLOT_PAGES: Readonly<Record<SlotName, number>> = { movie: 3, tv: 3, animeMovie: 2, animeTv: 2 };
export const PLANNED_CALLS = 1 + 2 + 2 + 3 + 3 + 2 + 2;

/** 追加読込み用の一時セッション（トークンはメモリだけ）の寿命。 */
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
/** /api/refill の待ち行列上限（超えたら503 busy）。 */
export const MAX_PENDING_REFILLS = 4;

const CATALOG_FILE = 'catalog.json';
const BUDGET_FILE = 'budget.json';
/** 現行カタログversionに紐づくrefillカーソル（非公開・トークンや上流本文は含まない）。 */
const REFILL_FILE = 'refill.json';
/** 旧版（refill.json無し）カタログのAnimationジャンルID（TMDB）。 */
const LEGACY_ANIMATION_GENRE_ID = 16;
/** 429にretryAtが無いときの安全側クールダウン。 */
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 24 * 60 * 60 * 1000;

interface RefillState {
  readonly version: string;
  readonly animationGenreId: number;
  readonly cursors: RefillCursors;
}
const JWT = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;

// ---- 状態 ----

export type Stage =
  | 'idle'
  | 'configuration'
  | 'providers'
  | 'genres'
  | 'discover'
  | 'building'
  | 'saving'
  | 'done'
  | 'error';

export interface PreviewStatus {
  stage: Stage;
  callsMade: number;
  plannedCalls: number;
  dailyUsed: number;
  dailyLimit: number;
  items: number | null;
  itemsWithPoster: number | null;
  excluded: Record<string, number> | null;
  errorCategory: string | null;
  retryAt: string | null;
  /** 追加読込みセッションがメモリにあるか（トークン自体は出さない）。 */
  sessionActive: boolean;
}

interface Budget {
  jstDate: string;
  used: number;
  retryAt: number | null;
  lastSuccessJst: string | null;
}

class Stop extends Error {
  constructor(readonly category: string) {
    super(category);
  }
}

export interface PreviewOptions {
  readonly stateDir?: string;
  readonly siteDir?: string;
  readonly fetch?: FetchPort;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** 既定 127.0.0.1:45283。試験でだけ変える。 */
  readonly expectedHost?: string;
  /** セッション失効タイマー（試験用に差替え可）。 */
  readonly timers?: {
    set(fn: () => void, ms: number): unknown;
    clear(handle: unknown): void;
  };
}

export interface Preview {
  readonly handle: (req: IncomingMessage, res: ServerResponse) => void;
  readonly status: () => PreviewStatus;
  /** 実行中バッチの完了待ち（試験用）。 */
  readonly idle: () => Promise<void>;
  readonly sweep: () => void;
  setExpectedHost(host: string): void;
  /** セッション（メモリ上のトークン参照）を破棄する。停止時に呼ぶ。 */
  stop(): void;
}

// ---- ファイル（制限付き権限・原子的置換） ----

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* Windowsでは無視される */
  }
}

function writePrivateAtomic(dir: string, name: string, data: string): void {
  ensurePrivateDir(dir);
  const tmp = join(dir, `${name}.${process.pid}.tmp`);
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* ignore */
  }
  renameSync(tmp, join(dir, name));
}

function removeQuiet(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    /* 既に無い */
  }
}

// ---- 静的ファイル（起動時に列挙した既知パスだけ） ----

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function indexSite(siteDir: string): Map<string, { file: string; type: string }> {
  const map = new Map<string, { file: string; type: string }>();
  if (!existsSync(siteDir)) return map;
  const root = realpathSync(siteDir);
  const walk = (dir: string, depth: number): void => {
    if (depth > 8 || map.size > 2000) return;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith('.')) continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (ent.isFile()) {
        const type = CONTENT_TYPES[extname(ent.name).toLowerCase()];
        const rel = relative(root, full);
        if (type === undefined || rel.startsWith('..')) continue;
        map.set('/' + rel.split(sep).join('/'), { file: full, type });
      }
    }
  };
  walk(root, 0);
  const index = map.get('/index.html');
  if (index) map.set('/', index);
  return map;
}

// ---- HTTP応答 ----

const BASE_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};
const PAGE_CSP = "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
const APP_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' https://image.tmdb.org; " +
  "connect-src 'self'; font-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; " +
  "form-action 'none'; frame-ancestors 'none'";

function send(res: ServerResponse, status: number, body: string | Buffer | null, headers: Record<string, string> = {}): void {
  res.writeHead(status, { ...BASE_HEADERS, 'Content-Security-Policy': PAGE_CSP, ...headers });
  res.end(body ?? undefined);
}
function sendText(res: ServerResponse, status: number, text: string, extra: Record<string, string> = {}): void {
  send(res, status, text, { 'Content-Type': 'text/plain; charset=utf-8', ...extra });
}
function sendJson(res: ServerResponse, status: number, value: unknown, extra: Record<string, string> = {}): void {
  send(res, status, JSON.stringify(value), { 'Content-Type': 'application/json; charset=utf-8', ...extra });
}
// /setup フォームだけは same-origin。no-referrer だとブラウザがフォームPOSTの Origin を "null" にし、
// 厳格な Origin 照合で正規の送信まで403になる。他の応答は no-referrer のまま。Origin "null" は決して受理しない。
const SETUP_REFERRER_POLICY = 'same-origin';
function page(title: string, body: string, referrer: 'no-referrer' | 'same-origin' = 'no-referrer'): string {
  return (
    `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="referrer" content="${referrer}">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head><body>${body}</body></html>`
  );
}
export const TMDB_API_SETTINGS_URL = 'https://www.themoviedb.org/settings/api';
const SETUP_PAGE = page(
  'アトミル 設定',
  '<h1>アトミルの設定</h1>' +
    '<p>このアプリは、作品の情報を TMDB（映画・ドラマのデータベース）から取得します。' +
    'Netflix のパスワードは不要です。入力もしないでください。</p>' +
    '<p>すでに有効な作品データがある場合は、何も入力しなくても<a href="/">アプリ</a>をそのまま使えます。</p>' +
    '<h2>自動補充を有効にする</h2>' +
    '<p>作品が残り少なくなったときに、アプリが自動で新しい作品を読み込めるようにします。</p>' +
    '<ol>' +
    `<li><a href="${TMDB_API_SETTINGS_URL}" target="_blank" rel="noopener noreferrer">TMDB の API 設定ページ</a>を開きます（TMDB へのログインが必要です）。</li>` +
    '<li>「API読み取りアクセストークン」（API Read Access Token）をコピーします。短い「APIキー」（API Key）ではありません。長い文字列のほうです。</li>' +
    '<li>下の欄に貼り付けて、ボタンを押します。</li>' +
    '</ol>' +
    '<p>注意: このトークンをチャットボットやAIなど、ほかの場所には貼り付けないでください。</p>' +
    '<p>トークンはこのPCのメモリだけに最大12時間置きます。PCのシャットダウンやpreviewの停止で消えます。' +
    'ファイル保存・画面表示・ログ記録はしません。自動で料金がかかることはありません。' +
    '1日の取得回数は合計18回までです。作品データが無いか古い場合は、最初に1回まとめて取得します。</p>' +
    '<form method="POST" action="/session" autocomplete="off">' +
    '<label>API読み取りアクセストークン <input type="password" name="token" autocomplete="off" required spellcheck="false"></label> ' +
    '<button type="submit">自動補充を有効にする</button></form>' +
    '<details><summary>上級者向け：手動で1回だけ更新する</summary>' +
    '<p>自動補充を使わず、作品データを1回だけ取り直します。トークンはこの1回の更新中だけメモリに置き、保存・表示・記録しません。</p>' +
    '<form method="POST" action="/setup" autocomplete="off">' +
    '<label>API読み取りアクセストークン <input type="password" name="token" autocomplete="off" required spellcheck="false"></label> ' +
    '<button type="submit">1回だけ更新する</button></form></details>' +
    '<p>進行状況（技術者向け）: <a href="/status">/status</a></p>',
  SETUP_REFERRER_POLICY,
);
function resultPage(message: string): string {
  return page('アトミル preview', `<p>${message}</p><p><a href="/">アプリを開く</a></p><p>進行状況（技術者向け）: <a href="/status">/status</a></p>`);
}

/** 読取り上限付きで本文を読む。上限超過はnull（以降は読まない）。 */
function readBounded(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  return new Promise((resolveBody) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (v: Buffer | null): void => {
      if (done) return;
      done = true;
      req.removeAllListeners('data');
      resolveBody(v);
    };
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        finish(null);
        req.pause();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => finish(Buffer.concat(chunks)));
    req.on('error', () => finish(null));
  });
}

export function isJwt(token: string): boolean {
  if (token.length > MAX_FORM_BYTES || !JWT.test(token)) return false;
  try {
    const header: unknown = JSON.parse(Buffer.from(token.split('.')[0] as string, 'base64url').toString('utf8'));
    return typeof header === 'object' && header !== null && typeof (header as { alg?: unknown }).alg === 'string';
  } catch {
    return false;
  }
}

function resolveAnimation(genres: readonly GenreEntry[]): ResolveResult {
  const ids = [...new Set(genres.filter((g) => PREVIEW_ANIMATION_GENRE_NAMES.includes(g.name.trim())).map((g) => g.id))];
  if (ids.length === 0) return { ok: false, reason: 'not_found' };
  if (ids.length > 1) return { ok: false, reason: 'ambiguous' };
  return { ok: true, id: ids[0] as number };
}

/** ポスター付きを優先：全件が上限内ならそのまま、超えるならポスター無しを落とす。 */
export function preferPosters(slots: readonly SlotPages[]): SlotPages[] {
  const all = new Set<string>();
  const withPoster = new Set<string>();
  for (const s of slots)
    for (const p of s.pages)
      for (const it of p.results) {
        const k = `${it.mediaType}:${it.id}`;
        all.add(k);
        if (isPosterPath(it.posterPath)) withPoster.add(k);
      }
  if (all.size <= INITIAL_MAX_ITEMS || withPoster.size === 0) return [...slots];
  return slots.map((s) => ({
    slot: s.slot,
    pages: s.pages.map((p): DiscoverPage => ({ ...p, results: p.results.filter((it) => isPosterPath(it.posterPath)) })),
  }));
}

// ---- 本体 ----

export function createPreview(options: PreviewOptions = {}): Preview {
  const stateDir = options.stateDir ?? join(homedir(), STATE_DIR_NAME);
  const siteDir = options.siteDir ?? join(dirname(fileURLToPath(import.meta.url)), 'site');
  const fetchPort: FetchPort = options.fetch ?? ((input, init) => fetch(input, init));
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let expectedHost = options.expectedHost ?? `${PREVIEW_HOSTNAME}:${PREVIEW_PORT}`;
  const catalogPath = join(stateDir, CATALOG_FILE);
  const budgetPath = join(stateDir, BUDGET_FILE);
  const site = indexSite(siteDir);
  const refillPath = join(stateDir, REFILL_FILE);
  const timers = options.timers ?? {
    set: (fn: () => void, ms: number): unknown => {
      const t = setTimeout(fn, ms);
      t.unref();
      return t;
    },
    clear: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
  };

  let running: Promise<void> | null = null;
  // 初回バッチとrefillを直列化する鎖（同時要求は順番待ち）。
  let chain: Promise<unknown> = Promise.resolve();
  let pendingRefills = 0;
  function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const p = chain.then(fn, fn);
    chain = p.catch(() => undefined);
    return p;
  }

  // 追加読込みセッション。トークンはこのクロージャ内のメモリだけ（保存・表示・記録しない）。
  let session: { token: string; timer: unknown } | null = null;
  function endSession(): void {
    if (session !== null) timers.clear(session.timer);
    session = null;
    st.sessionActive = false;
  }
  function startSession(token: string): void {
    endSession();
    const timer = timers.set(endSession, SESSION_TTL_MS);
    session = { token, timer };
    st.sessionActive = true;
  }
  const st: PreviewStatus = {
    stage: 'idle',
    callsMade: 0,
    plannedCalls: PLANNED_CALLS,
    dailyUsed: 0,
    dailyLimit: DAILY_CALL_LIMIT,
    items: null,
    itemsWithPoster: null,
    excluded: null,
    errorCategory: null,
    retryAt: null,
    sessionActive: false,
  };

  function loadRefillState(): RefillState | null {
    try {
      const raw = JSON.parse(readFileSync(refillPath, 'utf8')) as Partial<RefillState>;
      if (
        typeof raw !== 'object' || raw === null || typeof raw.version !== 'string' ||
        parseRefillVersion(raw.version) === null || !Number.isSafeInteger(raw.animationGenreId) ||
        !isValidCursors(raw.cursors)
      ) {
        return null;
      }
      return { version: raw.version, animationGenreId: raw.animationGenreId as number, cursors: raw.cursors };
    } catch {
      return null;
    }
  }
  /**
   * T16以前（refill.json無し）の有効な初回版カタログ向けの遅延再構成。
   * ファイルが存在しない＋revision 0 ＋日本アニメ全件のgenreIdsに16がある場合だけ。
   * 既存ファイル（壊れ/不一致含む）や .rN 版は決して上書きしない。
   */
  function reconstructLegacyRefillState(base: { version: string; items: readonly { isJapaneseAnime: boolean; genreIds: readonly number[] }[] }): RefillState | null {
    if (existsSync(refillPath)) return null;
    const v = parseRefillVersion(base.version);
    if (v === null || v.revision !== 0) return null;
    const anime = base.items.filter((w) => w.isJapaneseAnime);
    if (anime.length === 0 || !anime.every((w) => w.genreIds.includes(LEGACY_ANIMATION_GENRE_ID))) return null;
    const s: RefillState = { version: base.version, animationGenreId: LEGACY_ANIMATION_GENRE_ID, cursors: { ...INITIAL_REFILL_CURSORS } };
    try {
      saveRefillState(s);
    } catch {
      return null;
    }
    return s;
  }
  function saveRefillState(s: RefillState): void {
    writePrivateAtomic(stateDir, REFILL_FILE, JSON.stringify(s));
  }

  // 予算は永続ファイルが正。壊れていたら安全側（更新しない）。
  function loadBudget(): Budget {
    const today = toJstDate(now());
    if (!existsSync(budgetPath)) return { jstDate: today, used: 0, retryAt: null, lastSuccessJst: null };
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(budgetPath, 'utf8'));
    } catch {
      throw new Stop('budget_state_corrupt');
    }
    const b = raw as Partial<Budget>;
    if (
      typeof b !== 'object' || b === null || typeof b.jstDate !== 'string' ||
      !Number.isSafeInteger(b.used) || (b.used as number) < 0 ||
      !(b.retryAt === null || (typeof b.retryAt === 'number' && Number.isFinite(b.retryAt))) ||
      !(b.lastSuccessJst === null || typeof b.lastSuccessJst === 'string')
    ) {
      throw new Stop('budget_state_corrupt');
    }
    const used = b.jstDate === today ? (b.used as number) : 0;
    return { jstDate: today, used, retryAt: b.retryAt, lastSuccessJst: b.lastSuccessJst };
  }
  function saveBudget(b: Budget): void {
    writePrivateAtomic(stateDir, BUDGET_FILE, JSON.stringify(b));
  }
  function refreshBudgetStatus(): void {
    try {
      const b = loadBudget();
      st.dailyUsed = b.used;
      st.retryAt = b.retryAt !== null && b.retryAt > now() ? new Date(b.retryAt).toISOString() : null;
    } catch {
      /* statusはbest effort */
    }
  }

  /** 開始可否。拒否理由の分類を返す（nullなら開始可）。 */
  function gate(): string | null {
    if (running !== null) return 'busy';
    let b: Budget;
    try {
      b = loadBudget();
    } catch (e) {
      return e instanceof Stop ? e.category : 'budget_state_unreadable';
    }
    if (b.lastSuccessJst === b.jstDate) return 'already_refreshed_today';
    if (b.retryAt !== null && b.retryAt > now()) return 'rate_limited_wait';
    if (b.used + PLANNED_CALLS > DAILY_CALL_LIMIT) return 'daily_budget_insufficient';
    return null;
  }

  /** 各呼出し直前に1回分を永続計上（失敗しても戻さない）。 */
  function precharge(): void {
    const b = loadBudget();
    if (b.used >= DAILY_CALL_LIMIT) throw new Stop('daily_budget_exhausted');
    b.used += 1;
    saveBudget(b);
    st.dailyUsed = b.used;
  }

  function sweep(): void {
    for (const name of safeReaddir(stateDir)) if (name.endsWith('.tmp')) removeQuiet(join(stateDir, name));
    if (!existsSync(catalogPath)) return;
    try {
      const s = statSync(catalogPath);
      if (s.size > MAX_CATALOG_BYTES || now() - s.mtimeMs >= CACHE_TTL_MS) throw new Error('stale');
      const parsed = parseCatalogJson(readFileSync(catalogPath, 'utf8'));
      if (!parsed.ok) throw new Error('invalid');
      const fetched = Date.parse(parsed.catalog.sourceFetchedAt);
      const expires = Date.parse(parsed.catalog.expiresAt);
      const t = now();
      if (!(t - fetched < CACHE_TTL_MS) || !(t < expires)) throw new Error('expired');
    } catch {
      removeQuiet(catalogPath);
    }
  }

  function readCachedCatalog(): string | null {
    sweep();
    try {
      return readFileSync(catalogPath, 'utf8');
    } catch {
      return null;
    }
  }

  async function runBatch(apiToken: string): Promise<void> {
    Object.assign(st, { stage: 'configuration', callsMade: 0, items: null, itemsWithPoster: null, excluded: null, errorCategory: null, retryAt: null });
    const startedAt = now();
    try {
      const adapter = createTmdbAdapter({ fetch: fetchPort, apiToken, now });
      let lastCallEnd: number | null = null;
      const call = async <R extends TmdbRequest>(req: R): Promise<TmdbResponseMap[R['kind']]> => {
        if (lastCallEnd !== null) await sleep(MIN_CALL_INTERVAL_MS);
        precharge();
        st.callsMade++;
        const r = await adapter.execute(req);
        lastCallEnd = now();
        if (!r.ok) {
          if (r.error.kind === 'rate_limited') {
            const b = loadBudget();
            b.retryAt = r.error.retryAt ?? now() + DEFAULT_RATE_LIMIT_COOLDOWN_MS;
            saveBudget(b);
          }
          throw new Stop(`upstream_${r.error.kind}_${req.kind}`);
        }
        return r.value;
      };

      st.stage = 'configuration';
      const config = await call({ kind: 'configuration' });
      const imageConfig = toImageConfig(config, now());
      if (imageConfig === null) throw new Stop('image_config_rejected');

      st.stage = 'providers';
      const pm = resolveNetflixProviderId(await call({ kind: 'providers', mediaType: 'movie' }));
      if (!pm.ok) throw new Stop(`netflix_provider_movie_${pm.reason}`);
      const pt = resolveNetflixProviderId(await call({ kind: 'providers', mediaType: 'tv' }));
      if (!pt.ok) throw new Stop(`netflix_provider_tv_${pt.reason}`);

      st.stage = 'genres';
      const gm = resolveAnimation(await call({ kind: 'genres', mediaType: 'movie' }));
      if (!gm.ok) throw new Stop(`animation_genre_movie_${gm.reason}`);
      const gt = resolveAnimation(await call({ kind: 'genres', mediaType: 'tv' }));
      if (!gt.ok) throw new Stop(`animation_genre_tv_${gt.reason}`);
      if (gm.id !== gt.id) throw new Stop('animation_genre_mismatch');
      const animationGenreId = gm.id;

      st.stage = 'discover';
      // 前回のrefillカーソルが残っていれば、その続きのページから取得する（同じ先頭ページの繰返しを避ける）。
      const prev = loadRefillState();
      const slots: SlotPages[] = [];
      const nextCursors = { ...INITIAL_REFILL_CURSORS } as Record<SlotName, SlotCursor>;
      for (const slot of SLOT_ORDER) {
        const mediaType = slot === 'movie' || slot === 'animeMovie' ? 'movie' : 'tv';
        const providerId = mediaType === 'movie' ? pm.id : pt.id;
        const anime = slot === 'animeMovie' || slot === 'animeTv';
        const pc = prev?.cursors[slot];
        const first =
          pc !== undefined && !pc.done && pc.nextPage + SLOT_PAGES[slot] - 1 <= MAX_SLOT_PAGE ? pc.nextPage : 1;
        const pages: DiscoverPage[] = [];
        let cursor: SlotCursor = { nextPage: first, done: false };
        for (let page = first; page < first + SLOT_PAGES[slot]; page++) {
          const p = await call({
            kind: 'discover',
            mediaType,
            providerId,
            page,
            ...(anime ? { japaneseAnime: { animationGenreId } } : {}),
          });
          const end = p.beyondLastPage || p.results.length === 0 || page >= p.totalPages;
          cursor = { nextPage: page + 1, done: end };
          if (p.beyondLastPage) break;
          pages.push(p);
          if (end) break;
        }
        nextCursors[slot] = cursor;
        slots.push({ slot, pages });
      }

      st.stage = 'building';
      const result = await buildCatalog({
        sourceFetchedAt: startedAt,
        publishPreparedAt: Math.max(now(), startedAt),
        jobDateJst: toJstDate(startedAt),
        providerIds: { movie: [pm.id], tv: [pt.id] },
        animationGenreId,
        imageConfig,
        slots: preferPosters(slots),
      });
      if (!result.ok) {
        if (result.excluded) st.excluded = { ...result.excluded };
        throw new Stop(`build_${result.reason}`);
      }

      st.stage = 'saving';
      try {
        writePrivateAtomic(stateDir, CATALOG_FILE, result.body);
        saveRefillState({ version: result.catalog.version, animationGenreId, cursors: nextCursors });
      } catch {
        throw new Stop('cache_write_failed');
      }
      const b = loadBudget();
      b.lastSuccessJst = toJstDate(startedAt);
      saveBudget(b);
      st.items = result.catalog.items.length;
      st.itemsWithPoster = result.catalog.items.filter((w) => w.posterPath !== null).length;
      st.excluded = { ...result.excluded };
      st.stage = 'done';
    } catch (e) {
      st.stage = 'error';
      st.errorCategory = e instanceof Stop ? e.category : 'internal_error';
    } finally {
      refreshBudgetStatus();
    }
  }

  function sameOrigin(req: IncomingMessage): boolean {
    const origin = req.headers['origin'];
    const fetchSite = req.headers['sec-fetch-site'];
    return origin === `http://${expectedHost}` && (fetchSite === undefined || fetchSite === 'same-origin');
  }

  function startBatch(token: string): string | null {
    const refused = gate();
    if (refused !== null) return refused;
    running = exclusive(() => runBatch(token)).finally(() => {
      running = null;
    });
    return null;
  }

  async function handleSetupPost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const token = await readTokenForm(req, res);
    if (token === null) return;
    const refused = startBatch(token);
    if (refused !== null) {
      send(res, 409, resultPage(`開始しませんでした（${refused}）。`), { 'Content-Type': 'text/html; charset=utf-8' });
      return;
    }
    send(res, 202, resultPage('更新を開始しました。1〜2分ほど待ってから、下の「アプリを開く」を押してください。うまく表示されないときは、少し待ってからページを再読み込みしてください。'), { 'Content-Type': 'text/html; charset=utf-8' });
  }

  /** 追加読込みの明示的な有効化。トークンはメモリだけに12時間（または停止まで）。応答に含めない。 */
  async function handleSessionPost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const token = await readTokenForm(req, res);
    if (token === null) return;
    startSession(token);
    let extra = '';
    if (readCachedCatalog() === null) {
      const refused = startBatch(token);
      extra =
        refused === null
          ? 'カタログが無いか期限切れのため、通常の更新も開始しました。完了まで少し待ってから'
          : `カタログが無いか期限切れですが、通常の更新は開始できませんでした（${refused}）。`;
    }
    const msg =
      '自動補充を有効にしました。トークンはこのPCのメモリだけに最大12時間（PCのシャットダウンやpreview停止まで）保持し、保存・表示・記録はしません。' +
      `${extra}下の「アプリを開く」を押してください。すでに開いている場合は、そのページを再読み込みしてください。`;
    send(res, 200, resultPage(msg), { 'Content-Type': 'text/html; charset=utf-8' });
  }

  /** 同一オリジンのフォームからJWTを1つ読む。不正なら応答済みでnull。 */
  async function readTokenForm(req: IncomingMessage, res: ServerResponse): Promise<string | null> {
    if (!sameOrigin(req)) {
      req.resume();
      send(res, 403, resultPage('拒否: 同一オリジン以外からの送信です。'), { 'Content-Type': 'text/html; charset=utf-8' });
      return null;
    }
    const ctype = (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
    if (ctype !== 'application/x-www-form-urlencoded') {
      req.resume();
      send(res, 415, resultPage('拒否: フォーム形式ではありません。'), { 'Content-Type': 'text/html; charset=utf-8' });
      return null;
    }
    const declared = Number(req.headers['content-length'] ?? '0');
    const body = Number.isFinite(declared) && declared <= MAX_FORM_BYTES ? await readBounded(req, MAX_FORM_BYTES) : null;
    if (body === null) {
      send(res, 413, resultPage('拒否: 送信内容が大きすぎます。'), { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
      res.on('finish', () => req.destroy());
      return null;
    }
    const form = new URLSearchParams(body.toString('utf8'));
    const tokens = form.getAll('token');
    const token = tokens.length === 1 ? (tokens[0] as string).trim() : '';
    if (!isJwt(token)) {
      send(res, 400, resultPage('拒否: JWT形式のトークンだけを受け付けます。'), { 'Content-Type': 'text/html; charset=utf-8' });
      return null;
    }
    return token;
  }

  // ---- POST /api/refill ----

  type RefillReply = { status: number; body?: string; error?: string; retryAfterMs?: number };

  function replyRefill(res: ServerResponse, r: RefillReply): void {
    if (r.status === 204) return send(res, 204, null);
    if (r.body !== undefined) return send(res, r.status, r.body, { 'Content-Type': 'application/json; charset=utf-8' });
    const extra: Record<string, string> =
      r.retryAfterMs !== undefined ? { 'Retry-After': String(Math.max(1, Math.ceil(r.retryAfterMs / 1000))) } : {};
    sendJson(res, r.status, { error: r.error ?? 'internal_error' }, extra);
  }

  async function handleRefill(req: IncomingMessage, res: ServerResponse, rawUrl: string): Promise<void> {
    req.resume();
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });
    if (!sameOrigin(req)) return sendJson(res, 403, { error: 'forbidden_origin' });
    if (rawUrl !== '/api/refill') return sendJson(res, 400, { error: 'invalid_request' });
    const len = req.headers['content-length'];
    if ((len !== undefined && len !== '0') || req.headers['transfer-encoding'] !== undefined) {
      return sendJson(res, 400, { error: 'body_not_allowed' });
    }
    const version = req.headers['x-catalog-version'];
    if (typeof version !== 'string' || version.length > 64 || parseRefillVersion(version) === null) {
      return sendJson(res, 400, { error: 'invalid_version' });
    }
    const filter = req.headers['x-catalog-filter'];
    if (!isRefillFilter(filter)) return sendJson(res, 400, { error: 'invalid_filter' });
    if (session === null) return sendJson(res, 401, { error: 'session_required' });
    if (pendingRefills >= MAX_PENDING_REFILLS) return sendJson(res, 503, { error: 'busy' });
    pendingRefills++;
    let reply: RefillReply;
    try {
      reply = await exclusive(() => doRefill(version, filter));
    } catch {
      reply = { status: 503, error: 'refill_unavailable' };
    } finally {
      pendingRefills--;
    }
    replyRefill(res, reply);
  }

  async function doRefill(version: string, filter: Parameters<typeof refillCatalog>[0]['filter']): Promise<RefillReply> {
    const body = readCachedCatalog();
    if (body === null) return { status: 503, error: 'catalog_unavailable' };
    const parsed = parseCatalogJson(body);
    if (!parsed.ok) return { status: 503, error: 'catalog_unavailable' };
    const base = parsed.catalog;
    const rel = compareRequestedVersion(version, base.version);
    if (rel === 'behind') return { status: 200, body }; // 同系列の新しい版を上流なしで返す
    if (rel === 'mismatch') return { status: 409, error: 'version_mismatch' };
    const state = existsSync(refillPath) ? loadRefillState() : reconstructLegacyRefillState(base);
    if (state === null || state.version !== base.version) return { status: 503, error: 'refill_unavailable' };
    const token = session?.token;
    if (token === undefined) return { status: 401, error: 'session_required' };
    let b: Budget;
    try {
      b = loadBudget();
    } catch {
      return { status: 503, error: 'budget_state_unreadable' };
    }
    if (b.retryAt !== null && b.retryAt > now()) return { status: 429, error: 'rate_limited', retryAfterMs: b.retryAt - now() };
    if (b.used >= DAILY_CALL_LIMIT) return { status: 429, error: 'daily_limit' };

    const adapter = createTmdbAdapter({ fetch: fetchPort, apiToken: token, now });
    let called = false;
    const result = await refillCatalog({
      base,
      filter,
      cursors: state.cursors,
      animationGenreId: state.animationGenreId,
      now: now(),
      discover: async (r): Promise<RefillDiscoverOutcome> => {
        if (called) await sleep(MIN_CALL_INTERVAL_MS);
        try {
          const cur = loadBudget();
          if (cur.retryAt !== null && cur.retryAt > now()) return { ok: false, reason: 'rate_limited', retryAt: cur.retryAt };
          precharge(); // 呼出し前に1回分を永続予約（失敗しても戻さない）
        } catch {
          return { ok: false, reason: 'budget' };
        }
        called = true;
        const out = await adapter.execute({
          kind: 'discover',
          mediaType: r.mediaType,
          providerIds: r.providerIds,
          page: r.page,
          ...(r.japaneseAnime ? { japaneseAnime: r.japaneseAnime } : {}),
        });
        if (out.ok) return { ok: true, page: out.value };
        if (out.error.kind === 'rate_limited') {
          const nb = loadBudget();
          nb.retryAt = out.error.retryAt ?? now() + DEFAULT_RATE_LIMIT_COOLDOWN_MS;
          saveBudget(nb);
          return { ok: false, reason: 'rate_limited', retryAt: nb.retryAt };
        }
        return { ok: false, reason: 'upstream' };
      },
    });
    refreshBudgetStatus();

    if (result.kind === 'catalog') {
      writePrivateAtomic(stateDir, CATALOG_FILE, result.body);
      saveRefillState({ version: result.catalog.version, animationGenreId: state.animationGenreId, cursors: result.cursors });
      return { status: 200, body: result.body };
    }
    saveRefillState({ ...state, cursors: result.cursors });
    if (result.kind === 'exhausted') return { status: 204 };
    switch (result.reason) {
      case 'budget':
        return { status: 429, error: 'daily_limit' };
      case 'rate_limited':
        return { status: 429, error: 'rate_limited', ...(result.retryAt !== undefined ? { retryAfterMs: result.retryAt - now() } : {}) };
      case 'upstream':
        return { status: 503, error: 'upstream_unavailable' };
      case 'expired':
        return { status: 503, error: 'catalog_unavailable' };
      default:
        return { status: 503, error: 'refill_unavailable' };
    }
  }

  function serveStatic(pathname: string, method: string, res: ServerResponse): void {
    const entry = site.get(pathname);
    if (entry === undefined) {
      sendText(res, 404, 'not found');
      return;
    }
    let data: Buffer;
    try {
      data = readFileSync(entry.file);
    } catch {
      sendText(res, 404, 'not found');
      return;
    }
    res.writeHead(200, { ...BASE_HEADERS, 'Content-Security-Policy': APP_CSP, 'Content-Type': entry.type, 'Content-Length': String(data.length) });
    res.end(method === 'HEAD' ? undefined : data);
  }

  function route(req: IncomingMessage, res: ServerResponse): void | Promise<void> {
    const method = req.method ?? '';
    const rawUrl = req.url ?? '';
    if (req.headers.host !== expectedHost || !rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
      req.resume();
      sendText(res, 421, 'misdirected request');
      return;
    }
    let pathname: string;
    try {
      pathname = new URL(rawUrl, `http://${expectedHost}`).pathname;
    } catch {
      sendText(res, 400, 'bad request');
      return;
    }
    if (pathname === '/setup') {
      if (method === 'GET') return send(res, 200, SETUP_PAGE, { 'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': SETUP_REFERRER_POLICY });
      if (method === 'POST') return handleSetupPost(req, res);
      req.resume();
      return sendText(res, 405, 'method not allowed', { Allow: 'GET, POST' });
    }
    if (pathname === '/session') {
      if (method === 'POST') return handleSessionPost(req, res);
      req.resume();
      return sendText(res, 405, 'method not allowed', { Allow: 'POST' });
    }
    if (pathname === '/api/refill') return handleRefill(req, res, rawUrl);
    req.resume();
    if (pathname === '/status') {
      if (method !== 'GET') return sendText(res, 405, 'method not allowed', { Allow: 'GET' });
      if (running === null) refreshBudgetStatus();
      return sendJson(res, 200, st);
    }
    if (pathname === '/api/catalog') {
      if (method !== 'GET') return sendText(res, 405, 'method not allowed', { Allow: 'GET' });
      const body = readCachedCatalog();
      if (body === null) return sendJson(res, 503, { error: 'catalog_unavailable' });
      return send(res, 200, body, { 'Content-Type': 'application/json; charset=utf-8' });
    }
    if (pathname === '/api' || pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'not_found' });
    if (method !== 'GET' && method !== 'HEAD') return sendText(res, 405, 'method not allowed', { Allow: 'GET, HEAD' });
    return serveStatic(pathname, method, res);
  }

  function handle(req: IncomingMessage, res: ServerResponse): void {
    Promise.resolve()
      .then(() => route(req, res))
      .catch(() => {
        if (!res.headersSent) sendText(res, 500, 'internal error');
        else res.destroy();
      });
  }

  ensurePrivateDir(stateDir);
  sweep();
  refreshBudgetStatus();

  return {
    handle,
    status: () => ({ ...st }),
    idle: async () => {
      if (running !== null) await running;
    },
    sweep,
    setExpectedHost(host: string) {
      expectedHost = host;
    },
    stop: endSession,
  };
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

export function startServer(preview: Preview, port = PREVIEW_PORT): Promise<Server> {
  const server = createServer(preview.handle);
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.maxHeadersCount = 50;
  return new Promise((resolveServer, reject) => {
    server.once('error', reject);
    server.listen(port, PREVIEW_HOSTNAME, () => resolveServer(server));
  });
}

export const PREVIEW_URL = `http://${PREVIEW_HOSTNAME}:${PREVIEW_PORT}/`;

export type Spawner = (
  cmd: string,
  args: readonly string[],
  opts: { windowsHide: true; shell: false; stdio: 'ignore'; detached: true },
) => { unref(): void; on(ev: 'error', cb: (e: unknown) => void): unknown };

/** Windows の既定ブラウザで固定URLを開く。shell は使わず、引数は固定値のみ。 */
export function openBrowser(spawner: Spawner = spawn as unknown as Spawner): void {
  const fail = () => console.error(`could not open browser; open ${PREVIEW_URL} manually`);
  try {
    const child = spawner('explorer.exe', [PREVIEW_URL], { windowsHide: true, shell: false, stdio: 'ignore', detached: true });
    child.on('error', fail);
    child.unref();
  } catch {
    fail();
  }
}

export function isPreviewStatusShape(v: unknown): boolean {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.stage === 'string' &&
    typeof o.callsMade === 'number' &&
    o.plannedCalls === PLANNED_CALLS &&
    typeof o.dailyUsed === 'number' &&
    o.dailyLimit === DAILY_CALL_LIMIT &&
    typeof o.sessionActive === 'boolean'
  );
}

/** 既に待受け中のサーバーが本アプリの preview か /status の形で確認する。リダイレクトは追わず、認証情報は送らない。 */
export function probeExistingPreview(port = PREVIEW_PORT, timeoutMs = 2_000): Promise<boolean> {
  return new Promise((done) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.destroy();
      done(ok);
    };
    const req = httpRequest(
      { host: PREVIEW_HOSTNAME, port, path: '/status', method: 'GET', headers: { Host: `${PREVIEW_HOSTNAME}:${PREVIEW_PORT}`, Accept: 'application/json' } },
      (res) => {
        const ctype = String(res.headers['content-type'] ?? '');
        if (res.statusCode !== 200 || !ctype.startsWith('application/json')) return finish(false);
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > 16_384) return finish(false);
          chunks.push(c);
        });
        res.on('end', () => {
          try {
            finish(isPreviewStatusShape(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
          } catch {
            finish(false);
          }
        });
        res.on('error', () => finish(false));
      },
    );
    const timer = setTimeout(() => finish(false), timeoutMs);
    req.on('error', () => finish(false));
    req.end();
  });
}

export interface MainDeps {
  start?: () => Promise<unknown>;
  probe?: () => Promise<boolean>;
  open?: () => void;
}

/** --open のときだけブラウザを開く。既存 preview が待受け中なら2台目は起動せずそれを開く。 */
export async function runMain(argv: readonly string[], deps: MainDeps = {}): Promise<void> {
  const wantOpen = argv.includes('--open');
  const start = deps.start ?? (() => startServer(createPreview()));
  const probe = deps.probe ?? (() => probeExistingPreview());
  const open = deps.open ?? (() => openBrowser());
  try {
    await start();
  } catch (e) {
    if ((e as { code?: unknown }).code === 'EADDRINUSE' && wantOpen && (await probe())) {
      console.log(`miru-swipe preview is already running: ${PREVIEW_URL}`);
      open();
      return;
    }
    throw e;
  }
  // 入力値・トークン・上流応答は記録しない。
  console.log(`miru-swipe preview: ${PREVIEW_URL}  (setup: /setup, status: /status)`);
  if (wantOpen) open();
}

async function main(): Promise<void> {
  await runMain(process.argv.slice(2));
}

function isMain(): boolean {
  const arg = process.argv[1];
  if (arg === undefined) return false;
  try {
    return realpathSync(resolve(arg)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  main().catch((e: unknown) => {
    const code = (e as { code?: unknown }).code;
    console.error(`preview failed to start${typeof code === 'string' ? ` (${code})` : ''}`);
    process.exitCode = 1;
  });
}
