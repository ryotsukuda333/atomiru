// バックアップJSONの検証・生成（純関数）。key/status/updatedAt以外は含めない・受け付けない。
import { isWorkKey, parseIsoDateTime, type Decision } from '../domain/index';
import { MAX_DECISIONS } from '../storage/index';

export const BACKUP_FORMAT = 'miru-swipe-backup' as const;
export const BACKUP_SCHEMA_VERSION = 1 as const;
export const MAX_BACKUP_BYTES = 5 * 1024 * 1024;

export interface Backup {
  readonly format: typeof BACKUP_FORMAT;
  readonly schemaVersion: typeof BACKUP_SCHEMA_VERSION;
  /** UTCへ正規化したISO日時。 */
  readonly exportedAt: string;
  /** keyで一意。updatedAtはUTCへ正規化済み。 */
  readonly decisions: readonly Decision[];
}

export type BackupErrorCode =
  | 'too-large'
  | 'syntax'
  | 'shape'
  | 'unknown-field'
  | 'format'
  | 'unsupported-version'
  | 'invalid-date'
  | 'invalid-key'
  | 'invalid-status'
  | 'duplicate'
  | 'too-many';

export type BackupParseResult =
  | { readonly ok: true; readonly backup: Backup }
  | { readonly ok: false; readonly code: BackupErrorCode; readonly message: string };

const TOP_FIELDS = ['format', 'schemaVersion', 'exportedAt', 'decisions'] as const;
const DECISION_FIELDS = ['key', 'status', 'updatedAt'] as const;

class Reject extends Error {
  constructor(
    readonly code: BackupErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** ファイルを読む前にサイズで拒否する。 */
export function checkBackupFileSize(file: { readonly size: number }): BackupParseResult | null {
  if (!Number.isFinite(file.size) || file.size < 0 || file.size > MAX_BACKUP_BYTES) {
    return { ok: false, code: 'too-large', message: `file exceeds ${MAX_BACKUP_BYTES} bytes` };
  }
  return null;
}

function utf8Length(s: string): number {
  return new TextEncoder().encode(s).byteLength;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v) as unknown;
  return proto === Object.prototype || proto === null;
}

function exactFields(obj: Record<string, unknown>, allowed: readonly string[], path: string): void {
  const keys = Object.keys(obj);
  for (const k of keys) {
    if (!allowed.includes(k)) throw new Reject('unknown-field', `${path}: unknown field ${JSON.stringify(k)}`);
  }
  for (const k of allowed) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) throw new Reject('shape', `${path}: missing ${k}`);
  }
}

function normalizeDate(v: unknown, path: string): string {
  const ms = parseIsoDateTime(v);
  if (ms === null) throw new Reject('invalid-date', `${path}: invalid ISO date-time`);
  return new Date(ms).toISOString();
}

/** 解析済みJSON値をバックアップとして検証する。不正なら全体拒否。 */
export function validateBackup(input: unknown): BackupParseResult {
  try {
    if (!isPlainObject(input)) throw new Reject('shape', '$: must be an object');
    // version/formatは未知フィールドより先に見て、将来版を明確に区別する。
    if (input['format'] !== BACKUP_FORMAT) throw new Reject('format', '$.format: not a miru-swipe backup');
    const sv = input['schemaVersion'];
    if (typeof sv === 'number' && Number.isInteger(sv) && sv > BACKUP_SCHEMA_VERSION) {
      throw new Reject('unsupported-version', `$.schemaVersion: ${sv} is newer than supported`);
    }
    if (sv !== BACKUP_SCHEMA_VERSION) throw new Reject('unsupported-version', '$.schemaVersion: unsupported');
    exactFields(input, TOP_FIELDS, '$');
    const exportedAt = normalizeDate(input['exportedAt'], '$.exportedAt');
    const list = input['decisions'];
    if (!Array.isArray(list)) throw new Reject('shape', '$.decisions: must be an array');
    if (list.length > MAX_DECISIONS) throw new Reject('too-many', `$.decisions: more than ${MAX_DECISIONS}`);
    const seen = new Set<string>();
    const decisions: Decision[] = [];
    list.forEach((raw: unknown, i) => {
      const path = `$.decisions[${i}]`;
      if (!isPlainObject(raw)) throw new Reject('shape', `${path}: must be an object`);
      exactFields(raw, DECISION_FIELDS, path);
      const key = raw['key'];
      if (!isWorkKey(key)) throw new Reject('invalid-key', `${path}.key: invalid`);
      const status = raw['status'];
      if (status !== 'saved' && status !== 'skipped') throw new Reject('invalid-status', `${path}.status: invalid`);
      const updatedAt = normalizeDate(raw['updatedAt'], `${path}.updatedAt`);
      if (seen.has(key)) throw new Reject('duplicate', `${path}.key: duplicate ${key}`);
      seen.add(key);
      decisions.push({ key, status, updatedAt });
    });
    return {
      ok: true,
      backup: { format: BACKUP_FORMAT, schemaVersion: BACKUP_SCHEMA_VERSION, exportedAt, decisions },
    };
  } catch (e) {
    if (e instanceof Reject) return { ok: false, code: e.code, message: e.message };
    throw e;
  }
}

/** JSON文字列から検証する。サイズ確認→JSON.parse（データとしてだけ解釈）→検証。 */
export function parseBackupJson(text: string): BackupParseResult {
  if (typeof text !== 'string') return { ok: false, code: 'shape', message: '$: must be a string' };
  if (text.length > MAX_BACKUP_BYTES || utf8Length(text) > MAX_BACKUP_BYTES) {
    return { ok: false, code: 'too-large', message: `text exceeds ${MAX_BACKUP_BYTES} bytes` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, code: 'syntax', message: '$: invalid JSON' };
  }
  return validateBackup(parsed);
}

/** 判断一覧から正規のバックアップJSONを作る。key順で安定化し、5MiBと検証往復を確認する。 */
export function serializeBackup(decisions: readonly Decision[], exportedAtMs: number): string {
  if (!Number.isFinite(exportedAtMs)) throw new RangeError('invalid exportedAt');
  const sorted = [...decisions]
    .map((d) => ({ key: d.key, status: d.status, updatedAt: d.updatedAt }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const text = JSON.stringify(
    {
      format: BACKUP_FORMAT,
      schemaVersion: BACKUP_SCHEMA_VERSION,
      exportedAt: new Date(exportedAtMs).toISOString(),
      decisions: sorted,
    },
    null,
    1,
  );
  const check = parseBackupJson(text);
  if (!check.ok) throw new Error(`generated backup failed validation: ${check.message}`);
  return text;
}
