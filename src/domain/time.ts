// 日時の厳格な解釈・鮮度・版比較。時刻は引数で注入し、入力オブジェクトは変更しない。
import type { Catalog } from './types';

export const HOUR_MS = 60 * 60 * 1000;
export const FRESH_MS = 24 * HOUR_MS;
export const WAITING_UNTIL_MS = 25 * HOUR_MS;
export const MAX_CATALOG_AGE_MS = 72 * HOUR_MS;
/** 端末時計がこれ以上取得時刻より前なら時計逆行を疑う。 */
export const CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;

const ISO_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-](\d{2}):(\d{2}))$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function validYmd(y: number, mo: number, d: number): boolean {
  return y >= 1970 && y <= 9999 && mo >= 1 && mo <= 12 && d >= 1 && d <= daysInMonth(y, mo);
}

/** タイムゾーン付きISO日時（Zまたは±hh:mm）をエポックmsへ。不正・暦外はnull。 */
export function parseIsoDateTime(value: unknown): number | null {
  if (typeof value !== 'string' || value.length > 40) return null;
  const m = ISO_PATTERN.exec(value);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number) as [
    number, number, number, number, number, number,
  ];
  if (!validYmd(y, mo, d) || h > 23 || mi > 59 || s > 59) return null;
  if (m[8] !== 'Z' && (Number(m[9]) > 14 || Number(m[10]) > 59)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const m = DATE_PATTERN.exec(value);
  return m !== null && validYmd(Number(m[1]), Number(m[2]), Number(m[3]));
}

/** エポックmsのJST暦日（YYYY-MM-DD）。 */
export function toJstDate(epochMs: number): string {
  return new Date(epochMs + 9 * HOUR_MS).toISOString().slice(0, 10);
}

function toMs(now: Date | number): number {
  const ms = typeof now === 'number' ? now : now.getTime();
  if (!Number.isFinite(ms)) throw new RangeError('invalid now');
  return ms;
}

/**
 * fresh: 24h未満 / waiting: 24〜25h（障害と断定しない）/ stale: 25〜72h / expired: 72h以上または期限到達。
 * unverified: 端末時刻が取得時刻より大きく前（時計逆行の疑い）。新規探索を止める扱い。
 */
export type FreshnessStatus = 'fresh' | 'waiting' | 'stale' | 'expired' | 'unverified';

export interface Freshness {
  readonly status: FreshnessStatus;
  readonly ageMs: number;
}

export function getFreshness(
  catalog: Pick<Catalog, 'sourceFetchedAt' | 'freshUntil' | 'expiresAt'>,
  now: Date | number,
): Freshness {
  const nowMs = toMs(now);
  const source = parseIsoDateTime(catalog.sourceFetchedAt);
  const fresh = parseIsoDateTime(catalog.freshUntil);
  const expires = parseIsoDateTime(catalog.expiresAt);
  if (source === null || fresh === null || expires === null) {
    return { status: 'expired', ageMs: Number.NaN };
  }
  const ageMs = nowMs - source;
  if (ageMs < -CLOCK_SKEW_TOLERANCE_MS) return { status: 'unverified', ageMs };
  if (ageMs >= MAX_CATALOG_AGE_MS || nowMs >= expires) return { status: 'expired', ageMs };
  if (ageMs < FRESH_MS && nowMs < fresh) return { status: 'fresh', ageMs };
  if (ageMs < WAITING_UNTIL_MS) return { status: 'waiting', ageMs };
  return { status: 'stale', ageMs };
}

export type VersionComparison = 'newer' | 'same' | 'older' | 'conflict';

/**
 * incomingがcurrentに対してどうか。jobDateJstだけで新旧を決め、
 * 同日で異なるversionは不整合（conflict）。versionの文字列順・到着順は使わない。
 */
export function compareCatalogVersion(
  current: Pick<Catalog, 'jobDateJst' | 'version'>,
  incoming: Pick<Catalog, 'jobDateJst' | 'version'>,
): VersionComparison {
  if (!isIsoDate(current.jobDateJst) || !isIsoDate(incoming.jobDateJst)) return 'conflict';
  if (incoming.jobDateJst > current.jobDateJst) return 'newer';
  if (incoming.jobDateJst < current.jobDateJst) return 'older';
  if (incoming.version === current.version) return 'same';
  // 同日でも、同じ基底版（jp-日付-32hex）の追加版（.rN）同士だけはrevision番号で新旧を決める。
  const a = parseCatalogRevision(current.version);
  const b = parseCatalogRevision(incoming.version);
  if (a && b && a.base === b.base && a.date === current.jobDateJst && b.date === incoming.jobDateJst) {
    return b.revision > a.revision ? 'newer' : 'older';
  }
  return 'conflict';
}

/** 追加版番号の上限（異常に大きい番号は不正として扱う）。 */
export const MAX_CATALOG_REVISION = 9999;
const REVISION_PATTERN = /^(jp-(\d{4}-\d{2}-\d{2})-[0-9a-f]{32})(?:\.r([1-9]\d{0,3}))?$/;

export interface CatalogRevision {
  /** 基底版（`jp-YYYY-MM-DD-<32hex>`）。 */
  readonly base: string;
  readonly date: string;
  /** 基底版は0、`.rN`はN。 */
  readonly revision: number;
}

/** `jp-YYYY-MM-DD-<32hex>`とその追加版`.rN`（N≥1）だけを解釈する。それ以外はnull。 */
export function parseCatalogRevision(version: unknown): CatalogRevision | null {
  if (typeof version !== 'string' || version.length > 64) return null;
  const m = REVISION_PATTERN.exec(version);
  if (!m || !isIsoDate(m[2])) return null;
  const revision = m[3] === undefined ? 0 : Number(m[3]);
  if (!Number.isSafeInteger(revision) || revision > MAX_CATALOG_REVISION) return null;
  return { base: m[1] as string, date: m[2] as string, revision };
}

/** incomingがcurrentと同じ基底版の、より大きい追加版か（同日・日付整合を含む）。 */
export function isCatalogRevisionOf(
  current: Pick<Catalog, 'jobDateJst' | 'version'>,
  incoming: Pick<Catalog, 'jobDateJst' | 'version'>,
): boolean {
  const a = parseCatalogRevision(current.version);
  const b = parseCatalogRevision(incoming.version);
  return (
    a !== null && b !== null && a.base === b.base && current.jobDateJst === incoming.jobDateJst &&
    a.date === current.jobDateJst && b.revision > a.revision
  );
}

/** 採用済み版（無ければnull）をincomingで置き換えるべきか。newerのときだけtrue。 */
export function shouldReplaceCatalog(
  current: Pick<Catalog, 'jobDateJst' | 'version'> | null,
  incoming: Pick<Catalog, 'jobDateJst' | 'version'>,
): boolean {
  if (current === null) return isIsoDate(incoming.jobDateJst);
  return compareCatalogVersion(current, incoming) === 'newer';
}
