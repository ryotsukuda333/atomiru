import { afterEach, describe, expect, it, vi } from 'vitest';
import { candidateKeys, readCatalog } from '../worker/read-catalog';
import { createMemoryMeter, type CatalogKvMetadata, type KvReadPort } from '../worker/types';

const NOW = Date.parse('2026-12-09T03:00:00Z'); // JST 2026-12-09 12:00

function meta(jobDateJst: string, srcIso: string, over: Partial<Record<keyof CatalogKvMetadata | 'extra', unknown>> = {}) {
  const src = Date.parse(srcIso);
  return {
    schemaVersion: 1,
    version: `jp-${jobDateJst}-abc`,
    jobDateJst,
    region: 'JP',
    sourceFetchedAt: new Date(src).toISOString(),
    freshUntil: new Date(src + 24 * 3600_000).toISOString(),
    expiresAt: new Date(src + 72 * 3600_000).toISOString(),
    byteLength: 13,
    ...over,
  };
}

const BODY = '{"items":[1]}'; // 13 bytes。本文はparseされない

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new Response(text).body!;
}

type Entry = { body: string; metadata: unknown };
function mockKv(entries: Record<string, Entry>) {
  const getWithMetadata = vi.fn(async (key: string, type: 'stream') => {
    expect(type).toBe('stream');
    const e = entries[key];
    return e ? { value: streamOf(e.body), metadata: e.metadata } : { value: null, metadata: null };
  });
  const kv: KvReadPort = { getWithMetadata };
  return { kv, getWithMetadata };
}

function req(url = 'https://example.test/api/catalog', init: RequestInit = {}) {
  return new Request(url, init);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('readCatalog', () => {
  it('候補は今日JST〜3日前の4キーだけ', () => {
    expect(candidateKeys(NOW)).toEqual([
      'catalog:jp:2026-12-09',
      'catalog:jp:2026-12-08',
      'catalog:jp:2026-12-07',
      'catalog:jp:2026-12-06',
    ]);
    // JST 00:30 は日付が進む
    expect(candidateKeys(Date.parse('2026-12-09T15:30:00Z'))[0]).toBe('catalog:jp:2026-12-10');
  });

  it('cold cache: 4キーのみ読み、上流0で503', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { kv, getWithMetadata } = mockKv({});
    const meter = createMemoryMeter();
    const res = await readCatalog(req(), { kv, now: () => NOW, meter });
    expect(res.status).toBe(503);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(getWithMetadata).toHaveBeenCalledTimes(4);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(meter.snapshot()).toEqual({ upstream: 0, kvRead: 4, http: 1, image: 0 });
  });

  it('最初の有効版をstreamで返す。ETag=version、no-cache、本文はparseしない', async () => {
    const parseSpy = vi.spyOn(JSON, 'parse');
    const { kv, getWithMetadata } = mockKv({
      'catalog:jp:2026-12-08': { body: BODY, metadata: meta('2026-12-08', '2026-12-07T18:00:00Z') },
      'catalog:jp:2026-12-07': { body: BODY, metadata: meta('2026-12-07', '2026-12-06T18:00:00Z') },
    });
    const res = await readCatalog(req(), { kv, now: () => NOW });
    expect(res.status).toBe(200);
    expect(res.headers.get('ETag')).toBe('"jp-2026-12-08-abc"');
    expect(res.headers.get('Cache-Control')).toBe('no-cache');
    expect(res.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
    expect(getWithMetadata).toHaveBeenCalledTimes(2);
    expect(parseSpy).not.toHaveBeenCalled();
    expect(await res.text()).toBe(BODY);
  });

  it('If-None-Match一致で304。ただし期限切れ版には304を返さない', async () => {
    const valid = mockKv({ 'catalog:jp:2026-12-09': { body: BODY, metadata: meta('2026-12-09', '2026-12-08T18:00:00Z') } });
    const r304 = await readCatalog(req(undefined, { headers: { 'If-None-Match': 'W/"jp-2026-12-09-abc"' } }), { kv: valid.kv, now: () => NOW });
    expect(r304.status).toBe(304);
    expect(r304.headers.get('ETag')).toBe('"jp-2026-12-09-abc"');

    // 2026-12-06版: src 12-05T18:00Z → expires 12-08T18:00Z < NOW
    const expired = mockKv({ 'catalog:jp:2026-12-06': { body: BODY, metadata: meta('2026-12-06', '2026-12-05T18:00:00Z') } });
    const res = await readCatalog(req(undefined, { headers: { 'If-None-Match': '"jp-2026-12-06-abc"' } }), { kv: expired.kv, now: () => NOW });
    expect(res.status).toBe(503);
  });

  it('開始直前は有効でもKV応答待ちの間に72hへ到達した版は、If-None-Match一致でも304/200にしない', async () => {
    // 2026-12-06版: src=12-06T03:00:00.001Z → expires = NOW+1ms。開始時点(NOW)では有効。
    const metadata = meta('2026-12-06', '2026-12-06T03:00:00.001Z');
    const inm = { headers: { 'If-None-Match': '"jp-2026-12-06-abc"' } };

    // 対照: 時刻が進まなければ304
    const still = mockKv({ 'catalog:jp:2026-12-06': { body: BODY, metadata } });
    expect((await readCatalog(req(undefined, inm), { kv: still.kv, now: () => NOW })).status).toBe(304);

    // KV await中に時刻が期限(NOW+1ms)へ到達
    let clock = NOW;
    const entries: Record<string, Entry> = { 'catalog:jp:2026-12-06': { body: BODY, metadata } };
    const getWithMetadata = vi.fn(async (key: string) => {
      await Promise.resolve();
      clock = NOW + 1;
      const e = entries[key];
      return e ? { value: streamOf(e.body), metadata: e.metadata } : { value: null, metadata: null };
    });
    const res = await readCatalog(req(undefined, inm), { kv: { getWithMetadata }, now: () => clock });
    expect(res.status).toBe(503);
    expect(res.headers.get('ETag')).toBeNull();
    expect(getWithMetadata).toHaveBeenCalledTimes(4);

    // If-None-Match無しでも200で期限切れ本文を返さない
    clock = NOW;
    const res200 = await readCatalog(req(), { kv: { getWithMetadata }, now: () => clock });
    expect(res200.status).toBe(503);
  });

  it('取得中にJST日付を跨いでも、開始時点の4キーだけ（最大4reads）', async () => {
    const start = Date.parse('2026-12-09T14:59:59.900Z'); // JST 12-09 23:59:59.900
    let clock = start;
    const getWithMetadata = vi.fn(async () => {
      clock += 50; // 2回目の取得後にはJST 12-10へ
      return { value: null, metadata: null };
    });
    const meter = createMemoryMeter();
    const res = await readCatalog(req(), { kv: { getWithMetadata }, now: () => clock, meter });
    expect(res.status).toBe(503);
    expect(getWithMetadata).toHaveBeenCalledTimes(4);
    expect(getWithMetadata.mock.calls.map((c) => (c as unknown[])[0])).toEqual(candidateKeys(start));
    expect(meter.snapshot().kvRead).toBe(4);
  });

  it('取得中に日付を跨いだ後の時刻で、開始日のキーの版を検査する（有効なら返す）', async () => {
    const start = Date.parse('2026-12-09T14:59:59.900Z');
    let clock = start;
    const { kv: inner } = mockKv({ 'catalog:jp:2026-12-09': { body: BODY, metadata: meta('2026-12-09', '2026-12-08T18:00:00Z') } });
    const kv: KvReadPort = {
      async getWithMetadata(key, type) {
        const r = await inner.getWithMetadata(key, type);
        clock = start + 200; // JST 12-10 00:00:00.100
        return r;
      },
    };
    const res = await readCatalog(req(), { kv, now: () => clock });
    expect(res.status).toBe(200);
    expect(res.headers.get('ETag')).toBe('"jp-2026-12-09-abc"');
  });

  it('metadata不正（1024bytes超・型・JP・日付・サイズ・未知フィールド）は次キーへ', async () => {
    const good = meta('2026-12-07', '2026-12-07T03:00:00+09:00', { version: 'good' });
    const bads: unknown[] = [
      meta('2026-12-09', '2026-12-08T18:00:00Z', { version: 'x'.repeat(30), extra: 'y'.repeat(1100) }),
      meta('2026-12-09', '2026-12-08T18:00:00Z', { region: 'US' }),
      meta('2026-12-09', '2026-12-08T18:00:00Z', { jobDateJst: '2026-12-08' }), // キー日付と不一致
      meta('2026-12-09', '2026-12-08T18:00:00Z', { byteLength: 2 * 1024 * 1024 }),
      meta('2026-12-09', '2026-12-08T18:00:00Z', { byteLength: '13' }),
      meta('2026-12-09', '2026-12-08T18:00:00Z', { schemaVersion: 2 }),
      meta('2026-12-09', '2026-12-08T18:00:00Z', { sourceFetchedAt: '2026-12-07T18:00:00Z' }), // JST日付不一致
      meta('2026-12-09', '2026-12-08T18:00:00Z', { expiresAt: '2026-12-20T00:00:00Z' }), // 72h超
      'not-an-object',
      null,
    ];
    for (const bad of bads) {
      const { kv, getWithMetadata } = mockKv({
        'catalog:jp:2026-12-09': { body: BODY, metadata: bad },
        'catalog:jp:2026-12-07': { body: BODY, metadata: good },
      });
      const res = await readCatalog(req(), { kv, now: () => NOW });
      expect(res.status).toBe(200);
      expect(res.headers.get('ETag')).toBe('"good"');
      expect(getWithMetadata).toHaveBeenCalledTimes(3);
    }
  });

  it('metadataのbyteLengthを越える本文はstream途中で失敗', async () => {
    const { kv } = mockKv({
      'catalog:jp:2026-12-09': { body: BODY + 'x'.repeat(100), metadata: meta('2026-12-09', '2026-12-08T18:00:00Z') },
    });
    const res = await readCatalog(req(), { kv, now: () => NOW });
    expect(res.status).toBe(200);
    await expect(res.text()).rejects.toThrow();
  });

  it('GET以外は405、KVを読まない', async () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS']) {
      const { kv, getWithMetadata } = mockKv({});
      const res = await readCatalog(req(undefined, { method }), { kv, now: () => NOW });
      expect(res.status).toBe(405);
      expect(res.headers.get('Allow')).toBe('GET');
      expect(getWithMetadata).not.toHaveBeenCalled();
    }
  });

  it('未知queryはキー選択に影響しない', async () => {
    const { kv, getWithMetadata } = mockKv({});
    await readCatalog(req('https://example.test/api/catalog?date=2020-01-01&region=US&page=9&key=catalog:jp:2020-01-01'), {
      kv,
      now: () => NOW,
    });
    expect(getWithMetadata.mock.calls.map((c) => c[0])).toEqual(candidateKeys(NOW));
  });

  it('KV例外は次キーへ。全滅でも上流を呼ばず503', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const kv: KvReadPort = { getWithMetadata: vi.fn(async () => { throw new Error('kv down'); }) };
    const res = await readCatalog(req(), { kv, now: () => NOW });
    expect(res.status).toBe(503);
    expect(kv.getWithMetadata).toHaveBeenCalledTimes(4);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
