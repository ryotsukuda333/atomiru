// GET /api/catalog の読取り経路。KV(read専用)と時刻だけを受け取り、上流fetch・Secret・更新関数は持たない。
// 本文はJSON.parseせず、metadataだけを検査してstreamで返す。
import { FRESH_MS, MAX_CATALOG_AGE_MS, isIsoDate, parseIsoDateTime, toJstDate } from '../src/domain/time';
import { SCHEMA_VERSION } from '../src/domain/types';
import { MAX_CATALOG_BYTES, MAX_VERSION_CHARS, utf8ByteLength } from '../src/domain/validate';
import {
  CATALOG_KV_METADATA_FIELDS,
  MAX_KV_METADATA_BYTES,
  NOOP_METER,
  catalogKvKey,
  type CatalogKvMetadata,
  type KvReadPort,
  type MeterPort,
} from './types';

/** 今日(JST)から3日前までの4キー。 */
export const READ_LOOKBACK_DAYS = 4;
const DAY_MS = 24 * 60 * 60 * 1000;
const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

export interface ReadCatalogDeps {
  readonly kv: KvReadPort;
  readonly now: () => number;
  /** 自サイトHTTP（http）とKV読取り（kvRead）を数える。上流は数える対象が無い。 */
  readonly meter?: MeterPort;
}

/** 新しい順の候補キー（今日JST〜3日前）。 */
export function candidateKeys(nowMs: number): string[] {
  const keys: string[] = [];
  for (let i = 0; i < READ_LOOKBACK_DAYS; i++) keys.push(catalogKvKey(toJstDate(nowMs - i * DAY_MS)));
  return keys;
}

/** metadataの型・JP・日付・サイズ・期限を検査する。不正/期限切れはnull。 */
export function checkKvMetadata(raw: unknown, expectedJobDate: string, nowMs: number): CatalogKvMetadata | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  let size: number;
  try {
    size = utf8ByteLength(JSON.stringify(raw));
  } catch {
    return null;
  }
  if (size > MAX_KV_METADATA_BYTES) return null;
  const m = raw as Record<string, unknown>;
  const keys = Object.keys(m);
  if (keys.length !== CATALOG_KV_METADATA_FIELDS.length) return null;
  if (!CATALOG_KV_METADATA_FIELDS.every((f) => Object.prototype.hasOwnProperty.call(m, f))) return null;
  const { schemaVersion, version, jobDateJst, region, sourceFetchedAt, freshUntil, expiresAt, byteLength } = m;
  if (schemaVersion !== SCHEMA_VERSION || region !== 'JP') return null;
  if (typeof version !== 'string' || version.length > MAX_VERSION_CHARS || !VERSION_PATTERN.test(version)) return null;
  if (!isIsoDate(jobDateJst) || jobDateJst !== expectedJobDate) return null;
  if (typeof byteLength !== 'number' || !Number.isSafeInteger(byteLength) || byteLength < 2 || byteLength > MAX_CATALOG_BYTES) {
    return null;
  }
  const src = parseIsoDateTime(sourceFetchedAt);
  const fresh = parseIsoDateTime(freshUntil);
  const exp = parseIsoDateTime(expiresAt);
  if (src === null || fresh === null || exp === null) return null;
  if (toJstDate(src) !== jobDateJst) return null;
  if (!(src <= fresh && fresh <= exp) || fresh - src > FRESH_MS || exp - src > MAX_CATALOG_AGE_MS) return null;
  if (nowMs >= exp || nowMs - src >= MAX_CATALOG_AGE_MS) return null; // 期限切れ（304判定より先）
  return {
    schemaVersion: SCHEMA_VERSION,
    version,
    jobDateJst,
    region: 'JP',
    sourceFetchedAt: sourceFetchedAt as string,
    freshUntil: freshUntil as string,
    expiresAt: expiresAt as string,
    byteLength,
  };
}

function etagOf(version: string): string {
  return `"${version}"`;
}

function ifNoneMatchHits(header: string | null, etag: string): boolean {
  if (header === null) return false;
  return header
    .split(',')
    .map((s) => s.trim().replace(/^W\//, ''))
    .some((t) => t === etag);
}

/** metadataのbyteLengthを越える本文を途中で失敗させる（JSON.parseはしない）。 */
function limitStream(stream: ReadableStream<Uint8Array>, limit: number): ReadableStream<Uint8Array> {
  let total = 0;
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > limit) {
          controller.error(new Error('catalog body exceeds metadata byteLength'));
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );
}

const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
} as const;

function unavailable(): Response {
  return new Response(JSON.stringify({ error: 'catalog_unavailable' }), {
    status: 503,
    headers: {
      ...BASE_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

/**
 * GET /api/catalog。queryは一切読まない（上流条件・キー選択に使わない）。
 * GET以外は405。有効版がなければ上流を呼ばず503。
 */
export async function readCatalog(request: Request, deps: ReadCatalogDeps): Promise<Response> {
  const meter = deps.meter ?? NOOP_METER;
  meter.count('http');
  if (request.method !== 'GET') {
    return new Response(null, { status: 405, headers: { ...BASE_HEADERS, Allow: 'GET', 'Cache-Control': 'no-store' } });
  }
  const startMs = deps.now();
  if (!Number.isFinite(startMs)) return unavailable();

  // 候補キーは開始時刻で一度だけ決める（取得中にJST日付を跨いでも最大4reads）。
  for (const key of candidateKeys(startMs)) {
    const jobDate = key.slice('catalog:jp:'.length);
    let entry: { readonly value: ReadableStream<Uint8Array> | null; readonly metadata: unknown };
    meter.count('kvRead');
    try {
      entry = await deps.kv.getWithMetadata(key, 'stream');
    } catch {
      continue;
    }
    if (entry.value === null) continue;
    // KV待ちの間に期限を越え得るので、応答を決める直前の時刻で検査し直す。
    const nowMs = deps.now();
    if (!Number.isFinite(nowMs)) {
      void entry.value.cancel().catch(() => {});
      return unavailable();
    }
    const meta = checkKvMetadata(entry.metadata, jobDate, nowMs);
    if (meta === null) {
      void entry.value.cancel().catch(() => {});
      continue;
    }
    const etag = etagOf(meta.version);
    const headers = {
      ...BASE_HEADERS,
      ETag: etag,
      'Cache-Control': 'no-cache',
    };
    if (ifNoneMatchHits(request.headers.get('If-None-Match'), etag)) {
      void entry.value.cancel().catch(() => {});
      return new Response(null, { status: 304, headers });
    }
    return new Response(limitStream(entry.value, meta.byteLength), {
      status: 200,
      headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
    });
  }
  return unavailable();
}
