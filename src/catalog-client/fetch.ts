// 同一オリジン/api/catalogを1回だけ読む。URL固定・redirect禁止・本文込みtimeout・展開後サイズ上限。
// 応答のExpires/Age/Cache-Control等は読まない（内部の絶対期限はカタログ本文の値だけ）。
import { MAX_CATALOG_BYTES, parseCatalogJson, type Catalog } from '../domain/index';

/** 固定URL（同一オリジンの相対パス）。queryは付けない。 */
export const SHARED_CATALOG_URL = '/api/catalog';
export const FETCH_TIMEOUT_MS = 10_000;
export const MAX_BODY_BYTES = MAX_CATALOG_BYTES;

export type FetchPort = (input: string, init: RequestInit) => Promise<Response>;

export type FetchFailure =
  | 'network'
  | 'timeout'
  | 'http-status'
  | 'redirect'
  | 'too-large'
  | 'encoding'
  | 'invalid-json'
  | 'invalid-catalog';

export type FetchCatalogResult =
  | { readonly kind: 'ok'; readonly catalog: Catalog }
  | { readonly kind: 'not-modified' }
  | { readonly kind: 'error'; readonly reason: FetchFailure; readonly status?: number };

export interface FetchCatalogOptions {
  readonly fetch: FetchPort;
  /** 既存の有効カタログのETagだけ。無ければ条件付き要求にしない。 */
  readonly etag: string | null;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

export class Failure extends Error {
  constructor(
    readonly reason: FetchFailure,
    readonly status?: number,
  ) {
    super(reason);
  }
}

export async function readLimited(res: Response, maxBytes: number): Promise<Uint8Array> {
  const body = res.body;
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      void reader.cancel().catch(() => {});
      throw new Failure('too-large');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

async function run(opts: FetchCatalogOptions, signal: AbortSignal, maxBytes: number): Promise<FetchCatalogResult> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (opts.etag !== null) headers['If-None-Match'] = opts.etag;
  let res: Response;
  try {
    res = await opts.fetch(SHARED_CATALOG_URL, {
      method: 'GET',
      headers,
      redirect: 'error',
      credentials: 'same-origin',
      cache: 'no-cache',
      signal,
    });
  } catch {
    if (signal.aborted) throw new Failure('timeout');
    throw new Failure('network');
  }
  if (res.redirected || res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400 && res.status !== 304)) {
    void res.body?.cancel().catch(() => {});
    throw new Failure('redirect', res.status);
  }
  if (res.status === 304) {
    void res.body?.cancel().catch(() => {});
    return { kind: 'not-modified' };
  }
  if (res.status !== 200) {
    void res.body?.cancel().catch(() => {});
    throw new Failure('http-status', res.status);
  }
  const bytes = await readLimited(res, maxBytes);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new Failure('encoding');
  }
  const v = parseCatalogJson(text);
  if (!v.ok) {
    let isJson = true;
    try {
      JSON.parse(text);
    } catch {
      isJson = false;
    }
    throw new Failure(isJson ? 'invalid-catalog' : 'invalid-json');
  }
  return { kind: 'ok', catalog: v.catalog };
}

/** 共通キャッシュを1回読む。失敗は例外にせずerrorで返す。再試行はしない。 */
export async function fetchSharedCatalog(opts: FetchCatalogOptions): Promise<FetchCatalogResult> {
  const timeoutMs = opts.timeoutMs ?? FETCH_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? MAX_BODY_BYTES;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // fetch本体だけでなく本文の読み終わりまでを1つの期限で区切る。
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Failure('timeout'));
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(opts, controller.signal, maxBytes), timeout]);
  } catch (e) {
    if (e instanceof Failure) {
      return e.status === undefined
        ? { kind: 'error', reason: e.reason }
        : { kind: 'error', reason: e.reason, status: e.status };
    }
    return { kind: 'error', reason: controller.signal.aborted ? 'timeout' : 'network' };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
