// runTxのエラー分類: 開始済みtransaction内の中断(aborted)と接続閉鎖(closed)を区別する。
import { IDBFactory, IDBObjectStore as FakeObjectStore } from 'fake-indexeddb';
import { afterEach, describe, expect, it } from 'vitest';
import { makeDemoCatalog } from '../src/demo/catalog';
import { type Catalog, type WorkKey } from '../src/domain/index';
import { openMiruStorage, StorageError } from '../src/storage/index';
import { openDatabase, req, runTx, STORE_DECISIONS, STORE_SETTINGS } from '../src/storage/idb';

const T0 = Date.parse('2026-12-03T03:00:00+09:00');

async function errorOf(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => {
      throw new Error('expected rejection');
    },
    (e: unknown) => e,
  );
}

async function expectCode(p: Promise<unknown>, code: StorageError['code']): Promise<StorageError> {
  const err = await errorOf(p);
  expect(err).toBeInstanceOf(StorageError);
  expect((err as StorageError).code).toBe(code);
  return err as StorageError;
}

async function rawDb(): Promise<IDBDatabase> {
  return openDatabase({ factory: new IDBFactory(), dbName: 'raw', initialSettings: () => ({ n: 0 }) });
}

async function countDecisions(db: IDBDatabase): Promise<number> {
  return runTx(db, [STORE_DECISIONS], 'readonly', (tx) => req(tx.objectStore(STORE_DECISIONS).count()));
}

describe('runTx: 開始済みtransactionの中断はaborted', () => {
  it('書込後abort→tx.objectStoreのInvalidStateErrorはaborted、rollbackし接続は再利用できる', async () => {
    const db = await rawDb();
    const err = await expectCode(
      runTx(db, [STORE_DECISIONS, STORE_SETTINGS], 'readwrite', async (tx) => {
        tx.objectStore(STORE_DECISIONS).put({ key: 'movie:1', status: 'saved' });
        tx.abort();
        // 中断後のtransactionから別storeを取ると InvalidStateError
        tx.objectStore(STORE_SETTINGS).put({ n: 1 }, 'settings');
      }),
      'aborted',
    );
    expect((err.cause as DOMException).name).toBe('InvalidStateError');
    expect(await countDecisions(db)).toBe(0);
    // 同じ接続で次の書込みは成功する
    await runTx(db, [STORE_DECISIONS], 'readwrite', async (tx) => {
      tx.objectStore(STORE_DECISIONS).put({ key: 'movie:2', status: 'saved' });
    });
    expect(await countDecisions(db)).toBe(1);
    db.close();
  });

  it('書込後abort→同じstoreへの要求のTransactionInactiveErrorはaborted', async () => {
    const db = await rawDb();
    const err = await expectCode(
      runTx(db, [STORE_DECISIONS], 'readwrite', async (tx) => {
        const s = tx.objectStore(STORE_DECISIONS);
        s.put({ key: 'movie:1', status: 'saved' });
        tx.abort();
        s.put({ key: 'movie:2', status: 'saved' });
      }),
      'aborted',
    );
    expect((err.cause as DOMException).name).toBe('TransactionInactiveError');
    expect(await countDecisions(db)).toBe(0);
    db.close();
  });

  it('書込要求の完了待ち中にabort→AbortErrorはaborted', async () => {
    const db = await rawDb();
    await expectCode(
      runTx(db, [STORE_DECISIONS], 'readwrite', async (tx) => {
        const p = req(tx.objectStore(STORE_DECISIONS).put({ key: 'movie:1', status: 'saved' }));
        tx.abort();
        await p;
      }),
      'aborted',
    );
    expect(await countDecisions(db)).toBe(0);
    db.close();
  });

  it('意味のあるStorageErrorはabort後でもそのまま返す', async () => {
    const db = await rawDb();
    for (const code of ['conflict', 'limit', 'invalid', 'quota'] as const) {
      await expectCode(
        runTx(db, [STORE_DECISIONS], 'readwrite', async (tx) => {
          tx.objectStore(STORE_DECISIONS).put({ key: 'movie:1', status: 'saved' });
          tx.abort();
          throw new StorageError(code);
        }),
        code,
      );
    }
    expect(await countDecisions(db)).toBe(0);
    db.close();
  });

  it('transaction自体がQuotaExceededErrorでabortされたらquota', async () => {
    const db = await rawDb();
    const err = await errorOf(
      runTx(db, [STORE_DECISIONS], 'readwrite', async (tx) => {
        tx.objectStore(STORE_DECISIONS).put({ key: 'movie:1', status: 'saved' });
        // ブラウザーが容量不足でabortした状態を模擬（tx.errorがQuotaExceededError）。
        Object.defineProperty(tx, 'error', { value: new DOMException('full', 'QuotaExceededError') });
        tx.abort();
        tx.objectStore(STORE_DECISIONS).put({ key: 'movie:2', status: 'saved' });
      }),
    );
    expect(err).toBeInstanceOf(StorageError);
    expect((err as StorageError).code).toBe('quota');
    expect(await countDecisions(db)).toBe(0);
    db.close();
  });

  it('commit後にbodyが失敗したreadwriteは「変更なし」を装わずunavailable', async () => {
    const db = await rawDb();
    await expectCode(
      runTx(db, [STORE_DECISIONS], 'readwrite', async (tx) => {
        tx.objectStore(STORE_DECISIONS).put({ key: 'movie:1', status: 'saved' });
        // transaction外のawait（禁止事項）で自動commitされた後に失敗する
        await new Promise((r) => setTimeout(r, 20));
        tx.objectStore(STORE_DECISIONS).put({ key: 'movie:2', status: 'saved' });
      }),
      'unavailable',
    );
    expect(await countDecisions(db)).toBe(1);
    db.close();
  });

  it('成功はcomplete後にだけ返す', async () => {
    const db = await rawDb();
    const events: string[] = [];
    const r = await runTx(db, [STORE_DECISIONS], 'readwrite', async (tx) => {
      tx.addEventListener('complete', () => events.push('complete'));
      tx.objectStore(STORE_DECISIONS).put({ key: 'movie:1', status: 'saved' });
      return 'ok';
    });
    events.push('resolved');
    expect(r).toBe('ok');
    expect(events).toEqual(['complete', 'resolved']);
    db.close();
  });
});

describe('runTx: 本当の接続閉鎖はclosed', () => {
  it('close後のtransaction生成拒否はclosed', async () => {
    const db = await rawDb();
    db.close();
    await expectCode(
      runTx(db, [STORE_DECISIONS], 'readonly', async () => undefined),
      'closed',
    );
  });

  it('versionchangeで閉じたstorageはclosed', async () => {
    const factory = new IDBFactory();
    const s = await openMiruStorage({ indexedDB: factory, dbName: 'vc', now: () => T0 });
    await new Promise<void>((resolve, reject) => {
      const r = factory.open('vc', 2);
      r.onsuccess = () => {
        r.result.close();
        resolve();
      };
      r.onerror = () => reject(r.error);
    });
    expect(s.isClosed).toBe(true);
    await expectCode(s.readSnapshot(), 'closed');
  });
});

describe('storage: decisions.put直後のabort（E2E再現）', () => {
  const realPut = FakeObjectStore.prototype.put;
  afterEach(() => {
    FakeObjectStore.prototype.put = realPut;
  });

  function firstKey(c: Catalog): WorkKey {
    const w = c.items.find((x) => x.mediaType === 'movie');
    if (!w) throw new Error('no item');
    return w.key;
  }

  it('保存1回成功→次のdecideでput直後にabort: abortedで全rollback、接続は再利用可能', async () => {
    const s = await openMiruStorage({ indexedDB: new IDBFactory(), dbName: 'e2e', now: () => T0 });
    const cat = makeDemoCatalog(T0);
    await s.adoptCatalog(cat);
    const k1 = firstKey(cat);
    const k2 = cat.items.find((w) => w.key !== k1)!.key;
    const first = await s.decide(k1, 'saved', (await s.readSnapshot()).mutationToken);
    const before = await s.readSnapshot();

    let inject = true;
    FakeObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
      const r = realPut.apply(this, args);
      if (inject && this.name === STORE_DECISIONS) {
        inject = false;
        this.transaction.abort();
      }
      return r;
    } as typeof realPut;

    await expectCode(s.decide(k2, 'saved', first.mutationToken), 'aborted');
    FakeObjectStore.prototype.put = realPut;

    expect(s.isClosed).toBe(false);
    const after = await s.readSnapshot();
    expect(after.mutationToken).toBe(before.mutationToken);
    expect(after.decisions).toEqual(before.decisions);
    expect([...after.savedMetadata]).toEqual([...before.savedMetadata]);
    // 同じ接続で再試行でき、過去の判断も保たれる
    await s.decide(k2, 'saved', after.mutationToken);
    const again = await s.readSnapshot();
    expect(new Map(again.decisions.map((d) => [d.key, d.status]))).toEqual(
      new Map([
        [k1, 'saved'],
        [k2, 'saved'],
      ]),
    );
    s.close();
  });
});
