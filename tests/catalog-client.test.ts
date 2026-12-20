// 共通キャッシュ読取りクライアント。fake fetch・実fake IDB（fake-indexeddb）だけで試験し、実通信はしない。
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { makeDemoCatalog } from '../src/demo/catalog';
import { HOUR_MS, makeWorkKey, type Catalog, type WorkKey } from '../src/domain/index';
import { openMiruStorage, type MiruStorage } from '../src/storage/index';
import {
  BusyGate,
  CatalogSync,
  DEMO_DB_NAME,
  FETCH_TIMEOUT_MS,
  MAX_BODY_BYTES,
  SHARED_CATALOG_URL,
  SHARED_DB_NAME,
  dbNameForMode,
  etagForSnapshot,
  fetchSharedCatalog,
  resolveCatalogMode,
  type CatalogStoragePort,
  type FetchPort,
} from '../src/catalog-client/index';

const T0 = Date.parse('2026-12-09T03:00:00+09:00');
const DAY = 24 * HOUR_MS;

/** 架空デモを元に、デモID範囲外の試験用IDへ付け替えた架空カタログ（実データではない）。 */
function testCatalog(sourceMs: number, version?: string): Catalog {
  const base = makeDemoCatalog(sourceMs);
  const items = base.items.map((w, i) => ({ ...w, id: i + 1, key: makeWorkKey(w.mediaType, i + 1) }));
  return { ...base, version: version ?? `test-${base.jobDateJst}`, providerIds: { movie: [8], tv: [8] }, items };
}

interface Call {
  readonly url: string;
  readonly init: RequestInit;
}

function fakeFetch(handler: (call: Call, n: number) => Promise<Response> | Response) {
  const calls: Call[] = [];
  const fn: FetchPort = async (url, init) => {
    const call = { url, init };
    calls.push(call);
    return handler(call, calls.length);
  };
  return { fn, calls };
}

function json(c: unknown, etag?: string): Response {
  return new Response(JSON.stringify(c), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      ...(etag ? { ETag: etag } : {}),
      // 応答の期限ヘッダーは無視される（内部の絶対期限は本文だけ）。
      Expires: 'Wed, 01 Jan 2099 00:00:00 GMT',
      Age: '0',
    },
  });
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

async function setup() {
  const clock = { now: T0 };
  const storage = await openMiruStorage({ indexedDB: new IDBFactory(), dbName: SHARED_DB_NAME, now: () => clock.now });
  return { clock, storage };
}

function makeSync(storage: CatalogStoragePort, fetch: FetchPort, clock: { now: number }, gate = new BusyGate(), extra = {}) {
  let adopted = 0;
  const sync = new CatalogSync({
    storage,
    fetch,
    now: () => clock.now,
    exclusive: gate,
    onAdopted: () => {
      adopted++;
    },
    ...extra,
  });
  return { sync, gate, adopted: () => adopted };
}

describe('mode', () => {
  it('only an exact "shared" selects shared mode; DB names are separated', () => {
    expect(resolveCatalogMode('shared')).toBe('shared');
    for (const v of [undefined, '', 'SHARED', 'us', 'demo', ' shared', true]) expect(resolveCatalogMode(v)).toBe('demo');
    expect(dbNameForMode('demo')).toBe(DEMO_DB_NAME);
    expect(dbNameForMode('shared')).toBe(SHARED_DB_NAME);
    expect(SHARED_DB_NAME).not.toBe(DEMO_DB_NAME);
  });
});

describe('fetchSharedCatalog', () => {
  it('uses a fixed same-origin URL, redirect:error and no ETag when none is given', async () => {
    const f = fakeFetch(() => json(testCatalog(T0)));
    const r = await fetchSharedCatalog({ fetch: f.fn, etag: null });
    expect(r.kind).toBe('ok');
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.url).toBe(SHARED_CATALOG_URL);
    expect(f.calls[0]!.url).toBe('/api/catalog');
    expect(f.calls[0]!.init.redirect).toBe('error');
    expect(f.calls[0]!.init.method).toBe('GET');
    expect((f.calls[0]!.init.headers as Record<string, string>)['If-None-Match']).toBeUndefined();
    expect(FETCH_TIMEOUT_MS).toBe(10_000);
    expect(MAX_BODY_BYTES).toBe(1024 * 1024);
  });

  it('rejects invalid JSON, invalid catalogs, non-200 and redirects', async () => {
    const bad = await fetchSharedCatalog({ fetch: async () => new Response('{not json', { status: 200 }), etag: null });
    expect(bad).toEqual({ kind: 'error', reason: 'invalid-json' });
    const inv = await fetchSharedCatalog({ fetch: async () => json({ schemaVersion: 1 }), etag: null });
    expect(inv).toEqual({ kind: 'error', reason: 'invalid-catalog' });
    const s503 = await fetchSharedCatalog({ fetch: async () => new Response('{}', { status: 503 }), etag: null });
    expect(s503).toMatchObject({ kind: 'error', reason: 'http-status', status: 503 });
    const s302 = await fetchSharedCatalog({
      fetch: async () => new Response(null, { status: 302, headers: { Location: 'https://example.invalid/' } }),
      etag: null,
    });
    expect(s302).toMatchObject({ kind: 'error', reason: 'redirect' });
    const thrown = await fetchSharedCatalog({ fetch: async () => Promise.reject(new TypeError('redirect')), etag: null });
    expect(thrown).toEqual({ kind: 'error', reason: 'network' });
  });

  it('stops reading a body larger than 1 MiB after decoding (streamed, no Content-Length)', async () => {
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        c.enqueue(chunk);
      },
    });
    const r = await fetchSharedCatalog({ fetch: async () => new Response(body, { status: 200 }), etag: null });
    expect(r).toEqual({ kind: 'error', reason: 'too-large' });
    expect(pulled).toBeLessThan(40);
  });

  it('times out including the body read', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"schemaVersion":'));
        // 以降は永久に届かない
      },
    });
    const started = Date.now();
    const r = await fetchSharedCatalog({ fetch: async () => new Response(body, { status: 200 }), etag: null, timeoutMs: 50 });
    expect(r).toEqual({ kind: 'error', reason: 'timeout' });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('times out when headers never arrive, aborting the signal', async () => {
    let signal: AbortSignal | undefined;
    const r = await fetchSharedCatalog({
      fetch: (_u, init) => {
        signal = init.signal ?? undefined;
        return new Promise<Response>(() => {});
      },
      etag: null,
      timeoutMs: 30,
    });
    expect(r).toEqual({ kind: 'error', reason: 'timeout' });
    expect(signal?.aborted).toBe(true);
  });
});

describe('CatalogSync', () => {
  it('merges concurrent checks into one in-flight fetch', async () => {
    const { clock, storage } = await setup();
    const gate = deferred<Response>();
    const f = fakeFetch(() => gate.promise);
    const { sync, adopted } = makeSync(storage, f.fn, clock);
    const ps = [sync.check(), sync.check(), sync.check()];
    await new Promise((r) => setTimeout(r, 5));
    expect(f.calls).toHaveLength(1);
    gate.resolve(json(testCatalog(T0 - HOUR_MS)));
    const rs = await Promise.all(ps);
    expect(rs.every((r) => r.kind === 'adopted')).toBe(true);
    expect(adopted()).toBe(1);
    expect(f.calls).toHaveLength(1);
    // 完了後の明示的な再確認は1回だけ新規fetch。有効版があるのでETagを送る。
    const f2 = fakeFetch(() => new Response(null, { status: 304 }));
    const s2 = makeSync(storage, f2.fn, clock).sync;
    expect(await s2.check()).toEqual({ kind: 'not-modified' });
    expect((f2.calls[0]!.init.headers as Record<string, string>)['If-None-Match']).toBe(`"test-2026-12-09"`);
  });

  it('initial failure keeps the valid old catalog and its original timestamps', async () => {
    const { clock, storage } = await setup();
    const old = testCatalog(T0 - 30 * HOUR_MS);
    await storage.adoptCatalog(old);
    const before = await storage.readSnapshot();
    for (const handler of [
      () => new Response('oops', { status: 503 }),
      () => new Response('{broken', { status: 200 }),
      () => Promise.reject(new TypeError('offline')),
    ]) {
      const f = fakeFetch(handler);
      const r = await makeSync(storage, f.fn, clock).sync.check();
      expect(r.kind).toBe('error');
      expect(f.calls).toHaveLength(1); // 自動再試行なし
    }
    const after = await storage.readSnapshot();
    expect(after.catalog?.version).toBe(old.version);
    expect(after.catalog?.sourceFetchedAt).toBe(old.sourceFetchedAt);
    expect(after.freshness?.status).toBe('stale');
    expect(after.mutationToken).toBe(before.mutationToken);
    expect(after.order?.keys).toEqual(before.order?.keys);
  });

  it('never replaces with an older date or a same-day different version', async () => {
    const { clock, storage } = await setup();
    const cur = testCatalog(T0 - HOUR_MS);
    await storage.adoptCatalog(cur);
    const older = testCatalog(T0 - DAY - HOUR_MS);
    const sameDay = testCatalog(T0 - 2 * HOUR_MS, 'test-other');
    const r1 = await makeSync(storage, fakeFetch(() => json(older)).fn, clock).sync.check();
    expect(r1).toEqual({ kind: 'error', reason: 'older' });
    const r2 = await makeSync(storage, fakeFetch(() => json(sameDay)).fn, clock).sync.check();
    expect(r2).toEqual({ kind: 'error', reason: 'conflict' });
    const r3 = await makeSync(storage, fakeFetch(() => json(cur)).fn, clock).sync.check();
    expect(r3).toEqual({ kind: 'same' });
    expect((await storage.readSnapshot()).catalog?.version).toBe(cur.version);
  });

  it('rejects an expired incoming catalog, clock mismatch and demo IDs', async () => {
    const { clock, storage } = await setup();
    const expired = testCatalog(T0 - 73 * HOUR_MS);
    expect(await makeSync(storage, fakeFetch(() => json(expired)).fn, clock).sync.check()).toEqual({ kind: 'error', reason: 'expired' });
    const future = testCatalog(T0 + HOUR_MS);
    expect(await makeSync(storage, fakeFetch(() => json(future)).fn, clock).sync.check()).toEqual({ kind: 'error', reason: 'clock' });
    const demo = makeDemoCatalog(T0 - HOUR_MS);
    expect(await makeSync(storage, fakeFetch(() => json(demo)).fn, clock).sync.check()).toEqual({ kind: 'error', reason: 'demo-ids' });
    expect((await storage.readSnapshot()).catalog).toBeNull();
  });

  it('expired catalog: no ETag is sent, and a 304 is a failure without re-fetch or extension', async () => {
    const { clock, storage } = await setup();
    const cur = testCatalog(T0 - HOUR_MS);
    await storage.adoptCatalog(cur);
    clock.now = T0 + 72 * HOUR_MS; // 期限切れ
    const snap = await storage.readSnapshot();
    expect(etagForSnapshot(snap)).toBeNull();
    const f = fakeFetch(() => new Response(null, { status: 304, headers: { ETag: `"${cur.version}"`, Expires: 'Wed, 01 Jan 2099 00:00:00 GMT' } }));
    const r = await makeSync(storage, f.fn, clock).sync.check();
    expect(r).toEqual({ kind: 'error', reason: 'unexpected-304' });
    expect(f.calls).toHaveLength(1);
    expect((f.calls[0]!.init.headers as Record<string, string>)['If-None-Match']).toBeUndefined();
    expect((await storage.readSnapshot()).catalog).toBeNull();
  });

  it('304 with no DB catalog is a failure', async () => {
    const { clock, storage } = await setup();
    const f = fakeFetch(() => new Response(null, { status: 304 }));
    expect(await makeSync(storage, f.fn, clock).sync.check()).toEqual({ kind: 'error', reason: 'unexpected-304' });
    expect(f.calls).toHaveLength(1);
  });

  it('304 for a valid catalog does not extend sourceFetchedAt or touch storage', async () => {
    const { clock, storage } = await setup();
    const cur = testCatalog(T0 - 26 * HOUR_MS);
    await storage.adoptCatalog(cur);
    const before = await storage.readSnapshot();
    const f = fakeFetch(() => new Response(null, { status: 304, headers: { Age: '0', Expires: 'Wed, 01 Jan 2099 00:00:00 GMT' } }));
    expect(await makeSync(storage, f.fn, clock).sync.check()).toEqual({ kind: 'not-modified' });
    const after = await storage.readSnapshot();
    expect(after.catalog?.sourceFetchedAt).toBe(cur.sourceFetchedAt);
    expect(after.catalog?.expiresAt).toBe(cur.expiresAt);
    expect(after.mutationToken).toBe(before.mutationToken);
    expect(after.freshness?.status).toBe('stale');
  });

  it('waits for an in-progress decision before adopting; the decided key is unaffected', async () => {
    const { clock, storage } = await setup();
    const old = testCatalog(T0 - DAY - HOUR_MS);
    await storage.adoptCatalog(old);
    const snap0 = await storage.readSnapshot();
    const decidingKey = snap0.order!.keys[0]! as WorkKey;

    const gate = new BusyGate();
    expect(gate.tryEnter()).toBe(true); // UIが判断の保存を開始
    const next = testCatalog(T0 - HOUR_MS);
    const { sync, adopted } = makeSync(storage, fakeFetch(() => json(next)).fn, clock, gate);
    const p = sync.check();
    await new Promise((r) => setTimeout(r, 20));
    expect(adopted()).toBe(0);
    expect((await storage.readSnapshot()).catalog?.version).toBe(old.version);
    // 判断の保存は旧版のtokenのまま成功する（途中で採用されていない）。
    const res = await storage.decide(decidingKey, 'saved', snap0.mutationToken);
    gate.leave();
    expect(await p).toMatchObject({ kind: 'adopted' });
    expect(adopted()).toBe(1);
    const snap1 = await storage.readSnapshot();
    expect(snap1.catalog?.version).toBe(next.version);
    expect(snap1.decisions.find((d) => d.key === decidingKey)?.status).toBe('saved');
    // 採用でtokenが変わり、直前のUndoは使えない。
    expect(snap1.mutationToken).not.toBe(res.mutationToken);
    // 新版の固定順列が保存され、再読込みでも同じ。
    expect(snap1.order?.catalogVersion).toBe(next.version);
    expect((await storage.readSnapshot()).order?.keys).toEqual(snap1.order?.keys);
    expect(gate.isBusy).toBe(false);
  });

  it('100 user operations cause no additional fetch', async () => {
    const { clock, storage } = await setup();
    const f = fakeFetch(() => json(testCatalog(T0 - HOUR_MS)));
    const { sync } = makeSync(storage, f.fn, clock);
    await sync.check();
    expect(f.calls).toHaveLength(1);
    const gate = new BusyGate();
    let snap = await storage.readSnapshot();
    const keys = snap.order!.keys;
    let ops = 0;
    for (let i = 0; ops < 100; i++) {
      expect(gate.tryEnter()).toBe(true);
      const kind = i % 5;
      if (kind === 0 || kind === 1) {
        const r = await storage.decide(keys[i % keys.length]!, kind === 0 ? 'saved' : 'skipped', snap.mutationToken);
        snap = await storage.readSnapshot();
        if (i % 2 === 0) {
          await storage.undo(r.undo);
          snap = await storage.readSnapshot();
          ops++;
        }
      } else if (kind === 2) {
        await storage.setFilter(i % 2 ? 'movie' : 'all');
      } else if (kind === 3) {
        await storage.readSnapshot(); // 棚の表示
      } else {
        await storage.cleanupExpired();
      }
      snap = await storage.readSnapshot();
      gate.leave();
      ops++;
    }
    expect(f.calls).toHaveLength(1);
    expect(sync.fetches).toBe(1);
  });
});

describe('CatalogSync: re-validates the latest saved state after waiting for the response', () => {
  const r304 = () => new Response(null, { status: 304, headers: { Expires: 'Wed, 01 Jan 2099 00:00:00 GMT', Age: '0' } });
  const tick = () => new Promise((r) => setTimeout(r, 5));

  /** 送信時は有効な保存状態。応答を待たせ、その間に状態を変える。 */
  async function pending304(ageHours: number) {
    const { clock, storage } = await setup();
    const cur = testCatalog(T0 - ageHours * HOUR_MS);
    await storage.adoptCatalog(cur);
    const resp = deferred<Response>();
    const f = fakeFetch(() => resp.promise);
    return { clock, storage, cur, resp, f };
  }

  /** 保存catalogが（別タブ等で）消えた状態を再現する読取りポート。 */
  function vanishing(storage: MiruStorage, adopt?: CatalogStoragePort['adoptCatalog']) {
    const state = { gone: false, reads: 0, failAfter: Infinity };
    const port: CatalogStoragePort = {
      readSnapshot: async () => {
        if (++state.reads > state.failAfter) throw new Error('read failed');
        const s = await storage.readSnapshot();
        return state.gone ? { ...s, catalog: null, freshness: null } : s;
      },
      adoptCatalog: adopt ?? ((c) => storage.adoptCatalog(c)),
    };
    return { port, state };
  }

  it('304 after the catalog expired while waiting is not success (no re-fetch, no extension)', async () => {
    const { clock, storage, cur, resp, f } = await pending304(71);
    const p = makeSync(storage, f.fn, clock).sync.check();
    await tick();
    expect((f.calls[0]!.init.headers as Record<string, string>)['If-None-Match']).toBe(`"${cur.version}"`);
    clock.now = T0 + 2 * HOUR_MS; // 待機中に72hを越える
    resp.resolve(r304());
    expect(await p).toEqual({ kind: 'error', reason: 'expired' });
    expect(f.calls).toHaveLength(1);
    expect((await storage.readSnapshot()).catalog).toBeNull();
  });

  it('304 after the clock moved backwards while waiting is not success', async () => {
    const { clock, storage, resp, f } = await pending304(1);
    const before = await storage.readSnapshot();
    const p = makeSync(storage, f.fn, clock).sync.check();
    await tick();
    clock.now = T0 - 2 * HOUR_MS; // 取得時刻より前へ逆行
    resp.resolve(r304());
    expect(await p).toEqual({ kind: 'error', reason: 'clock' });
    expect(f.calls).toHaveLength(1);
    clock.now = T0;
    const after = await storage.readSnapshot();
    expect(after.catalog?.sourceFetchedAt).toBe(before.catalog?.sourceFetchedAt);
    expect(after.mutationToken).toBe(before.mutationToken);
  });

  it('304 after another tab adopted a different catalog while waiting is not success', async () => {
    const { clock, storage, resp, f } = await pending304(26);
    const p = makeSync(storage, f.fn, clock).sync.check();
    await tick();
    const other = testCatalog(T0 - HOUR_MS); // 別タブが新しい版を採用
    await storage.adoptCatalog(other);
    resp.resolve(r304());
    expect(await p).toEqual({ kind: 'error', reason: 'changed' });
    expect((await storage.readSnapshot()).catalog?.version).toBe(other.version);
  });

  it('304 after the saved catalog disappeared while waiting is not success', async () => {
    const { clock, storage, resp, f } = await pending304(26);
    const { port, state } = vanishing(storage);
    const p = makeSync(port, f.fn, clock).sync.check();
    await tick();
    state.gone = true;
    resp.resolve(r304());
    expect(await p).toEqual({ kind: 'error', reason: 'changed' });
    expect(f.calls).toHaveLength(1);
  });

  it('304 when re-reading the saved state fails is not success', async () => {
    const { clock, storage, resp, f } = await pending304(26);
    const { port, state } = vanishing(storage);
    state.failAfter = 1;
    const p = makeSync(port, f.fn, clock).sync.check();
    await tick();
    resp.resolve(r304());
    expect(await p).toEqual({ kind: 'error', reason: 'storage' });
    expect(state.reads).toBe(2);
  });

  it('304 re-validation waits for the exclusive gate and uses the time at that point', async () => {
    const { clock, storage, resp, f } = await pending304(71);
    const gate = new BusyGate();
    const p = makeSync(storage, f.fn, clock, gate).sync.check();
    await tick();
    expect(gate.tryEnter()).toBe(true); // 判断の保存中
    resp.resolve(r304());
    await tick();
    clock.now = T0 + 2 * HOUR_MS; // ゲート待ち中に期限越え
    gate.leave();
    expect(await p).toEqual({ kind: 'error', reason: 'expired' });
  });

  it('200 same version: catalog updated by another tab while waiting is not reported as same', async () => {
    const { clock, storage } = await setup();
    const cur = testCatalog(T0 - DAY - HOUR_MS);
    await storage.adoptCatalog(cur);
    const resp = deferred<Response>();
    const { sync, adopted } = makeSync(storage, fakeFetch(() => resp.promise).fn, clock);
    const p = sync.check();
    await tick();
    const other = testCatalog(T0 - HOUR_MS);
    await storage.adoptCatalog(other);
    resp.resolve(json(cur));
    expect(await p).toEqual({ kind: 'error', reason: 'older' });
    expect(adopted()).toBe(0);
    expect((await storage.readSnapshot()).catalog?.version).toBe(other.version);
  });

  it('200 same version: saved catalog gone while waiting is really adopted, not faked as same', async () => {
    const { clock, storage } = await setup();
    const cur = testCatalog(T0 - HOUR_MS);
    await storage.adoptCatalog(cur);
    let adopts = 0;
    const { port, state } = vanishing(storage, async () => {
      adopts++;
      return { outcome: 'adopted' as const };
    });
    const resp = deferred<Response>();
    const { sync, adopted } = makeSync(port, fakeFetch(() => resp.promise).fn, clock);
    const p = sync.check();
    await tick();
    state.gone = true;
    resp.resolve(json(cur));
    expect(await p).toMatchObject({ kind: 'adopted' });
    expect(adopts).toBe(1);
    expect(adopted()).toBe(1);
  });

  it('200 catalog that expires while waiting for the gate is not adopted', async () => {
    const { clock, storage } = await setup();
    const next = testCatalog(T0 - 71 * HOUR_MS); // 受信時は有効
    const gate = new BusyGate();
    const { sync, adopted } = makeSync(storage, fakeFetch(() => json(next)).fn, clock, gate);
    expect(gate.tryEnter()).toBe(true);
    const p = sync.check();
    await tick();
    clock.now = T0 + 2 * HOUR_MS; // ゲート待ち中に72hを越える
    gate.leave();
    expect(await p).toEqual({ kind: 'error', reason: 'expired' });
    expect(adopted()).toBe(0);
    expect((await storage.readSnapshot()).catalog).toBeNull();
  });
});
