// T111: DO SQLiteの書込行予算（毎5分310行＋余り上限1000）。持続・重複・再起動・収支・件数上限。実通信なし。
import { describe, expect, it } from 'vitest';
import { CRON_SLOT_MS, ENRICH_MAX_PER_RUN } from '../worker/cloud-refill';
import { createMemoryStore } from '../worker/coordinator';
import {
  ROW_BUDGET_KEY,
  ROW_CARRY_MAX,
  ROW_SETTLE_OVERHEAD,
  ROW_SUPPLY_PER_SLOT,
  ROWS_PER_ENRICH,
  beginRowSlot,
  enrichLimitFor,
  refillAllowed,
  runMeteredCron,
  settleRowSlot,
  type RowLedger,
} from '../worker/row-budget';

const S0 = Math.floor(Date.parse('2026-12-17T04:40:00Z') / CRON_SLOT_MS);
const at = (slot: number) => slot * CRON_SLOT_MS + 1000;
const ledger = (store: ReturnType<typeof createMemoryStore>) => store.dump()[ROW_BUDGET_KEY] as RowLedger | undefined;

describe('row-budget: 台帳', () => {
  it('定数: 288枠×310=89280行/日（10万行の内数）、余り上限1000、詳細は最大40件', () => {
    expect(ROW_SUPPLY_PER_SLOT).toBe(310);
    expect(ROW_CARRY_MAX).toBe(1000);
    expect(288 * ROW_SUPPLY_PER_SLOT).toBeLessThan(100_000);
    expect(ENRICH_MAX_PER_RUN).toBe(40);
  });

  it('収支: 補給310、精算で実測と台帳1行を引き、余りは次枠へ繰り越す', () => {
    const store = createMemoryStore();
    expect(beginRowSlot(store, S0, at(S0))).toEqual({ kind: 'granted', available: 310 });
    expect(ledger(store)).toEqual({ slot: S0, balance: 0, held: 310, open: true });
    settleRowSlot(store, S0, 100);
    expect(ledger(store)).toEqual({ slot: S0, balance: 310 - 100 - ROW_SETTLE_OVERHEAD, held: 0, open: false });
    expect(beginRowSlot(store, S0 + 1, at(S0 + 1))).toEqual({ kind: 'granted', available: 209 + 310 });
    // 精算は1回だけ（2回目・別枠は無視）
    settleRowSlot(store, S0 + 1, 0);
    const after = ledger(store);
    settleRowSlot(store, S0 + 1, 0);
    settleRowSlot(store, S0, 0);
    expect(ledger(store)).toEqual(after);
    // 小数・負・NaNの実測は切上げ/0扱い
    beginRowSlot(store, S0 + 2, at(S0 + 2));
    const held = ledger(store)!.held;
    settleRowSlot(store, S0 + 2, Number.NaN);
    expect(ledger(store)!.balance).toBe(Math.min(ROW_CARRY_MAX, held - ROW_SETTLE_OVERHEAD));
  });

  it('余りは上限1000で頭打ち（何枠使わなくても1000+310を超えない）', () => {
    const store = createMemoryStore();
    for (let i = 0; i < 20; i++) {
      const g = beginRowSlot(store, S0 + i, at(S0 + i));
      expect(g.kind).toBe('granted');
      if (g.kind === 'granted') expect(g.available).toBeLessThanOrEqual(ROW_CARRY_MAX + ROW_SUPPLY_PER_SLOT);
      settleRowSlot(store, S0 + i, 0);
      expect(ledger(store)!.balance).toBeLessThanOrEqual(ROW_CARRY_MAX);
    }
    expect(beginRowSlot(store, S0 + 20, at(S0 + 20))).toEqual({ kind: 'granted', available: ROW_CARRY_MAX + ROW_SUPPLY_PER_SLOT });
  });

  it('赤字は切り捨てずに残し、補給後も0以下なら新規補充も止める', () => {
    const store = createMemoryStore();
    beginRowSlot(store, S0, at(S0));
    settleRowSlot(store, S0, 2000);
    expect(ledger(store)!.balance).toBe(310 - 2000 - 1);
    const g = beginRowSlot(store, S0 + 1, at(S0 + 1));
    expect(g).toEqual({ kind: 'granted', available: -1691 + 310 });
    expect(ledger(store)).toMatchObject({ balance: -1381, held: 0 });
    expect(refillAllowed(-1381)).toBe(false);
    expect(enrichLimitFor(-1381)).toBe(0);
    // 回復するまで枠ごとに310ずつ戻る
    let slot = S0 + 1;
    let avail = -1381;
    while (avail <= 0) {
      settleRowSlot(store, slot, 0);
      slot++;
      const n = beginRowSlot(store, slot, at(slot));
      if (n.kind !== 'granted') throw new Error('unexpected');
      expect(n.available).toBe(avail - ROW_SETTLE_OVERHEAD + 310);
      avail = n.available;
    }
    expect(refillAllowed(avail)).toBe(true);
  });

  it('重複: 同じ枠・過去枠は補給しない（台帳も変えない）', () => {
    const store = createMemoryStore();
    beginRowSlot(store, S0 + 5, at(S0 + 5));
    const l = ledger(store);
    expect(beginRowSlot(store, S0 + 5, at(S0 + 5))).toEqual({ kind: 'duplicate' });
    expect(beginRowSlot(store, S0 + 4, at(S0 + 5))).toEqual({ kind: 'duplicate' });
    expect(ledger(store)).toEqual(l);
  });

  it('時計から1日以上離れた枠・不正値は補給しない（未来枠で台帳を先送りしない）', () => {
    const store = createMemoryStore();
    const day = (24 * 60 * 60 * 1000) / CRON_SLOT_MS;
    expect(beginRowSlot(store, S0 + day + 1, at(S0))).toEqual({ kind: 'duplicate' });
    expect(beginRowSlot(store, S0 - day - 1, at(S0))).toEqual({ kind: 'duplicate' });
    expect(beginRowSlot(store, Number.NaN, at(S0))).toEqual({ kind: 'duplicate' });
    expect(beginRowSlot(store, S0, Number.NaN)).toEqual({ kind: 'duplicate' });
    expect(ledger(store)).toBeUndefined();
    expect(beginRowSlot(store, S0, at(S0)).kind).toBe('granted');
  });

  it('再起動（精算前に中断）: 保留分は使い切った扱いで余りは増えない。遅れた精算は無視', () => {
    const store = createMemoryStore();
    beginRowSlot(store, S0, at(S0));
    settleRowSlot(store, S0, 10);
    const bal = ledger(store)!.balance; // 299
    beginRowSlot(store, S0 + 1, at(S0 + 1)); // ここで中断（精算なし）
    expect(ledger(store)).toMatchObject({ balance: 0, held: bal + 310, open: true });
    expect(beginRowSlot(store, S0 + 2, at(S0 + 2))).toEqual({ kind: 'granted', available: 310 });
    settleRowSlot(store, S0 + 1, 0); // 前枠の遅れた精算
    expect(ledger(store)).toMatchObject({ slot: S0 + 2, open: true });
  });

  it('持続: 台帳はstoreに永続（新しいインスタンス=同じstoreで続きから）。壊れた台帳は初期化', () => {
    const store = createMemoryStore();
    beginRowSlot(store, S0, at(S0));
    settleRowSlot(store, S0, 50);
    // DO再生成: メモリ上の状態は無く、storeだけが残る
    expect(beginRowSlot(store, S0 + 1, at(S0 + 1))).toEqual({ kind: 'granted', available: 259 + 310 });
    store.transaction((tx) => tx.put(ROW_BUDGET_KEY, { slot: 'x', balance: 5 }));
    expect(beginRowSlot(store, S0 + 2, at(S0 + 2))).toEqual({ kind: 'granted', available: 310 });
  });

  it('件数: 余裕行/5件、0〜40に収める', () => {
    expect(ROWS_PER_ENRICH).toBe(5);
    expect(enrichLimitFor(0)).toBe(0);
    expect(enrichLimitFor(4)).toBe(0);
    expect(enrichLimitFor(5)).toBe(1);
    expect(enrichLimitFor(209)).toBe(40); // 41件分でも上限40
    expect(enrichLimitFor(150)).toBe(30);
    expect(enrichLimitFor(1310)).toBe(40);
    expect(enrichLimitFor(Number.NaN)).toBe(0);
    expect(enrichLimitFor(Number.POSITIVE_INFINITY)).toBe(0);
    expect(enrichLimitFor(-5)).toBe(0);
  });
});

describe('row-budget: runMeteredCron', () => {
  function harness(store = createMemoryStore()) {
    let meter: number | null = 0;
    const log: string[] = [];
    let refillRows = 0;
    let enrichRowsPer = ROWS_PER_ENRICH;
    let enrichThrows = false;
    const io = (slot: number) => ({
      store,
      slot,
      now: () => at(slot),
      rowsWritten: () => meter,
      refill: async (allow: boolean) => {
        log.push(`refill:${allow}`);
        if (allow && meter !== null) meter += refillRows;
      },
      enrich: async (limit: number | undefined) => {
        log.push(`enrich:${limit}`);
        if (enrichThrows) throw new Error('boom');
        if (meter !== null) meter += (limit ?? 4) * enrichRowsPer;
      },
    });
    return {
      store,
      log,
      io,
      setMeter: (v: number | null) => (meter = v),
      setRefillRows: (n: number) => (refillRows = n),
      setEnrichRowsPer: (n: number) => (enrichRowsPer = n),
      setEnrichThrows: (b: boolean) => (enrichThrows = b),
    };
  }

  it('補充の実測を引いた残りで詳細件数を決め、枠全体の実測で精算する', async () => {
    const h = harness();
    h.setRefillRows(100);
    const r = await runMeteredCron(h.io(S0));
    expect(r).toEqual({ mode: 'metered', available: 310, refillRows: 100, enrichLimit: 40, used: 100 + 40 * 5 });
    expect(h.log).toEqual(['refill:true', 'enrich:40']);
    expect(ledger(h.store)).toEqual({ slot: S0, balance: 310 - 300 - 1, held: 0, open: false });
    // 次枠: 余り9+310から補充200を引いて119 → 23件
    h.setRefillRows(200);
    const r2 = await runMeteredCron(h.io(S0 + 1));
    expect(r2).toMatchObject({ available: 319, refillRows: 200, enrichLimit: 23 });
  });

  it('1日分（288枠）の実測は補給の範囲に収まる（詳細0〜40件、書込行が見込みより多くても赤字を次で返す）', async () => {
    const h = harness();
    h.setRefillRows(60);
    h.setEnrichRowsPer(7); // 見込み5より多い
    let total = 0;
    for (let i = 0; i < 288; i++) {
      const r = await runMeteredCron(h.io(S0 + i));
      if (r.mode !== 'metered') throw new Error('unexpected');
      expect(r.enrichLimit).toBeGreaterThanOrEqual(0);
      expect(r.enrichLimit).toBeLessThanOrEqual(ENRICH_MAX_PER_RUN);
      total += r.used! + ROW_SETTLE_OVERHEAD;
    }
    expect(total).toBeLessThanOrEqual(288 * ROW_SUPPLY_PER_SLOT + ROW_CARRY_MAX);
  });

  it('重複枠: 補充は上流なし（allowDiscover=false）・詳細0件・台帳不変', async () => {
    const h = harness();
    await runMeteredCron(h.io(S0));
    const l = ledger(h.store);
    h.log.length = 0;
    expect(await runMeteredCron(h.io(S0))).toEqual({ mode: 'duplicate' });
    expect(h.log).toEqual(['refill:false', 'enrich:0']);
    expect(ledger(h.store)).toEqual(l);
  });

  it('大幅な赤字の枠は新規補充も詳細も止める', async () => {
    const h = harness();
    beginRowSlot(h.store, S0, at(S0));
    settleRowSlot(h.store, S0, 5000);
    expect(await runMeteredCron(h.io(S0 + 1))).toMatchObject({ mode: 'metered', enrichLimit: 0 });
    expect(h.log).toEqual(['refill:false', 'enrich:0']);
  });

  it('計測なし: 台帳を使わず保守的な既定件数（undefined）', async () => {
    const h = harness();
    h.setMeter(null);
    expect(await runMeteredCron(h.io(S0))).toEqual({ mode: 'conservative' });
    expect(h.log).toEqual(['refill:true', 'enrich:undefined']);
    expect(ledger(h.store)).toBeUndefined();
  });

  it('詳細取得が例外でも精算してから投げ直す（再起動相当の中断では余りは増えない）', async () => {
    const h = harness();
    h.setRefillRows(10);
    h.setEnrichThrows(true);
    await expect(runMeteredCron(h.io(S0))).rejects.toThrow('boom');
    expect(ledger(h.store)).toEqual({ slot: S0, balance: 310 - 10 - 1, held: 0, open: false });
  });
});
