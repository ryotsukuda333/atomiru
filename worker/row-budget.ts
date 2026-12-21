// DO SQLiteの書込行（rowsWritten）の予算。無料枠10万行/日のうち毎5分Cronへ1枠310行（288枠で89280行/日）を
// 補給し、残り約1万行/日は手動補充・alarm・公開GETの初回作成などの計測外の書込みに残す。
// - 余りは最大ROW_CARRY_MAX行まで翌枠へ繰り越す。マイナス（期限掃除などの赤字）は切り捨てずに残す。
// - 同じ枠（またはそれ以前）の重複Cronは補給しない（DO永続の枠番号）。
// - 枠の開始時に使える分をすべて保留として差し引いて永続し、終わりに実測の書込行で精算する。
//   精算前に再起動・失敗しても余りは増えない（保留分は使い切った扱い）。
// - 大幅な赤字（補給後も0以下）の枠は新規補充も止める。
// Cloudflare型に依存しない（tests/でも型検査される）。
import { CRON_SLOT_MS, ENRICH_MAX_PER_RUN } from './cloud-refill';
import type { CoordinatorStore } from './coordinator';

const DAY_MS = 24 * 60 * 60 * 1000;

/** 1枠あたりの補給行数（288枠×310=89280行/JST日）。 */
export const ROW_SUPPLY_PER_SLOT = 310;
/** 翌枠へ繰り越せる余りの上限。 */
export const ROW_CARRY_MAX = 1000;
/** 詳細取得1件あたりの見込み書込行数（送信予約・反映・キュー削除など）。 */
export const ROWS_PER_ENRICH = 5;
/** 精算の書込み自体（台帳1行）。 */
export const ROW_SETTLE_OVERHEAD = 1;
/** 台帳のDO状態キー。 */
export const ROW_BUDGET_KEY = 'rows:budget';

export interface RowLedger {
  /** 最後に補給したCron 5分枠の番号。 */
  slot: number;
  /** 保留を除いた残高（負は赤字）。 */
  balance: number;
  /** 枠の開始時に保留した行数（精算でbalanceへ戻してから実測を引く）。 */
  held: number;
  /** 未精算か。 */
  open: boolean;
}

function readLedger(v: unknown): RowLedger | null {
  if (v === null || typeof v !== 'object') return null;
  const o = v as Partial<RowLedger>;
  if (!Number.isSafeInteger(o.slot) || !Number.isSafeInteger(o.balance) || !Number.isSafeInteger(o.held) || (o.held as number) < 0) return null;
  return { slot: o.slot as number, balance: o.balance as number, held: o.held as number, open: o.open === true };
}

export type RowGrant = { readonly kind: 'duplicate' } | { readonly kind: 'granted'; readonly available: number };

/**
 * 枠の開始。新しい枠なら繰越（上限ROW_CARRY_MAX、赤字はそのまま）+補給を使える行数として返し、
 * その全量（正の分）を保留として永続する。同じ枠・過去枠はduplicate（補給なし）。
 */
export function beginRowSlot(store: CoordinatorStore, slot: number, nowMs: number): RowGrant {
  // 時計から1日以上離れた枠番号は補給しない（未来の枠で台帳を先送りして以後の枠を止めない）。
  if (!Number.isSafeInteger(slot) || !Number.isFinite(nowMs) || Math.abs(nowMs - slot * CRON_SLOT_MS) > DAY_MS) return { kind: 'duplicate' };
  return store.transaction((tx): RowGrant => {
    const l = readLedger(tx.get(ROW_BUDGET_KEY));
    if (l !== null && slot <= l.slot) return { kind: 'duplicate' };
    // 未精算の前枠（再起動など）は保留分を使い切った扱い（balanceは保留を引いた値のまま）。
    const carry = l === null ? 0 : Math.min(ROW_CARRY_MAX, l.balance);
    const available = carry + ROW_SUPPLY_PER_SLOT;
    const held = Math.max(0, available);
    tx.put(ROW_BUDGET_KEY, { slot, balance: available - held, held, open: true } satisfies RowLedger);
    return { kind: 'granted', available };
  });
}

/** 枠の精算（実測の書込行を引く）。同じ枠の未精算のときだけ1回。余りは上限で切り、赤字は残す。 */
export function settleRowSlot(store: CoordinatorStore, slot: number, used: number): void {
  const u = Number.isFinite(used) && used > 0 ? Math.ceil(used) : 0;
  store.transaction((tx) => {
    const l = readLedger(tx.get(ROW_BUDGET_KEY));
    if (l === null || l.slot !== slot || !l.open) return;
    const balance = Math.min(ROW_CARRY_MAX, l.balance + l.held - u - ROW_SETTLE_OVERHEAD);
    tx.put(ROW_BUDGET_KEY, { slot, balance, held: 0, open: false } satisfies RowLedger);
  });
}

/** 補充後の余裕（行）から詳細取得の件数（0〜ENRICH_MAX_PER_RUN）。 */
export function enrichLimitFor(rows: number): number {
  if (!Number.isFinite(rows) || rows <= 0) return 0;
  return Math.min(ENRICH_MAX_PER_RUN, Math.floor(rows / ROWS_PER_ENRICH));
}

/** 補給後も0以下の大幅な赤字なら新規補充も止める。 */
export function refillAllowed(available: number): boolean {
  return available > 0;
}

export interface MeteredCronIo {
  readonly store: CoordinatorStore;
  readonly slot: number;
  readonly now: () => number;
  /** DO SQLiteの累計書込行（計測できなければnull）。 */
  readonly rowsWritten: () => number | null;
  /** 新規補充（allowDiscover=falseなら上流・DB書込みなしで終える）。 */
  readonly refill: (allowDiscover: boolean) => Promise<void>;
  /** 詳細取得（undefined=計測なしの保守的な既定件数）。 */
  readonly enrich: (limit: number | undefined) => Promise<void>;
}

export type MeteredCronResult =
  | { readonly mode: 'conservative' }
  | { readonly mode: 'duplicate' }
  | { readonly mode: 'metered'; readonly available: number; readonly refillRows: number; readonly enrichLimit: number; readonly used: number | null };

/** Cron 1枠: 開始時から補充終了までの実測で詳細件数を決め、最後に枠全体の実測で精算する。 */
export async function runMeteredCron(io: MeteredCronIo): Promise<MeteredCronResult> {
  const m0 = io.rowsWritten();
  if (m0 === null) {
    // 計測なし（注入・旧環境）: 予算台帳は使わず従来の保守的な件数。
    await io.refill(true);
    await io.enrich(undefined);
    return { mode: 'conservative' };
  }
  const grant = beginRowSlot(io.store, io.slot, io.now());
  if (grant.kind === 'duplicate') {
    await io.refill(false);
    await io.enrich(0);
    return { mode: 'duplicate' };
  }
  let refillRows = 0;
  let enrichLimit = 0;
  let used: number | null = null;
  try {
    await io.refill(refillAllowed(grant.available));
    const m1 = io.rowsWritten();
    if (m1 === null) {
      // 途中で計測できなくなったら精算しない（保留分は使い切った扱いのまま）。
      await io.enrich(undefined);
      return { mode: 'metered', available: grant.available, refillRows: NaN, enrichLimit: NaN, used: null };
    }
    refillRows = m1 - m0;
    enrichLimit = enrichLimitFor(grant.available - refillRows);
    await io.enrich(enrichLimit);
  } finally {
    const m2 = io.rowsWritten();
    if (m2 !== null) {
      used = m2 - m0;
      settleRowSlot(io.store, io.slot, used);
    }
  }
  return { mode: 'metered', available: grant.available, refillRows, enrichLimit, used };
}
