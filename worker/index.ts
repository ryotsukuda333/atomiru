// Workerエントリー。/api/catalog（KV read）と /api/refill（検証後に固定DOの内部ルートへ）、
// /share/{movie|tv}/{id}（KV readだけの作品別共有ページ）を扱い、
// それ以外の非APIはASSETSがあればASSETSへ、無ければ404（Pages構成ではASSETSをバインドしない）。任意proxy・任意URL/page・verify用の公開HTTPルートは持たない。
import { COORDINATOR_NAME } from './coordinator';
import { isValidRefillVersion } from './cloud-refill';
import {
  CRON_REFILL_PATH,
  LAZY_REGISTER_PATH,
  LIBRARY_BEFORE_HEADER,
  LIBRARY_PATH,
  LIBRARY_START_HEADER,
  REFILL_PATH,
  SCHEDULED_TIME_HEADER,
  readGate,
  type Env,
} from './durable-object';
import { parseLibraryRequest } from './library';
import { readCatalog } from './read-catalog';
import { handleSharePage } from './share-page';
import { toJstDate } from '../src/domain/time';
import { isRefillFilter, parseRefillGenre } from './refill';
import {
  TIMELINE_BEFORE_HEADER,
  TIMELINE_KEY_HEADER,
  TIMELINE_PAGE_PATH,
  TIMELINE_POST_MAX_BYTES,
  TIMELINE_POST_PATH,
  parseTimelineBody,
  parseTimelineQuery,
} from './timeline';

export { CatalogCoordinatorObject } from './durable-object';

/** 有効版が無いときに返すRetry-After（秒）。 */
export const PREPARING_RETRY_AFTER_SEC = 60;

type FetchEnv = Pick<Env, 'ASSETS' | 'CATALOG_KV'> &
  Partial<Pick<Env, 'CATALOG_COORDINATOR' | 'ENABLE_UPSTREAM' | 'TMDB_API_TOKEN' | 'VERIFY_DATE'>>;
interface WaitCtx {
  waitUntil(p: Promise<unknown>): void;
}

/**
 * このisolateで遅延registerをJST日付ごとに1回だけ依頼する（DO側の日付台帳が正）。
 * 送信中/成功済みの同日分は抑止し、失敗時は自分の試行のトークンが現役の場合だけ解除する
 * （後続日付の試行を古い失敗が消さないため）。
 */
let lazyKick: { readonly date: string; readonly token: object } | null = null;
/** 試験用。 */
export function resetLazyKickForTest(): void {
  lazyKick = null;
}

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra },
  });
}

function stubOf(ns: DurableObjectNamespace): DurableObjectStub {
  return ns.get(ns.idFromName(COORDINATOR_NAME));
}

async function handleCatalog(request: Request, env: FetchEnv, ctx: WaitCtx | undefined): Promise<Response> {
  // readCatalogがGET以外を405にする。KV読取りのみで上流は呼ばない（新鮮版はKVだけで完結）。
  const res = await readCatalog(request, { kv: env.CATALOG_KV, now: () => Date.now() });
  if (res.status !== 503 || request.method !== 'GET') return res;
  // 有効版が無い（期限切れ/欠落）。上流有効時のみ、既存DOのregister()を1回だけ非同期に依頼する。
  const ns = env.CATALOG_COORDINATOR;
  const nowMs = Date.now();
  const date = Number.isFinite(nowMs) ? toJstDate(nowMs) : null;
  if (readGate(env).enabled && ns !== undefined && date !== null && lazyKick?.date !== date) {
    const token = {};
    lazyKick = { date, token };
    const release = (): void => {
      if (lazyKick?.token === token) lazyKick = null;
    };
    const kick = stubOf(ns)
      .fetch(`https://coordinator.internal${LAZY_REGISTER_PATH}`, { method: 'POST' })
      .then((r) => {
        if (r.status !== 204) release();
      })
      .catch(release);
    if (ctx !== undefined) ctx.waitUntil(kick);
    else await kick;
  }
  return json(503, { error: 'catalog_preparing' }, { 'Retry-After': String(PREPARING_RETRY_AFTER_SEC) });
}

async function handleRefill(request: Request, env: FetchEnv): Promise<Response> {
  if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' }, { Allow: 'POST' });
  const url = new URL(request.url);
  const origin = request.headers.get('Origin');
  if (origin === null || origin !== url.origin) return json(403, { error: 'forbidden_origin' });
  if (url.search !== '') return json(400, { error: 'invalid_request' });
  const len = request.headers.get('Content-Length');
  if ((len !== null && len !== '0') || request.headers.has('Transfer-Encoding') || request.headers.has('Content-Type')) {
    return json(400, { error: 'body_not_allowed' });
  }
  const version = request.headers.get('X-Catalog-Version');
  if (!isValidRefillVersion(version)) return json(400, { error: 'invalid_version' });
  const filter = request.headers.get('X-Catalog-Filter');
  if (!isRefillFilter(filter)) return json(400, { error: 'invalid_filter' });
  // 任意: 種類に合う実TMDBジャンルID 1個（未知・16・架空・映画にTV専用等は400）。
  const rawGenre = request.headers.get('X-Catalog-Genre');
  const genre = rawGenre === null ? null : parseRefillGenre(rawGenre, filter);
  if (rawGenre !== null && genre === null) return json(400, { error: 'invalid_genre' });
  const ns = env.CATALOG_COORDINATOR;
  if (!readGate(env).enabled || ns === undefined) return json(503, { error: 'upstream_disabled' });
  // 検証済みの値だけを転送する（本文・query・元ヘッダーは渡さない）。
  let res: Response;
  try {
    res = await stubOf(ns).fetch(`https://coordinator.internal${REFILL_PATH}`, {
      method: 'POST',
      headers: {
        'X-Catalog-Version': version,
        'X-Catalog-Filter': filter,
        ...(genre !== null ? { 'X-Catalog-Genre': String(genre) } : {}),
      },
    });
  } catch {
    return json(503, { error: 'refill_unavailable' }, { 'Retry-After': '60' });
  }
  const headers = new Headers({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  for (const h of ['Content-Type', 'Retry-After']) {
    const v = res.headers.get(h);
    if (v !== null) headers.set(h, v);
  }
  return new Response(res.status === 204 ? null : res.body, { status: res.status, headers });
}

/**
 * GET /api/library[?start=乱数][&before=数字]。長期作品DBの読取り専用ページ（上流0・APIキー不要）。
 * startありはrkeyでランダム巡回、無しは新しいseqから降順（?before=数字は試験・検証用）。
 * 検証済みのstart/beforeだけを固定DOの内部ルートへヘッダーで渡す（元のquery・ヘッダー・本文は渡さない）。
 * startありの正常200はWorkerのcaches.defaultで最大300秒共有する（キャッシュ不可・失敗時はDO経由。ブラウザーへはno-store）。
 */
/** ランダム巡回ページの共有キャッシュ（Worker側 caches.default）の最大秒数。新作品の反映を妨げない短さ。 */
export const LIBRARY_CACHE_TTL_SEC = 300;
/** キャッシュキーの固定内部パス（応答形式を変えたらFORMATを上げる）。 */
export const LIBRARY_CACHE_PATH = '/__atomiru-internal/library-page';
const LIBRARY_CACHE_FORMAT = 'f1';
const LIBRARY_CACHED_AT_HEADER = 'X-Library-Cached-At';
const LIBRARY_OK_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

interface CachePort {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

function libraryCache(): CachePort | null {
  try {
    return (globalThis as { caches?: { default?: CachePort } }).caches?.default ?? null;
  } catch {
    return null;
  }
}

/** デプロイ版（Version Metadataがあればそのid、無ければ固定値）。 */
function deployVersion(env: FetchEnv): string {
  const id = (env as { CF_VERSION_METADATA?: { id?: unknown } }).CF_VERSION_METADATA?.id;
  return typeof id === 'string' && /^[0-9A-Za-z-]{1,64}$/.test(id) ? id : 'static';
}

/** 検証済みのstart/beforeだけから作るキー（同一オリジン・固定内部パス・GET・利用者のヘッダー/Cookieは含めない）。 */
export function libraryCacheKey(origin: string, version: string, start: number, before: number | null): string {
  return `${origin}${LIBRARY_CACHE_PATH}/${LIBRARY_CACHE_FORMAT}/${version}?start=${start}${before === null ? '' : `&before=${before}`}`;
}

/** 正常200・TTL内のキャッシュ本文だけ返す。例外・不正・期限切れはnull（DO経由へ）。 */
async function readLibraryCache(cache: CachePort, key: Request, now: number, ttlSec: number = LIBRARY_CACHE_TTL_SEC): Promise<string | null> {
  try {
    const hit = await cache.match(key);
    if (hit === undefined) return null;
    const at = Number(hit.headers.get(LIBRARY_CACHED_AT_HEADER));
    const age = now - at;
    if (hit.status !== 200 || !Number.isSafeInteger(at) || !(age >= 0 && age < ttlSec * 1000)) {
      await hit.body?.cancel().catch(() => {});
      return null;
    }
    return await hit.text();
  } catch {
    return null;
  }
}

async function handleLibrary(request: Request, env: FetchEnv, ctx: WaitCtx | undefined): Promise<Response> {
  if (request.method !== 'GET') return json(405, { error: 'method_not_allowed' }, { Allow: 'GET' });
  const url = new URL(request.url);
  const q = parseLibraryRequest(url.search);
  if (q === undefined) return json(400, { error: 'invalid_request' });
  // アプリ向けランダム巡回（32種類の開始点）だけを短時間共有する。KVは使わない。
  const cache = q.start !== null ? libraryCache() : null;
  const key = cache !== null && q.start !== null ? new Request(libraryCacheKey(url.origin, deployVersion(env), q.start, q.before), { method: 'GET' }) : null;
  if (cache !== null && key !== null) {
    const text = await readLibraryCache(cache, key, Date.now());
    if (text !== null) return new Response(text, { status: 200, headers: LIBRARY_OK_HEADERS });
  }
  const headers: Record<string, string> = {};
  if (q.start !== null) headers[LIBRARY_START_HEADER] = String(q.start);
  if (q.before !== null) headers[LIBRARY_BEFORE_HEADER] = String(q.before);
  const ns = env.CATALOG_COORDINATOR;
  if (ns === undefined) return json(503, { error: 'library_unavailable' }, { 'Retry-After': '60' });
  let res: Response;
  try {
    res = await stubOf(ns).fetch(`https://coordinator.internal${LIBRARY_PATH}`, {
      method: 'GET',
      headers,
    });
  } catch {
    return json(503, { error: 'library_unavailable' }, { 'Retry-After': '60' });
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {});
    return json(res.status === 400 ? 400 : 503, { error: res.status === 400 ? 'invalid_request' : 'library_unavailable' }, res.status === 400 ? {} : { 'Retry-After': '60' });
  }
  if (cache === null || key === null) return new Response(res.body, { status: 200, headers: LIBRARY_OK_HEADERS });
  let text: string;
  try {
    text = await res.text();
  } catch {
    return json(503, { error: 'library_unavailable' }, { 'Retry-After': '60' });
  }
  try {
    const put = cache
      .put(
        key,
        new Response(text, {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': `public, max-age=${LIBRARY_CACHE_TTL_SEC}`,
            [LIBRARY_CACHED_AT_HEADER]: String(Date.now()),
          },
        }),
      )
      .catch(() => {});
    if (ctx !== undefined) ctx.waitUntil(put);
    else await put;
  } catch {
    // キャッシュ不可でも応答は返す
  }
  // ブラウザーには従来どおりno-store。
  return new Response(text, { status: 200, headers: LIBRARY_OK_HEADERS });
}

/** タイムライン先頭ページの共有キャッシュ秒数（Worker側 caches.default）。 */
export const TIMELINE_CACHE_TTL_SEC = 60;
export const TIMELINE_CACHE_PATH = '/__atomiru-internal/timeline-page';
const TIMELINE_CACHE_FORMAT = 'f1';

export function timelineCacheKey(origin: string, version: string): string {
  return `${origin}${TIMELINE_CACHE_PATH}/${TIMELINE_CACHE_FORMAT}/${version}`;
}

/** GET /api/timeline[?before=エポックms]。検証済みbeforeだけを固定DOへ渡す。先頭ページは60秒共有キャッシュ。 */
async function handleTimelineGet(request: Request, env: FetchEnv, ctx: WaitCtx | undefined): Promise<Response> {
  const url = new URL(request.url);
  const before = parseTimelineQuery(url.search);
  if (before === undefined) return json(400, { error: 'invalid_request' });
  const cache = before === null ? libraryCache() : null;
  const key = cache !== null ? new Request(timelineCacheKey(url.origin, deployVersion(env)), { method: 'GET' }) : null;
  if (cache !== null && key !== null) {
    const text = await readLibraryCache(cache, key, Date.now(), TIMELINE_CACHE_TTL_SEC);
    if (text !== null) return new Response(text, { status: 200, headers: LIBRARY_OK_HEADERS });
  }
  const ns = env.CATALOG_COORDINATOR;
  if (ns === undefined) return json(503, { error: 'timeline_unavailable' }, { 'Retry-After': '60' });
  let res: Response;
  try {
    res = await stubOf(ns).fetch(`https://coordinator.internal${TIMELINE_PAGE_PATH}`, {
      method: 'GET',
      headers: before === null ? {} : { [TIMELINE_BEFORE_HEADER]: String(before) },
    });
  } catch {
    return json(503, { error: 'timeline_unavailable' }, { 'Retry-After': '60' });
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {});
    return json(503, { error: 'timeline_unavailable' }, { 'Retry-After': '60' });
  }
  let text: string;
  try {
    text = await res.text();
  } catch {
    return json(503, { error: 'timeline_unavailable' }, { 'Retry-After': '60' });
  }
  if (cache !== null && key !== null) {
    try {
      const put = cache
        .put(
          key,
          new Response(text, {
            status: 200,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': `public, max-age=${TIMELINE_CACHE_TTL_SEC}`,
              [LIBRARY_CACHED_AT_HEADER]: String(Date.now()),
            },
          }),
        )
        .catch(() => {});
      if (ctx !== undefined) ctx.waitUntil(put);
      else await put;
    } catch {
      // キャッシュ不可でも応答は返す
    }
  }
  return new Response(text, { status: 200, headers: LIBRARY_OK_HEADERS });
}

/** 本文を最大maxバイトまで読む（超過・読取り失敗はnull）。 */
async function readBounded(request: Request, max: number): Promise<Uint8Array | null> {
  if (request.body === null) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/** POST /api/timeline。同一オリジンのブラウザーから {"key":"movie:1"} だけ（80バイト以下）。 */
async function handleTimelinePost(request: Request, env: FetchEnv): Promise<Response> {
  const url = new URL(request.url);
  const origin = request.headers.get('Origin');
  if (origin === null || origin !== url.origin) return json(403, { error: 'forbidden_origin' });
  if (url.search !== '') return json(400, { error: 'invalid_request' });
  const ct = request.headers.get('Content-Type');
  if (ct === null || !/^application\/json(;\s*charset=utf-8)?$/i.test(ct.trim())) return json(415, { error: 'unsupported_media_type' });
  const len = request.headers.get('Content-Length');
  if (len !== null && (!/^\d{1,3}$/.test(len) || Number(len) > TIMELINE_POST_MAX_BYTES)) return json(413, { error: 'body_too_large' });
  const bytes = await readBounded(request, TIMELINE_POST_MAX_BYTES);
  if (bytes === null) return json(413, { error: 'body_too_large' });
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return json(400, { error: 'invalid_body' });
  }
  const key = parseTimelineBody(text);
  if (key === null) return json(400, { error: 'invalid_body' });
  const ns = env.CATALOG_COORDINATOR;
  if (ns === undefined) return json(503, { error: 'timeline_unavailable' }, { 'Retry-After': '60' });
  // 検証済みのキーだけを転送する（本文・query・利用者のヘッダーは渡さない）。
  let res: Response;
  try {
    res = await stubOf(ns).fetch(`https://coordinator.internal${TIMELINE_POST_PATH}`, {
      method: 'POST',
      headers: { [TIMELINE_KEY_HEADER]: key },
    });
  } catch {
    return json(503, { error: 'timeline_unavailable' }, { 'Retry-After': '60' });
  }
  await res.body?.cancel().catch(() => {});
  if (res.status === 204) return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
  if (res.status === 429) return json(429, { error: 'rate_limited' }, { 'Retry-After': '60' });
  if (res.status === 404) return json(404, { error: 'unknown_work' });
  return json(503, { error: 'timeline_unavailable' }, { 'Retry-After': '60' });
}

function handleTimeline(request: Request, env: FetchEnv, ctx: WaitCtx | undefined): Promise<Response> {
  if (request.method === 'GET') return handleTimelineGet(request, env, ctx);
  if (request.method === 'POST') return handleTimelinePost(request, env);
  return Promise.resolve(json(405, { error: 'method_not_allowed' }, { Allow: 'GET, POST' }));
}

export async function handleFetch(request: Request, env: FetchEnv, ctx?: WaitCtx): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === '/api/timeline') return handleTimeline(request, env, ctx);
  if (pathname === '/api/catalog') return handleCatalog(request, env, ctx);
  if (pathname === '/api/refill') return handleRefill(request, env);
  if (pathname === '/api/library') return handleLibrary(request, env, ctx);
  if (pathname === '/api' || pathname.startsWith('/api/')) return json(404, { error: 'not_found' });
  // 作品別共有ページ。KV読取りのみ（DO・更新・上流なし）。
  if (pathname.startsWith('/share/')) return handleSharePage(request, { kv: env.CATALOG_KV, now: () => Date.now() });
  // Pages構成ではWorkerにASSETSが無い。未定義参照で500にせず404を返す。
  if (env.ASSETS === undefined) {
    return new Response('Not Found', {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
    });
  }
  return env.ASSETS.fetch(request);
}

/**
 * Cron（毎5分）。上流無効なら何もしない（DOにも触れない）。scheduledTimeが不正でも何もしない。
 * 毎回（288回/日）、固定DOの内部専用Cronルートへ scheduledTime を付けて1回だけPOSTし、
 * DO内で新規補充（最大2 Discover）→既存作品の予告付与（最大4）を両方行う。
 * 検証枠を動かすREGISTER_PATHはここから呼ばない。
 */
export async function handleScheduled(
  env: Pick<Env, 'CATALOG_COORDINATOR'> & Partial<Pick<Env, 'ENABLE_UPSTREAM' | 'TMDB_API_TOKEN' | 'VERIFY_DATE'>>,
  scheduledTime?: number,
): Promise<void> {
  if (!readGate(env).enabled || env.CATALOG_COORDINATOR === undefined) return;
  if (typeof scheduledTime !== 'number' || !Number.isSafeInteger(scheduledTime) || scheduledTime < 0) return;
  const stub = stubOf(env.CATALOG_COORDINATOR);
  const res = await stub.fetch(`https://coordinator.internal${CRON_REFILL_PATH}`, {
    method: 'POST',
    headers: { [SCHEDULED_TIME_HEADER]: String(scheduledTime) },
  });
  await res.body?.cancel().catch(() => {});
  if (res.status !== 204) throw new Error(`cron failed: ${res.status}`);
}

export default {
  fetch: (request, env, ctx) => handleFetch(request, env, ctx),
  scheduled: (controller, env, ctx) => {
    ctx.waitUntil(handleScheduled(env, (controller as { scheduledTime?: number } | undefined)?.scheduledTime));
  },
} satisfies ExportedHandler<Env>;
