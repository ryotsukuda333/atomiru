// 保存層のエラー分類。成功を装わず、呼出側が表示を分けられるようにcodeを持たせる。

export type StorageErrorCode =
  /** 読込時のmutationTokenと現在値が一致しない（別タブ変更・古いUndo等）。 */
  | 'conflict'
  /** 判断の合計が上限を越える。 */
  | 'limit'
  /** 入力（key・status・catalog等）が不正。 */
  | 'invalid'
  /** 対象レコードが無い（保存されていない作品を外す等）。 */
  | 'not-found'
  /** 採用済みより古い/同日別版/期限切れのカタログ。 */
  | 'catalog-rejected'
  /** 全置換に利用者の確認が無い。 */
  | 'confirmation-required'
  /** 容量不足。 */
  | 'quota'
  /** transactionがabortされた（変更は全てrollback）。 */
  | 'aborted'
  /** 接続が閉じられている（close/versionchange後）。 */
  | 'closed'
  /** 別タブが古い版の接続を保持しておりDBを開けない。 */
  | 'blocked'
  /** IndexedDBが利用できない・その他。 */
  | 'unavailable';

export class StorageError extends Error {
  readonly code: StorageErrorCode;
  constructor(code: StorageErrorCode, message?: string, options?: { cause?: unknown }) {
    super(message ?? code, options);
    this.name = 'StorageError';
    this.code = code;
  }
}

export function isStorageError(e: unknown, code?: StorageErrorCode): e is StorageError {
  return e instanceof StorageError && (code === undefined || e.code === code);
}

function errorName(e: unknown): string {
  return e && typeof e === 'object' && 'name' in e ? String((e as { name: unknown }).name) : '';
}

/**
 * 既に開始したtransaction内で起きたエラーを分類する（transactionはabort済み＝全変更rollback）。
 * 中断後の要求は InvalidStateError / TransactionInactiveError になるが、これは接続閉鎖ではなく
 * transaction中断の結果なので 'aborted'。接続閉鎖('closed')はtransaction生成の拒否でだけ判断する。
 * 意味のあるStorageError（conflict/limit/invalid/quota等）はそのまま返す。
 */
export function classifyTxError(e: unknown): StorageError {
  if (e instanceof StorageError) return e;
  const message = e instanceof Error ? e.message : String(e ?? 'aborted');
  if (errorName(e) === 'QuotaExceededError') return new StorageError('quota', message, { cause: e });
  return new StorageError('aborted', message, { cause: e });
}

/** DOMException等をStorageErrorへ分類する（transaction生成・DBオープン用）。 */
export function classifyIdbError(e: unknown, fallback: StorageErrorCode = 'unavailable'): StorageError {
  if (e instanceof StorageError) return e;
  const name = errorName(e);
  const message = e instanceof Error ? e.message : String(e ?? fallback);
  switch (name) {
    case 'QuotaExceededError':
      return new StorageError('quota', message, { cause: e });
    case 'AbortError':
      return new StorageError('aborted', message, { cause: e });
    case 'InvalidStateError':
      return new StorageError('closed', message, { cause: e });
    default:
      return new StorageError(fallback, message, { cause: e });
  }
}
