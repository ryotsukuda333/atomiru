// IndexedDBの低レベルヘルパー。transaction内では要求の完了以外をawaitしない。
import { classifyIdbError, classifyTxError, StorageError } from './errors';

export const DB_VERSION = 1;
export const STORE_DECISIONS = 'decisions';
export const STORE_CATALOG = 'catalog';
export const STORE_METADATA = 'savedMetadata';
export const STORE_SETTINGS = 'settings';
export const STATUS_INDEX = 'status';
export const SETTINGS_KEY = 'settings';
export const CATALOG_KEY = 'current';

export type StoreName =
  | typeof STORE_DECISIONS
  | typeof STORE_CATALOG
  | typeof STORE_METADATA
  | typeof STORE_SETTINGS;

/** IDBRequestをPromiseに。transaction内で使ってよいのはこのawaitだけ。 */
export function req<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new DOMException('request failed', 'UnknownError'));
  });
}

export interface OpenOptions {
  readonly factory: IDBFactory;
  readonly dbName: string;
  /** 新規作成時のsettings初期値。 */
  readonly initialSettings: () => unknown;
}

/**
 * DBを開く。Promiseは一度だけ確定させ、確定後（blockedでreject済み等）に遅れて開いた接続はcloseする。
 * upgradeneeded中の例外（initialSettings等）はupgradeをabortしてrejectする。
 */
export function openDatabase(opts: OpenOptions): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    let settled = false;
    const fail = (e: unknown): void => {
      if (settled) return;
      settled = true;
      reject(e);
    };
    let request: IDBOpenDBRequest;
    try {
      request = opts.factory.open(opts.dbName, DB_VERSION);
    } catch (e) {
      fail(classifyIdbError(e));
      return;
    }
    request.onupgradeneeded = (ev) => {
      const tx = request.transaction;
      if (tx) tx.onabort = () => fail(classifyIdbError(tx.error, 'aborted'));
      try {
        const db = request.result;
        if (ev.oldVersion < 1) {
          const decisions = db.createObjectStore(STORE_DECISIONS, { keyPath: 'key' });
          decisions.createIndex(STATUS_INDEX, 'status', { unique: false });
          db.createObjectStore(STORE_CATALOG);
          db.createObjectStore(STORE_METADATA, { keyPath: 'key' });
          const settings = db.createObjectStore(STORE_SETTINGS);
          settings.put(opts.initialSettings(), SETTINGS_KEY);
        }
      } catch (e) {
        fail(classifyIdbError(e, 'aborted'));
        try {
          tx?.abort();
        } catch {
          // 既にabort済み
        }
      }
    };
    request.onblocked = () => {
      // 別タブが閉じれば続行されるが、呼出側には待ちではなく明示エラーで返す。
      fail(new StorageError('blocked', 'database upgrade blocked by another connection'));
    };
    request.onsuccess = () => {
      const db = request.result;
      if (settled) {
        // 既にrejectした後に開けた接続は誰も使わないので閉じる（接続漏れ防止）。
        db.close();
        return;
      }
      settled = true;
      resolve(db);
    };
    request.onerror = () => fail(classifyIdbError(request.error));
  });
}

export interface TxHooks {
  /** 試験用: 全書込みの後・commit前に呼ばれる。ここでabortすると全変更がrollbackされることを確認できる。 */
  readonly beforeCommit?: (tx: IDBTransaction) => void;
}

/**
 * transactionを実行する。bodyが投げる/要求が失敗する/abortされたらrollbackして分類済みエラーをthrow。
 * 成功はtransactionのcomplete後にだけ返す。
 */
export async function runTx<T>(
  db: IDBDatabase,
  stores: readonly StoreName[],
  mode: IDBTransactionMode,
  body: (tx: IDBTransaction) => Promise<T>,
  hooks?: TxHooks,
): Promise<T> {
  let tx: IDBTransaction;
  try {
    tx = db.transaction([...stores], mode);
  } catch (e) {
    throw classifyIdbError(e, 'closed');
  }
  // ここから先はtransactionが開始済み。InvalidStateError等は接続閉鎖ではなくtransaction中断として扱う。
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(classifyTxError(tx.error ?? new DOMException('aborted', 'AbortError')));
  });
  // 先に失敗しても未処理rejectionにしない。
  done.catch(() => undefined);
  let result: T;
  try {
    result = await body(tx);
    if (mode === 'readwrite') hooks?.beforeCommit?.(tx);
  } catch (e) {
    // 自分でabortできなければ、既に外部要因（ブラウザー・容量不足・注入等）でabort/完了済み。
    let finishedBefore = false;
    try {
      tx.abort();
    } catch {
      finishedBefore = true;
    }
    const outcome = await done.then(
      () => 'complete' as const,
      () => 'abort' as const,
    );
    if (outcome === 'complete' && mode === 'readwrite') {
      // bodyが失敗したのに書込みはcommit済み（transaction外のawait等）。「変更なし」を装わない。
      throw new StorageError('unavailable', 'transaction committed before failure', { cause: e });
    }
    if (e instanceof StorageError) throw e;
    // 外部要因のabortなら根本原因はtx.error（例: QuotaExceededError）。続く要求の例外は二次的。
    if (finishedBefore && tx.error) throw classifyTxError(tx.error);
    throw classifyTxError(e);
  }
  await done;
  return result;
}
