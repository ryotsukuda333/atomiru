// 書き出し・復元プレビュー・適用。ファイル読取/解析/確認待ちはtransactionの外で完了させる。
import type { Decision } from '../domain/index';
import { MAX_DECISIONS, StorageError, type ImportMode, type ImportResult, type MiruStorage } from '../storage/index';
import { checkBackupFileSize, parseBackupJson, serializeBackup, type Backup, type BackupParseResult } from './format';

/** 一つのreadonly transactionで読んだ判断からJSONを作る。 */
export async function exportBackup(storage: MiruStorage, now: () => number = Date.now): Promise<string> {
  const { decisions } = await storage.readDecisions();
  return serializeBackup(decisions, now());
}

/** Blob/Fileをサイズ確認してから読み、検証する（読む前に5MiB超を拒否）。 */
export async function readBackupFile(file: Blob): Promise<BackupParseResult> {
  const tooLarge = checkBackupFileSize(file);
  if (tooLarge) return tooLarge;
  return parseBackupJson(await file.text());
}

export interface Counts {
  readonly saved: number;
  readonly skipped: number;
  readonly total: number;
}

export interface RestorePreview {
  /** プレビュー時点のtoken。適用時に変わっていれば拒否。 */
  readonly mutationToken: string;
  readonly backup: Backup;
  /** 端末に無く、マージで追加されるkey数。 */
  readonly added: number;
  /** 両方にあり状態が異なるkey数（マージでは端末側を採る）。 */
  readonly conflicts: number;
  /** 両方にあり状態が同じkey数。 */
  readonly unchanged: number;
  readonly afterMerge: Counts;
  readonly afterReplace: Counts;
  readonly mergeWithinLimit: boolean;
}

function counts(list: Iterable<Decision>): Counts {
  let saved = 0;
  let total = 0;
  for (const d of list) {
    total++;
    if (d.status === 'saved') saved++;
  }
  return { saved, skipped: total - saved, total };
}

/** 現在端末の判断と比べたプレビュー（純関数）。 */
export function planRestore(current: readonly Decision[], backup: Backup, mutationToken: string): RestorePreview {
  const byKey = new Map(current.map((d) => [d.key, d]));
  let added = 0;
  let conflicts = 0;
  let unchanged = 0;
  const merged = new Map(byKey);
  for (const d of backup.decisions) {
    const mine = byKey.get(d.key);
    if (!mine) {
      added++;
      merged.set(d.key, d);
    } else if (mine.status !== d.status) conflicts++;
    else unchanged++;
  }
  const afterMerge = counts(merged.values());
  return {
    mutationToken,
    backup,
    added,
    conflicts,
    unchanged,
    afterMerge,
    afterReplace: counts(backup.decisions),
    mergeWithinLimit: afterMerge.total <= MAX_DECISIONS,
  };
}

export async function previewRestore(storage: MiruStorage, backup: Backup): Promise<RestorePreview> {
  const { mutationToken, decisions } = await storage.readDecisions();
  return planRestore(decisions, backup, mutationToken);
}

export interface ApplyOptions {
  readonly mode: ImportMode;
  /** 全置換は利用者の明示確認後にtrueで呼ぶ。 */
  readonly confirmedReplace?: boolean;
}

/**
 * プレビューを1 transactionで適用する。tokenが変わっていればconflict（プレビューへ戻す）。
 * 失敗時は全体rollback。成功後、呼出側は現在タブのUndoを解除する。
 */
export async function applyRestore(
  storage: MiruStorage,
  preview: RestorePreview,
  options: ApplyOptions,
): Promise<ImportResult> {
  if (options.mode === 'replace' && options.confirmedReplace !== true) {
    throw new StorageError('confirmation-required', 'replace requires explicit confirmation');
  }
  if (options.mode === 'merge' && !preview.mergeWithinLimit) {
    throw new StorageError('limit', `merged decisions would exceed ${MAX_DECISIONS}`);
  }
  return storage.importDecisions({
    expectedToken: preview.mutationToken,
    mode: options.mode,
    decisions: preview.backup.decisions,
  });
}
