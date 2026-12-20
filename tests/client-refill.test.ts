// ブラウザー側の自動追加取得（POST /api/refill）・追加版の比較と保存。fake fetch・fake IDBだけで試験し、実通信はしない。
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { makeDemoCatalog } from '../src/demo/catalog';
import {
  compareCatalogVersion,
  HOUR_MS,
  isCatalogRevisionOf,
  makeWorkKey,
  parseCatalogRevision,
  type Catalog,
} from '../src/domain/index';
import { isStorageError, openMiruStorage, type MiruStorage } from '../src/storage/index';
import { isRevisionCompatible } from '../src/storage/store';
import {
  BusyGate,
  CatalogRefill,
  CatalogSync,
  MAX_BODY_BYTES,
  REFILL_BUSY_RETRY_MS,
  REFILL_URL,
  isValidRefillGenreId,
  postRefill,
  type FetchPort,
} from '../src/catalog-client/index';

const T0 = Date.parse('2026-12-09T03:00:00+09:00');
const HEX = '0123456789abcdef0123456789abcdef';
const BASE = `jp-2026-12-09-${HEX}`;

/** 架空デモを元にした試験用カタログ（IDはデモ範囲外）。countで件数、versionで版。 */
function cat(version: string, count: number, sourceMs = T0): Catalog {
  const base = makeDemoCatalog(sourceMs);
  const src = base.items;
  const items = Array.from({ length: count }, (_, i) => {
    const w = src[i % src.length]!;
    return { ...w, id: i + 1, key: makeWorkKey(w.mediaType, i + 1), title: `作品${i + 1}` };
  });
  return { ...base, version, providerIds: { movie: [8], tv: [8] }, items };
}

function fakeFetch(handler: (n: number) => Promise<Response> | Response) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn: FetchPort = async (url, init) => {
    calls.push({ url, init });
    return handler(calls.length);
  };
  return { fn, calls };
}

const jsonRes = (c: unknown): Response =>
  new Response(JSON.stringify(c), { status: 200, headers: { 'Content-Type': 'application/json' } });

let dbSeq = 0;
async function open(now = T0 + HOUR_MS): Promise<MiruStorage> {
  return openMiruStorage({ indexedDB: new IDBFactory(), dbName: `r${dbSeq++}`, now: () => now });
}

describe('版の比較: 追加版 .rN', () => {
  const a = (v: string) => ({ version: v, jobDateJst: '2026-12-09' });
  it('同じ基底版の.rNは番号で新旧を決め、古い基底版応答はolder', () => {
    expect(compareCatalogVersion(a(BASE), a(`${BASE}.r1`))).toBe('newer');
    expect(compareCatalogVersion(a(`${BASE}.r1`), a(`${BASE}.r2`))).toBe('newer');
    expect(compareCatalogVersion(a(`${BASE}.r2`), a(BASE))).toBe('older');
    expect(compareCatalogVersion(a(`${BASE}.r2`), a(`${BASE}.r1`))).toBe('older');
    expect(compareCatalogVersion(a(`${BASE}.r2`), a(`${BASE}.r2`))).toBe('same');
  });
  it('無関係な同日別版・不正な版は従来どおりconflict', () => {
    const other = `jp-2026-12-09-${'f'.repeat(32)}`;
    expect(compareCatalogVersion(a(BASE), a(other))).toBe('conflict');
    expect(compareCatalogVersion(a(BASE), a(`${other}.r1`))).toBe('conflict');
    expect(compareCatalogVersion(a('test-x'), a('test-y'))).toBe('conflict');
    for (const bad of [`${BASE}.r0`, `${BASE}.r01`, `${BASE}.r`, `${BASE}.r10000`, `${BASE}.R1`, `jp-2026-13-09-${HEX}`, `jp-2026-12-09-${HEX.toUpperCase()}`, `${BASE}x`, `jp-2026-12-09-${HEX}.r1.r2`]) {
      expect(parseCatalogRevision(bad), bad).toBeNull();
      expect(compareCatalogVersion(a(BASE), a(bad)), bad).toBe('conflict');
    }
    // 版名の日付とjobDateJstが食い違うものは追加版扱いしない。
    expect(isCatalogRevisionOf(a(BASE), { version: `${BASE}.r1`, jobDateJst: '2026-12-09' })).toBe(true);
    expect(compareCatalogVersion({ version: BASE.replace('12-09', '12-08'), jobDateJst: '2026-12-09' }, a(`${BASE.replace('12-09', '12-08')}.r1`))).toBe('conflict');
  });
});

describe('storage: 追加版の採用', () => {
  it('旧itemsが先頭一致・メタデータ同一なら末尾追加し、token・順列先頭・metadataを保つ', async () => {
    const s = await open();
    const c0 = cat(BASE, 30);
    await s.adoptCatalog(c0);
    const before = await s.readSnapshot();
    const k = c0.items[0]!.key;
    const d = await s.decide(k, 'saved', before.mutationToken);
    const mid = await s.readSnapshot();
    const r = await s.adoptCatalog(cat(`${BASE}.r1`, 45));
    expect(r.outcome).toBe('revised');
    expect(r.mutationToken).toBe(d.mutationToken);
    const after = await s.readSnapshot();
    expect(after.mutationToken).toBe(mid.mutationToken);
    expect(after.order!.keys.slice(0, 30)).toEqual(mid.order!.keys);
    expect(new Set(after.order!.keys.slice(30))).toEqual(new Set(cat(`${BASE}.r1`, 45).items.slice(30).map((w) => w.key)));
    expect(after.savedMetadata.get(k)).toEqual(mid.savedMetadata.get(k));
    // Undoはそのまま使える。
    await s.undo(d.undo);
  });

  it('期限・取得日時・既存itemの変更、古い追加版、待機中の版変化は拒否し保存を変えない', async () => {
    const s = await open();
    await s.adoptCatalog(cat(`${BASE}.r1`, 30));
    const snap = await s.readSnapshot();
    const reject = async (c: Catalog, opts?: { expectedCurrentVersion: string }) => {
      await expect(s.adoptCatalog(c, opts)).rejects.toSatisfy((e) => isStorageError(e, 'catalog-rejected'));
    };
    const r2 = cat(`${BASE}.r2`, 40);
    await reject({ ...r2, expiresAt: new Date(Date.parse(r2.expiresAt) - HOUR_MS).toISOString() });
    await reject(cat(`${BASE}.r2`, 40, T0 + 1000));
    await reject({ ...r2, items: r2.items.map((w, i) => (i === 3 ? { ...w, title: '変更' } : w)) });
    await reject({ ...r2, items: r2.items.slice(1) });
    await reject(cat(BASE, 40));
    await reject(cat(`jp-2026-12-09-${'a'.repeat(32)}`, 40));
    await reject(r2, { expectedCurrentVersion: BASE });
    const after = await s.readSnapshot();
    expect(after.catalog!.version).toBe(`${BASE}.r1`);
    expect(after.mutationToken).toBe(snap.mutationToken);
    expect(after.order).toEqual(snap.order);
    expect(isRevisionCompatible(snap.catalog!, r2)).toBe(true);
  });

  it('既存作品の予告編・単独配信先だけの追加/更新/削除は、末尾追加の有無にかかわらず追加版として採用する', async () => {
    const s = await open();
    const c0 = cat(BASE, 30);
    const base = {
      ...c0,
      items: c0.items.map((w, i) =>
        i === 1 ? { ...w, youtubeTrailerId: 'AAAAAAAAAAA', soleJpService: 'netflix' as const } : i === 2 ? { ...w, soleJpService: 'hulu' as const } : w,
      ),
    };
    await s.adoptCatalog(base);
    const tok0 = (await s.readSnapshot()).mutationToken;
    const kSaved = base.items[0]!.key;
    const kSkip = base.items[5]!.key;
    const d1 = await s.decide(kSaved, 'saved', tok0);
    const d2 = await s.decide(kSkip, 'skipped', d1.mutationToken);
    const mid = await s.readSnapshot();
    // 追加作品なし: 0に追加、1を更新+削除、2を削除。
    const edit = (c: Catalog) =>
      c.items.map((w, i) => {
        if (i === 0) return { ...w, youtubeTrailerId: 'BBBBBBBBBBB', soleJpService: 'abema' as const };
        if (i === 1) {
          const { soleJpService: _s, ...rest } = base.items[1]!;
          return { ...rest, youtubeTrailerId: 'CCCCCCCCCCC' };
        }
        if (i === 2) {
          const { soleJpService: _s, ...rest } = base.items[2]!;
          return rest;
        }
        return i < 30 ? base.items[i]! : w;
      });
    const r1 = { ...cat(`${BASE}.r1`, 30), items: edit(cat(`${BASE}.r1`, 30)) };
    expect(isRevisionCompatible(mid.catalog!, r1)).toBe(true);
    const o1 = await s.adoptCatalog(r1);
    expect(o1.outcome).toBe('revised');
    const s1 = await s.readSnapshot();
    expect(s1.catalog!.items[0]).toMatchObject({ youtubeTrailerId: 'BBBBBBBBBBB', soleJpService: 'abema' });
    expect(s1.catalog!.items[1]).not.toHaveProperty('soleJpService');
    expect(s1.catalog!.items[1]!.youtubeTrailerId).toBe('CCCCCCCCCCC');
    expect(s1.catalog!.items[2]).not.toHaveProperty('soleJpService');
    expect(s1.order!.keys).toEqual(mid.order!.keys);
    expect(s1.mutationToken).toBe(mid.mutationToken);
    expect(s1.decisions.find((d) => d.key === kSaved)?.status).toBe('saved');
    expect(s1.decisions.find((d) => d.key === kSkip)?.status).toBe('skipped');
    // 同時の末尾追加も受け入れ、順列は末尾にだけ足す。
    const r2src = cat(`${BASE}.r2`, 36);
    const r2 = { ...r2src, items: [...s1.catalog!.items.map((w, i) => (i === 3 ? { ...w, youtubeTrailerId: 'DDDDDDDDDDD' } : w)), ...r2src.items.slice(30)] };
    expect((await s.adoptCatalog(r2)).outcome).toBe('revised');
    const s2 = await s.readSnapshot();
    expect(s2.catalog!.items[3]!.youtubeTrailerId).toBe('DDDDDDDDDDD');
    expect(s2.order!.keys.slice(0, 30)).toEqual(mid.order!.keys);
    expect(s2.order!.keys).toHaveLength(36);
    expect(s2.decisions.find((d) => d.key === kSaved)?.status).toBe('saved');
    expect(s2.decisions.find((d) => d.key === kSkip)?.status).toBe('skipped');
    await s.undo(d2.undo);
  });

  it('予告編・配信先以外の変更、順序変化、ID差し替えは2フィールド変更と同時でも拒否する', async () => {
    const s = await open();
    await s.adoptCatalog(cat(`${BASE}.r1`, 30));
    const snap = await s.readSnapshot();
    const r2 = cat(`${BASE}.r2`, 32);
    const t = (w: Catalog['items'][number]) => ({ ...w, youtubeTrailerId: 'EEEEEEEEEEE' });
    const bad: Catalog[] = [
      { ...r2, items: r2.items.map((w, i) => (i === 0 ? { ...t(w), title: '変更' } : w)) },
      { ...r2, items: [t(r2.items[1]!), r2.items[0]!, ...r2.items.slice(2)] },
      { ...r2, items: r2.items.map((w, i) => (i === 0 ? { ...t(w), id: 999, key: makeWorkKey(w.mediaType, 999) } : w)) },
    ];
    for (const c of bad) {
      expect(isRevisionCompatible(snap.catalog!, c)).toBe(false);
      await expect(s.adoptCatalog(c)).rejects.toSatisfy((e) => isStorageError(e, 'catalog-rejected'));
    }
    const after = await s.readSnapshot();
    expect(after.catalog).toEqual(snap.catalog);
    expect(after.order).toEqual(snap.order);
  });

  it('GETの初回同期で上位revisionを受けたときも追加版として保存する', async () => {
    const s = await open();
    await s.adoptCatalog(cat(BASE, 20));
    const tok = (await s.readSnapshot()).mutationToken;
    const f = fakeFetch(() => jsonRes(cat(`${BASE}.r1`, 25)));
    const sync = new CatalogSync({ storage: s, fetch: f.fn, now: () => T0 + HOUR_MS, exclusive: new BusyGate() });
    const o = await sync.check();
    expect(o.kind).toBe('revised');
    const snap = await s.readSnapshot();
    expect(snap.catalog!.version).toBe(`${BASE}.r1`);
    expect(snap.mutationToken).toBe(tok);
  });
});

describe('postRefill', () => {
  it('同一オリジン固定URLへ本文なしPOST、版・種類ヘッダーとredirect禁止', async () => {
    const f = fakeFetch(() => new Response(null, { status: 204 }));
    expect(await postRefill({ fetch: f.fn, version: BASE, filter: 'anime' })).toEqual({ kind: 'end' });
    const { url, init } = f.calls[0]!;
    expect(url).toBe(REFILL_URL);
    expect(init.method).toBe('POST');
    expect(init.body).toBeUndefined();
    expect(init.redirect).toBe('error');
    expect(init.credentials).toBe('same-origin');
    expect(init.headers).toMatchObject({ 'X-Catalog-Version': BASE, 'X-Catalog-Filter': 'anime' });
  });
  it('401/429/503/その他・巨大本文・不正JSON・timeoutを区別し、不正な版は送らない', async () => {
    const st = async (status: number) => postRefill({ fetch: fakeFetch(() => new Response('x', { status })).fn, version: BASE, filter: 'all' });
    expect(await st(401)).toEqual({ kind: 'unauthorized' });
    expect(await st(429)).toEqual({ kind: 'limit' });
    expect(await st(503)).toEqual({ kind: 'unavailable' });
    expect(await st(500)).toMatchObject({ kind: 'error', reason: 'http-status', status: 500 });
    const big = fakeFetch(() => new Response(new Uint8Array(MAX_BODY_BYTES + 1), { status: 200 }));
    expect(await postRefill({ fetch: big.fn, version: BASE, filter: 'all' })).toMatchObject({ reason: 'too-large' });
    const bad = fakeFetch(() => new Response('{', { status: 200 }));
    expect(await postRefill({ fetch: bad.fn, version: BASE, filter: 'all' })).toMatchObject({ reason: 'invalid-json' });
    const slow = fakeFetch(() => new Promise<Response>(() => {}));
    expect(await postRefill({ fetch: slow.fn, version: BASE, filter: 'all', timeoutMs: 10 })).toMatchObject({ reason: 'timeout' });
    const none = fakeFetch(() => new Response(null, { status: 204 }));
    for (const v of ['test-2026-12-09', `${BASE}.r0`, '']) {
      expect(await postRefill({ fetch: none.fn, version: v, filter: 'all' })).toMatchObject({ kind: 'error' });
    }
    expect(none.calls).toHaveLength(0);
  });
});

describe('CatalogRefill: 自動追加の制御', () => {
  async function setup(handler: (n: number) => Promise<Response> | Response, clock = { t: T0 + HOUR_MS }) {
    const s = await open(T0 + HOUR_MS);
    await s.adoptCatalog(cat(BASE, 30));
    const f = fakeFetch(handler);
    const refill = new CatalogRefill({ storage: s, fetch: f.fn, now: () => clock.t, exclusive: new BusyGate(), cooldownMs: 0 });
    return { s, f, refill, clock };
  }

  it('残り21件では送らず、20件・0件で1回だけ送る。同じ版×種類は再送しない', async () => {
    const { f, refill } = await setup(() => new Response(null, { status: 503 }));
    expect(refill.maybeRefill({ version: BASE, filter: 'all', remaining: 21 })).toBeNull();
    const p = refill.maybeRefill({ version: BASE, filter: 'all', remaining: 20 });
    expect(p).not.toBeNull();
    // in-flight中の繰り返し描画でも1件だけ。
    expect(refill.maybeRefill({ version: BASE, filter: 'all', remaining: 20 })).toBeNull();
    expect(await p).toEqual({ kind: 'unavailable' });
    expect(refill.maybeRefill({ version: BASE, filter: 'all', remaining: 0 })).toBeNull();
    expect(f.calls).toHaveLength(1);
    // 別の種類は1回送れる。
    await refill.maybeRefill({ version: BASE, filter: 'movie', remaining: 0 });
    expect(f.calls).toHaveLength(2);
  });

  it('成功で末尾追加・token維持。追加なし/429では止まり、連鎖上限で無限に送らない', async () => {
    let n = 0;
    const { s, f, refill } = await setup(() => jsonRes(cat(`${BASE}.r${++n}`, 30 + n * 5)));
    const tok = (await s.readSnapshot()).mutationToken;
    expect(await refill.maybeRefill({ version: BASE, filter: 'all', remaining: 10 })).toEqual({ kind: 'added', count: 5 });
    expect(await refill.maybeRefill({ version: `${BASE}.r1`, filter: 'all', remaining: 12 })).toEqual({ kind: 'added', count: 5 });
    // 判断を挟まない3回目は連鎖上限で送らない。
    expect(refill.maybeRefill({ version: `${BASE}.r2`, filter: 'all', remaining: 14 })).toBeNull();
    refill.noteUserProgress();
    expect(refill.maybeRefill({ version: `${BASE}.r2`, filter: 'all', remaining: 13 })).not.toBeNull();
    expect((await s.readSnapshot()).mutationToken).toBe(tok);
    expect(f.calls).toHaveLength(3);

    const lim = await setup(() => new Response(null, { status: 429 }));
    expect(await lim.refill.maybeRefill({ version: BASE, filter: 'all', remaining: 5 })).toEqual({ kind: 'limit' });
    expect(lim.refill.maybeRefill({ version: BASE, filter: 'tv', remaining: 5 })).toBeNull();

    const same = await setup(() => jsonRes(cat(BASE, 30)));
    expect(await same.refill.maybeRefill({ version: BASE, filter: 'all', remaining: 5 })).toEqual({ kind: 'none' });
    same.refill.noteUserProgress();
    expect(same.refill.maybeRefill({ version: BASE, filter: 'all', remaining: 4 })).toBeNull();
  });

  it('遅延応答: 待機中に保存版が変わった・古い応答・期限切れ・不正版は採用しない', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { s, refill } = await setup(async () => {
      await gate;
      return jsonRes(cat(`${BASE}.r1`, 40));
    });
    const p = refill.maybeRefill({ version: BASE, filter: 'all', remaining: 3 })!;
    await s.adoptCatalog(cat(`${BASE}.r2`, 35)); // 別タブが先に新しい追加版を採用
    release();
    expect((await p).kind).not.toBe('added');
    expect((await s.readSnapshot()).catalog!.version).toBe(`${BASE}.r2`);

    const old = await setup(() => jsonRes(cat(BASE, 30)));
    await old.s.adoptCatalog(cat(`${BASE}.r1`, 32));
    expect((await old.refill.maybeRefill({ version: `${BASE}.r1`, filter: 'all', remaining: 3 }))!.kind).not.toBe('added');
    expect((await old.s.readSnapshot()).catalog!.version).toBe(`${BASE}.r1`);

    const clock = { t: T0 + HOUR_MS };
    const exp = await setup(() => {
      clock.t = T0 + 80 * HOUR_MS;
      return jsonRes(cat(`${BASE}.r1`, 40));
    }, clock);
    expect(await exp.refill.maybeRefill({ version: BASE, filter: 'all', remaining: 3 })).toEqual({ kind: 'error' });

    const bad = await setup(() => jsonRes(cat(BASE, 30)));
    expect(bad.refill.maybeRefill({ version: 'test-2026-12-09', filter: 'all', remaining: 3 })).toBeNull();
    expect(bad.f.calls).toHaveLength(0);
  });

  it('ジャンル未指定ではX-Catalog-Genreを付けず、指定時だけ数字IDを1個付ける', async () => {
    const { f, refill } = await setup(() => new Response(null, { status: 503 }));
    await refill.maybeRefill({ version: BASE, filter: 'movie', remaining: 5 });
    expect(f.calls[0]!.init.headers).not.toHaveProperty('X-Catalog-Genre');
    await refill.maybeRefill({ version: BASE, filter: 'movie', remaining: 0, genreId: 27 });
    expect(f.calls[1]!.init.headers).toMatchObject({ 'X-Catalog-Filter': 'movie', 'X-Catalog-Genre': '27' });
  });

  it('16・デモID・不正値のジャンルは送らない（postRefillも送信前にerror）', async () => {
    const { f, refill } = await setup(() => new Response(null, { status: 503 }));
    for (const genreId of [16, 900_000_018, 0, -1, 1.5, Number.NaN]) {
      expect(refill.maybeRefill({ version: BASE, filter: 'all', remaining: 0, genreId })).toBeNull();
      expect(await postRefill({ fetch: f.fn, version: BASE, filter: 'all', genreId })).toMatchObject({ kind: 'error' });
    }
    expect(f.calls).toHaveLength(0);
    expect(isValidRefillGenreId(18)).toBe(true);
  });

  it('同じ版×種類でもジャンルごとに重複抑止・終了を区別する', async () => {
    const { f, refill } = await setup(() => new Response(null, { status: 204 }));
    expect(await refill.maybeRefill({ version: BASE, filter: 'movie', remaining: 3 })).toEqual({ kind: 'end' });
    expect(refill.maybeRefill({ version: BASE, filter: 'movie', remaining: 3 })).toBeNull();
    refill.noteUserProgress();
    expect(await refill.maybeRefill({ version: BASE, filter: 'movie', remaining: 0, genreId: 27 })).toEqual({ kind: 'end' });
    expect(refill.maybeRefill({ version: BASE, filter: 'movie', remaining: 0, genreId: 27 })).toBeNull();
    expect(await refill.maybeRefill({ version: BASE, filter: 'movie', remaining: 0, genreId: 35 })).toEqual({ kind: 'end' });
    expect(f.calls).toHaveLength(3);
  });

  it('通信中・クールダウン中だけ再確認の待ち時間を返し、それ以外はnull（再予約は有限）', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const clock = { t: T0 + HOUR_MS };
    const s = await open(T0 + HOUR_MS);
    await s.adoptCatalog(cat(BASE, 30));
    const f = fakeFetch(async () => {
      await gate;
      return new Response(null, { status: 503 });
    });
    const refill = new CatalogRefill({ storage: s, fetch: f.fn, now: () => clock.t, exclusive: new BusyGate(), cooldownMs: 3_000 });
    const p = refill.maybeRefill({ version: BASE, filter: 'all', remaining: 5 })!;
    const next = { version: BASE, filter: 'all' as const, remaining: 2, genreId: 18 };
    expect(refill.maybeRefill(next)).toBeNull();
    expect(refill.deferMs(next)).toBe(REFILL_BUSY_RETRY_MS);
    // 条件外（残りが多い）は待っても送らないのでnull。
    expect(refill.deferMs({ ...next, remaining: 50 })).toBeNull();
    release();
    await p;
    clock.t += 1_000;
    expect(refill.deferMs(next)).toBe(2_000);
    clock.t += 2_000;
    expect(refill.deferMs(next)).toBeNull();
    expect(refill.maybeRefill(next)).not.toBeNull();
    expect(f.calls).toHaveLength(2);
  });
});
