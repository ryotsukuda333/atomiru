import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { makeDemoCatalog } from '../src/demo/catalog';
import { applyRestore, exportBackup, parseBackupJson, previewRestore } from '../src/backup/index';
import { buildQueue, FILTERS, HOUR_MS, type Catalog, type Decision, type Filter, type WorkKey } from '../src/domain/index';
import {
  MAX_DECISIONS,
  METADATA_TTL_MS,
  openMiruStorage,
  StorageError,
  type Snapshot,
  type StorageOptions,
} from '../src/storage/index';
import { openDatabase } from '../src/storage/idb';

const T0 = Date.parse('2026-12-03T03:00:00+09:00');
const DAY = 24 * HOUR_MS;

function setup(extra: Partial<StorageOptions> = {}) {
  const factory = new IDBFactory();
  const clock = { now: T0 };
  const open = (more: Partial<StorageOptions> = {}) =>
    openMiruStorage({ indexedDB: factory, dbName: 'test', now: () => clock.now, ...extra, ...more });
  return { factory, clock, open };
}

async function expectCode(p: Promise<unknown>, code: StorageError['code']): Promise<void> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(StorageError);
  expect((err as StorageError).code).toBe(code);
}

function firstKey(c: Catalog, mediaType: 'movie' | 'tv'): WorkKey {
  const w = c.items.find((x) => x.mediaType === mediaType);
  if (!w) throw new Error('no item');
  return w.key;
}

function bulk(n: number, status: Decision['status'] = 'skipped'): Decision[] {
  return Array.from({ length: n }, (_, i) => ({
    key: `movie:${900_000_000 + i}` as WorkKey,
    status,
    updatedAt: '2026-12-01T00:00:00.000Z',
  }));
}

describe('storage: 判断と取消', () => {
  it('movie/tvの同数IDを別レコードとして保存する', async () => {
    const { open } = setup();
    const s = await open();
    let tok = (await s.readSnapshot()).mutationToken;
    tok = (await s.decide('movie:900000500', 'saved', tok)).mutationToken;
    await s.decide('tv:900000500', 'skipped', tok);
    const snap = await s.readSnapshot();
    const byKey = new Map(snap.decisions.map((d) => [d.key, d.status]));
    expect(byKey.get('movie:900000500')).toBe('saved');
    expect(byKey.get('tv:900000500')).toBe('skipped');
    expect(snap.counts).toEqual({ saved: 1, skipped: 1, total: 2 });
    s.close();
  });

  it('保存/スキップ/Undoでmetadataとtokenが正しく変わる', async () => {
    const { open } = setup();
    const s = await open();
    const cat = makeDemoCatalog(T0);
    await s.adoptCatalog(cat);
    const key = firstKey(cat, 'movie');
    const t0 = (await s.readSnapshot()).mutationToken;

    const saved = await s.decide(key, 'saved', t0);
    expect(saved.mutationToken).not.toBe(t0);
    let snap = await s.readSnapshot();
    expect(snap.savedMetadata.get(key)?.expiresAt).toBe(new Date(T0 + METADATA_TTL_MS).toISOString());
    expect(snap.savedMetadata.get(key)).not.toHaveProperty('overview');

    // 古いtokenでの操作は拒否
    await expectCode(s.decide(key, 'skipped', t0), 'conflict');

    const skipped = await s.decide(key, 'skipped', saved.mutationToken);
    snap = await s.readSnapshot();
    expect(snap.decisions.find((d) => d.key === key)?.status).toBe('skipped');
    expect(snap.savedMetadata.has(key)).toBe(false);

    // Undo: savedとmetadataに戻る。tokenは新規（過去tokenを再利用しない）
    const u = await s.undo(skipped.undo);
    expect([t0, saved.mutationToken, skipped.mutationToken]).not.toContain(u.mutationToken);
    snap = await s.readSnapshot();
    expect(snap.decisions.find((d) => d.key === key)?.status).toBe('saved');
    expect(snap.savedMetadata.get(key)?.expiresAt).toBe(new Date(T0 + METADATA_TTL_MS).toISOString());

    // 同じUndoは二度使えない
    await expectCode(s.undo(skipped.undo), 'conflict');

    // 未判断からの保存のUndoは未判断へ戻しmetadataも消す
    const other = firstKey(cat, 'tv');
    const r = await s.decide(other, 'saved', u.mutationToken);
    await s.undo(r.undo);
    snap = await s.readSnapshot();
    expect(snap.decisions.some((d) => d.key === other)).toBe(false);
    expect(snap.savedMetadata.has(other)).toBe(false);
    s.close();
  });

  it('A保存→B削除→B再保存→AのUndoは拒否される', async () => {
    const { open } = setup();
    const a = await open();
    const b = await open();
    const key: WorkKey = 'movie:900000777';
    const ra = await a.decide(key, 'saved', (await a.readSnapshot()).mutationToken);
    const rb1 = await b.removeSaved(key, (await b.readSnapshot()).mutationToken);
    await b.decide(key, 'saved', rb1.mutationToken);
    await expectCode(a.undo(ra.undo), 'conflict');
    // Bの再保存は残る
    expect((await a.readSnapshot()).decisions.find((d) => d.key === key)?.status).toBe('saved');
    a.close();
    b.close();
  });

  it('棚から外すUndoはmetadataを元の期限で戻し、期限切れなら戻さない', async () => {
    const { open, clock } = setup();
    const s = await open();
    const cat = makeDemoCatalog(T0);
    await s.adoptCatalog(cat);
    const key = firstKey(cat, 'movie');
    const saved = await s.decide(key, 'saved', (await s.readSnapshot()).mutationToken);
    const expires = (await s.readSnapshot()).savedMetadata.get(key)?.expiresAt;

    clock.now = T0 + 10 * DAY; // catalogは72hで失効済み
    const removed = await s.removeSaved(key, saved.mutationToken);
    await s.undo(removed.undo);
    let snap = await s.readSnapshot();
    expect(snap.catalog).toBeNull();
    expect(snap.savedMetadata.get(key)?.expiresAt).toBe(expires); // 延長しない

    // 期限超過後のUndoでは判断だけ戻る
    const removed2 = await s.removeSaved(key, snap.mutationToken);
    clock.now = T0 + METADATA_TTL_MS + 1;
    await s.undo(removed2.undo);
    snap = await s.readSnapshot();
    expect(snap.decisions.find((d) => d.key === key)?.status).toBe('saved');
    expect(snap.savedMetadata.has(key)).toBe(false);
    s.close();
  });

  it('cleanupExpiredは期限切れmetadata・catalogを消し、判断は残す', async () => {
    const { open, clock } = setup();
    const s = await open();
    const cat = makeDemoCatalog(T0);
    await s.adoptCatalog(cat);
    const key = firstKey(cat, 'tv');
    await s.decide(key, 'saved', (await s.readSnapshot()).mutationToken);

    clock.now = T0 + 73 * HOUR_MS;
    let r = await s.cleanupExpired();
    expect(r).toMatchObject({ removedCatalog: true, removedMetadata: 0 });

    clock.now = T0 + METADATA_TTL_MS;
    r = await s.cleanupExpired();
    expect(r.removedMetadata).toBe(1);
    const snap = await s.readSnapshot();
    expect(snap.decisions.map((d) => d.key)).toEqual([key]); // IDだけの判断は残る
    expect(snap.savedMetadata.size).toBe(0);
    s.close();
  });

  it('adoptCatalogは新しい版だけ採用し、同じ版では順列を作り直さない', async () => {
    const { open, clock } = setup();
    let calls = 0;
    const s = await open({ random: () => ((calls++ * 0.37) % 1) });
    const c1 = makeDemoCatalog(T0);
    const a1 = await s.adoptCatalog(c1);
    expect(a1.outcome).toBe('adopted');
    const a2 = await s.adoptCatalog(c1);
    expect(a2.outcome).toBe('same');
    expect(a2.order.keys).toEqual(a1.order.keys);

    clock.now = T0 + DAY;
    const c2 = makeDemoCatalog(T0 + DAY);
    expect((await s.adoptCatalog(c2)).outcome).toBe('adopted');
    clock.now = T0 + DAY + 1;
    await expectCode(s.adoptCatalog(makeDemoCatalog(T0)), 'catalog-rejected'); // 古い版
    await expectCode(s.adoptCatalog(makeDemoCatalog(T0 + DAY, { version: 'demo-other' })), 'catalog-rejected');
    expect((await s.readSnapshot()).catalog?.version).toBe(c2.version);
    s.close();
  });

  it('新しい版の採用で保存済みmetadataを更新し、Undoを失効させる', async () => {
    const { open, clock } = setup();
    const s = await open();
    const c1 = makeDemoCatalog(T0);
    await s.adoptCatalog(c1);
    const key = firstKey(c1, 'movie');
    const r = await s.decide(key, 'saved', (await s.readSnapshot()).mutationToken);
    clock.now = T0 + DAY;
    await s.adoptCatalog(makeDemoCatalog(T0 + DAY));
    const snap = await s.readSnapshot();
    expect(snap.savedMetadata.get(key)?.sourceFetchedAt).toBe(new Date(T0 + DAY).toISOString());
    await expectCode(s.undo(r.undo), 'conflict');
    s.close();
  });

  it('上限20,000件を越える新規判断は拒否し、解除・更新は可能', async () => {
    const { open } = setup();
    const s = await open();
    let tok = (await s.readSnapshot()).mutationToken;
    tok = (await s.importDecisions({ expectedToken: tok, mode: 'replace', decisions: bulk(MAX_DECISIONS) }))
      .mutationToken;
    await expectCode(s.decide('tv:1', 'saved', tok), 'limit');
    await expectCode(s.decide('tv:1', 'skipped', tok), 'limit');
    // 拒否されたのでtokenは変わっていない
    expect((await s.readSnapshot()).mutationToken).toBe(tok);
    // 既存keyの状態変更は可能
    const upd = await s.decide('movie:900000000', 'saved', tok);
    // 上限ちょうどでも外せる（skippedへの置換なので件数は増えない）
    const rm = await s.removeSaved('movie:900000000', upd.mutationToken);
    let snap = await s.readSnapshot();
    expect(snap.counts).toEqual({ saved: 0, skipped: MAX_DECISIONS, total: MAX_DECISIONS });
    // Undoでsavedへ戻せる（件数は同じ）
    await s.undo(rm.undo);
    snap = await s.readSnapshot();
    expect(snap.counts).toEqual({ saved: 1, skipped: MAX_DECISIONS - 1, total: MAX_DECISIONS });
    s.close();
  }, 60_000);

  it('IDBのabortでは判断・metadata・tokenが変わらない', async () => {
    const { open } = setup();
    const abortNext = { on: false };
    const s = await open({
      hooks: {
        beforeCommit: (tx) => {
          if (abortNext.on) tx.abort();
        },
      },
    });
    const cat = makeDemoCatalog(T0);
    await s.adoptCatalog(cat);
    const key = firstKey(cat, 'movie');
    const r = await s.decide(key, 'saved', (await s.readSnapshot()).mutationToken);
    const before = await s.readSnapshot();

    abortNext.on = true;
    await expectCode(s.decide(key, 'skipped', r.mutationToken), 'aborted');
    await expectCode(s.removeSaved(key, r.mutationToken), 'aborted');
    await expectCode(s.clearDecisions(r.mutationToken), 'aborted');
    await expectCode(s.decide('tv:5', 'saved', r.mutationToken), 'aborted');
    abortNext.on = false;

    const after = await s.readSnapshot();
    expect(after.mutationToken).toBe(before.mutationToken);
    expect(after.decisions).toEqual(before.decisions);
    expect([...after.savedMetadata]).toEqual([...before.savedMetadata]);
    // 失敗後もUndoは有効
    await s.undo(r.undo);
    expect((await s.readSnapshot()).decisions).toEqual([]);
    s.close();
  });

  it('resetSkipped/clearDecisionsは対象だけ消しtokenを更新する', async () => {
    const { open } = setup();
    const s = await open();
    let tok = (await s.readSnapshot()).mutationToken;
    tok = (await s.decide('movie:11', 'saved', tok)).mutationToken;
    tok = (await s.decide('tv:11', 'skipped', tok)).mutationToken;
    tok = (await s.decide('movie:12', 'skipped', tok)).mutationToken;
    const r = await s.resetSkipped(tok);
    expect(r.removed).toBe(2);
    expect((await s.readSnapshot()).decisions.map((d) => d.key)).toEqual(['movie:11']);
    const c = await s.clearDecisions(r.mutationToken);
    expect(c.mutationToken).not.toBe(r.mutationToken);
    expect((await s.readSnapshot()).counts.total).toBe(0);
    s.close();
  });

  it('不正なkeyや閉じた接続は分類したエラー', async () => {
    const { open } = setup();
    const s = await open();
    const tok = (await s.readSnapshot()).mutationToken;
    await expectCode(s.decide('movie:01' as WorkKey, 'saved', tok), 'invalid');
    await expectCode(s.removeSaved('movie:3', tok), 'not-found');
    s.close();
    await expectCode(s.readSnapshot(), 'closed');
  });

  it('時計逆行時はmetadata/画像設定を読取・Undo用に返さず、期限は延ばさず判断とデータは残す', async () => {
    const { open, clock } = setup();
    const s = await open();
    const iso = (ms: number) => new Date(ms).toISOString();
    const cat: Catalog = {
      ...makeDemoCatalog(T0),
      imageConfig: {
        secureBaseUrl: 'https://image.tmdb.org/t/p/',
        posterSize: 'w342',
        fetchedAt: iso(T0),
        expiresAt: iso(T0 + 30 * DAY),
      },
    };
    await s.adoptCatalog(cat);
    const key = firstKey(cat, 'movie');
    const saved = await s.decide(key, 'saved', (await s.readSnapshot()).mutationToken);
    const before = await s.readSnapshot();
    const meta = before.savedMetadata.get(key);
    expect(meta).toBeDefined();
    expect(before.imageConfig).not.toBeNull();

    // 5分以内の遅れは許容
    clock.now = T0 - 5 * 60 * 1000;
    let snap = await s.readSnapshot();
    expect(snap.savedMetadata.has(key)).toBe(true);
    expect(snap.imageConfig).not.toBeNull();

    // 5分超の逆行: 隠す。判断IDは残る
    clock.now = T0 - 5 * 60 * 1000 - 1;
    snap = await s.readSnapshot();
    expect(snap.decisions.find((d) => d.key === key)?.status).toBe('saved');
    expect(snap.savedMetadata.has(key)).toBe(false);
    expect(snap.imageConfig).toBeNull();
    expect(snap.freshness?.status).toBe('unverified');

    // 外すUndo記録にも疑わしいmetadataを載せない
    const removed = await s.removeSaved(key, snap.mutationToken);
    expect(removed.undo.beforeMetadata).toBeNull();
    // 時計が戻る前に取ったUndo記録でも、逆行中は復元しない
    const restored = await s.undo(removed.undo);
    expect((await s.readSnapshot()).savedMetadata.has(key)).toBe(false);
    expect(restored.mutationToken).not.toBe(saved.mutationToken);

    // 疑わしいだけのデータは清掃しない（期限切れだけ消す）
    clock.now = T0;
    const tok = (await s.readSnapshot()).mutationToken;
    const r2 = await s.decide(key, 'saved', tok); // 有効catalogから再作成（期限は元のsourceFetchedAt基準）
    clock.now = T0 - HOUR_MS;
    expect(await s.cleanupExpired()).toEqual({ removedMetadata: 0, removedCatalog: false, removedImageConfig: false });
    // 逆行中の再保存（catalogは使えない）でも既存metadataは消さない
    const r3 = await s.decide(key, 'saved', r2.mutationToken);
    expect(r3.undo.beforeMetadata).toBeNull();
    clock.now = T0;
    snap = await s.readSnapshot();
    expect(snap.savedMetadata.get(key)).toEqual(meta); // 期限は延びていない
    expect(snap.imageConfig).toEqual(cat.imageConfig);
    s.close();
  });

  it('catalog不在でもmetadata/画像設定自身の取得日時で逆行を判定する', async () => {
    const { open, clock } = setup();
    const s = await open();
    const cat: Catalog = {
      ...makeDemoCatalog(T0),
      imageConfig: {
        secureBaseUrl: 'https://image.tmdb.org/t/p/',
        posterSize: 'w342',
        fetchedAt: new Date(T0).toISOString(),
        expiresAt: new Date(T0 + 100 * DAY).toISOString(),
      },
    };
    await s.adoptCatalog(cat);
    const key = firstKey(cat, 'tv');
    await s.decide(key, 'saved', (await s.readSnapshot()).mutationToken);
    clock.now = T0 + 10 * DAY;
    expect((await s.cleanupExpired()).removedCatalog).toBe(true);
    let snap = await s.readSnapshot();
    expect(snap.catalog).toBeNull();
    expect(snap.savedMetadata.has(key)).toBe(true);
    expect(snap.imageConfig).not.toBeNull();

    clock.now = T0 - DAY; // catalogが無い状態で逆行
    snap = await s.readSnapshot();
    expect(snap.catalog).toBeNull();
    expect(snap.decisions.map((d) => d.key)).toEqual([key]);
    expect(snap.savedMetadata.has(key)).toBe(false);
    expect(snap.imageConfig).toBeNull();
    const rm = await s.removeSaved(key, snap.mutationToken);
    expect(rm.undo.beforeMetadata).toBeNull();
    s.close();
  });

  it('metadataTtlMsの誤設定はDBを開く前に拒否する', async () => {
    for (const bad of [Infinity, -Infinity, Number.NaN, 0, -1, METADATA_TTL_MS + 1]) {
      const { open, factory } = setup();
      await expectCode(open({ metadataTtlMs: bad }), 'invalid');
      const names = await factory.databases();
      expect(names).toEqual([]); // DBは作られていない
    }
    const { open } = setup();
    const ok = await open({ metadataTtlMs: METADATA_TTL_MS });
    ok.close();
  });

  it('blockedでreject後に遅れて開いた接続はcloseする', async () => {
    let closed = 0;
    const fakeDb = { close: () => closed++ } as unknown as IDBDatabase;
    const request = { result: fakeDb } as unknown as IDBOpenDBRequest & Record<string, () => void>;
    const fakeFactory = { open: () => request } as unknown as IDBFactory;
    const p = openDatabase({ factory: fakeFactory, dbName: 'x', initialSettings: () => ({}) });
    (request.onblocked as () => void)();
    await expectCode(p, 'blocked');
    (request.onsuccess as () => void)();
    expect(closed).toBe(1);
  });

  it('upgrade中のinitialSettings例外でPromiseを確定させ、DBを残さない', async () => {
    const factory = new IDBFactory();
    const p = openDatabase({
      factory,
      dbName: 'boom',
      initialSettings: () => {
        throw new Error('uuid failed');
      },
    });
    const err = await p.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(StorageError);
    // upgradeはabortされ、次は正常に作成できる
    const s = await openMiruStorage({ indexedDB: factory, dbName: 'boom' });
    expect((await s.readSnapshot()).counts.total).toBe(0);
    s.close();
  });

  it('versionchangeで接続を閉じる', async () => {
    const { open, factory } = setup();
    let closed = false;
    const s = await open({ onClosed: () => (closed = true) });
    await new Promise<void>((resolve, reject) => {
      const r = factory.open('test', 2);
      r.onsuccess = () => {
        r.result.close();
        resolve();
      };
      r.onerror = () => reject(r.error);
    });
    expect(closed).toBe(true);
    expect(s.isClosed).toBe(true);
  });
});

describe('storage: あとで観るから消した作品は探すに戻らない（T118）', () => {
  /** 同じ数値IDのmovie/tvを含むデモカタログ。 */
  function twinCatalog(nowMs: number): { cat: Catalog; movie: WorkKey; tv: WorkKey } {
    const base = makeDemoCatalog(nowMs);
    const m = base.items.find((w) => w.mediaType === 'movie');
    const t = base.items.find((w) => w.mediaType === 'tv');
    if (!m || !t) throw new Error('no item');
    const tvKey = `tv:${m.id}` as WorkKey;
    expect(base.items.some((w) => w.key === tvKey)).toBe(false);
    const cat: Catalog = { ...base, items: [...base.items, { ...t, key: tvKey, id: m.id }] };
    return { cat, movie: m.key, tv: tvKey };
  }

  const queueOf = (snap: Snapshot, filter: Filter): WorkKey[] =>
    buildQueue({
      orderKeys: snap.order?.keys ?? [],
      works: snap.catalog?.items ?? [],
      filter,
      decidedKeys: new Set(snap.decisions.map((d) => d.key)),
    });

  it('savedを同じkeyのskipped（操作時刻）へ1 transactionで置換し、metadataを消す。同じ数値のtvは変えない', async () => {
    const { open, clock } = setup();
    const s = await open();
    const { cat, movie, tv } = twinCatalog(T0);
    await s.adoptCatalog(cat);
    let tok = (await s.readSnapshot()).mutationToken;
    tok = (await s.decide(movie, 'saved', tok)).mutationToken;
    tok = (await s.decide(tv, 'saved', tok)).mutationToken;
    const before = await s.readSnapshot();
    const tvBefore = before.decisions.find((d) => d.key === tv);
    const tvMeta = before.savedMetadata.get(tv);
    expect(tvMeta).toBeDefined();

    clock.now = T0 + HOUR_MS;
    const rm = await s.removeSaved(movie, tok);
    expect(rm.mutationToken).not.toBe(tok);
    expect(rm.undo).toMatchObject({
      kind: 'remove',
      key: movie,
      beforeDecision: { key: movie, status: 'saved', updatedAt: new Date(T0).toISOString() },
      afterToken: rm.mutationToken,
    });
    expect(rm.undo.beforeMetadata?.key).toBe(movie);
    const snap = await s.readSnapshot();
    expect(snap.decisions.find((d) => d.key === movie)).toEqual({
      key: movie,
      status: 'skipped',
      updatedAt: new Date(T0 + HOUR_MS).toISOString(),
    });
    expect(snap.savedMetadata.has(movie)).toBe(false);
    expect(snap.counts).toEqual({ saved: 1, skipped: 1, total: 2 });
    // 同じ数値IDのtvは別レコードとしてそのまま
    expect(snap.decisions.find((d) => d.key === tv)).toEqual(tvBefore);
    expect(snap.savedMetadata.get(tv)).toEqual(tvMeta);
    // 掃除でもskippedは消えない
    await s.cleanupExpired();
    expect((await s.readSnapshot()).decisions.find((d) => d.key === movie)?.status).toBe('skipped');
    // savedではないので再度は外せない
    await expectCode(s.removeSaved(movie, rm.mutationToken), 'not-found');
    s.close();
  });

  it('全種類・映画・ドラマ・アニメのどの絞り込みでも探す候補に戻らない', async () => {
    const { open } = setup();
    const s = await open();
    const { cat, movie, tv } = twinCatalog(T0);
    await s.adoptCatalog(cat);
    const anime = cat.items.find((w) => w.isJapaneseAnime)?.key;
    if (!anime) throw new Error('no anime');
    let tok = (await s.readSnapshot()).mutationToken;
    for (const k of [movie, tv, anime]) tok = (await s.decide(k, 'saved', tok)).mutationToken;
    for (const k of [movie, anime]) tok = (await s.removeSaved(k, tok)).mutationToken;
    const snap = await s.readSnapshot();
    for (const f of FILTERS) {
      const q = queueOf(snap, f);
      expect(q).not.toContain(movie);
      expect(q).not.toContain(anime);
      expect(q).not.toContain(tv);
    }
    expect(queueOf(snap, 'movie').length).toBeGreaterThan(0);
    s.close();
  });

  it('再起動（DBを開き直す）・新しい版の採用後も戻らず、metadataも作られない', async () => {
    const { open, clock } = setup();
    let s = await open();
    const { cat, movie } = twinCatalog(T0);
    await s.adoptCatalog(cat);
    const t = (await s.decide(movie, 'saved', (await s.readSnapshot()).mutationToken)).mutationToken;
    await s.removeSaved(movie, t);
    s.close();

    s = await open();
    let snap = await s.readSnapshot();
    expect(snap.decisions.find((d) => d.key === movie)?.status).toBe('skipped');
    expect(queueOf(snap, 'all')).not.toContain(movie);

    clock.now = T0 + DAY;
    expect((await s.adoptCatalog(twinCatalog(T0 + DAY).cat)).outcome).toBe('adopted');
    snap = await s.readSnapshot();
    expect(snap.catalog?.items.some((w) => w.key === movie)).toBe(true);
    expect(queueOf(snap, 'all')).not.toContain(movie);
    expect(snap.savedMetadata.has(movie)).toBe(false);
    s.close();
  });

  it('古いtoken（別画面の変更後）では外せず、判断・metadata・tokenは変わらない', async () => {
    const { open } = setup();
    const a = await open();
    const b = await open();
    const { cat, movie } = twinCatalog(T0);
    await a.adoptCatalog(cat);
    const stale = (await a.decide(movie, 'saved', (await a.readSnapshot()).mutationToken)).mutationToken;
    await b.decide('tv:900000001', 'skipped', (await b.readSnapshot()).mutationToken);
    const before = await a.readSnapshot();
    await expectCode(a.removeSaved(movie, stale), 'conflict');
    const after = await a.readSnapshot();
    expect(after.mutationToken).toBe(before.mutationToken);
    expect(after.decisions).toEqual(before.decisions);
    expect([...after.savedMetadata]).toEqual([...before.savedMetadata]);
    a.close();
    b.close();
  });

  it('内部Undoは元のsaved（元の日時）とmetadataへ戻し、次の操作後は拒否される', async () => {
    const { open, clock } = setup();
    const s = await open();
    const { cat, movie } = twinCatalog(T0);
    await s.adoptCatalog(cat);
    const saved = await s.decide(movie, 'saved', (await s.readSnapshot()).mutationToken);
    const before = await s.readSnapshot();
    clock.now = T0 + HOUR_MS;
    const rm = await s.removeSaved(movie, saved.mutationToken);
    const u = await s.undo(rm.undo);
    const snap = await s.readSnapshot();
    expect(snap.decisions).toEqual(before.decisions);
    expect(snap.savedMetadata.get(movie)).toEqual(before.savedMetadata.get(movie));
    const rm2 = await s.removeSaved(movie, u.mutationToken);
    await s.decide('tv:900000002', 'skipped', rm2.mutationToken);
    await expectCode(s.undo(rm2.undo), 'conflict');
    expect((await s.readSnapshot()).decisions.find((d) => d.key === movie)?.status).toBe('skipped');
    s.close();
  });

  it('JSONの書き出し→復元（全置換・マージ）でもskippedとして残る', async () => {
    const { open } = setup();
    const s = await open();
    const { cat, movie, tv } = twinCatalog(T0);
    await s.adoptCatalog(cat);
    let tok = (await s.readSnapshot()).mutationToken;
    tok = (await s.decide(movie, 'saved', tok)).mutationToken;
    tok = (await s.decide(tv, 'saved', tok)).mutationToken;
    await s.removeSaved(movie, tok);
    const json = await exportBackup(s, () => T0);
    const parsed = parseBackupJson(json);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.backup.decisions.find((d) => d.key === movie)?.status).toBe('skipped');
    expect(parsed.backup.decisions.find((d) => d.key === tv)?.status).toBe('saved');

    for (const mode of ['replace', 'merge'] as const) {
      const t = await setup().open();
      await t.adoptCatalog(cat);
      const preview = await previewRestore(t, parsed.backup);
      await applyRestore(t, preview, { mode, confirmedReplace: true });
      const snap = await t.readSnapshot();
      expect(snap.decisions.find((d) => d.key === movie)?.status).toBe('skipped');
      expect(snap.savedMetadata.has(movie)).toBe(false);
      expect(snap.savedMetadata.has(tv)).toBe(true);
      expect(queueOf(snap, 'all')).not.toContain(movie);
      t.close();
    }
    s.close();
  });

  it('「スキップを見直す」では外した作品も未判断へ戻り、再び候補に出る', async () => {
    const { open } = setup();
    const s = await open();
    const { cat, movie, tv } = twinCatalog(T0);
    await s.adoptCatalog(cat);
    let tok = (await s.readSnapshot()).mutationToken;
    tok = (await s.decide(movie, 'saved', tok)).mutationToken;
    tok = (await s.decide(tv, 'saved', tok)).mutationToken;
    tok = (await s.removeSaved(movie, tok)).mutationToken;
    const r = await s.resetSkipped(tok);
    expect(r.removed).toBe(1);
    const snap = await s.readSnapshot();
    expect(snap.decisions.map((d) => d.key)).toEqual([tv]);
    expect(queueOf(snap, 'all')).toContain(movie);
    expect(queueOf(snap, 'all')).not.toContain(tv);
    s.close();
  });
});
