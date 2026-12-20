// 固定key順列（catalogVersionごとに1回だけシャッフル）と探索列の算出。すべて純関数。
import { matchesFilter, type FilterableItem } from './filter';
import type { Catalog, Filter, WorkKey } from './types';

export type RandomSource = () => number;

export interface CatalogOrder {
  readonly catalogVersion: string;
  /** 固定順列。保存側はこのまま保持し、同じ版では作り直さない。 */
  readonly keys: readonly WorkKey[];
  readonly createdAt: string;
}

/** Fisher–Yates。新しい配列を返し、入力は変更しない。randomは[0,1)を返すこと。 */
export function shuffleKeys(keys: readonly WorkKey[], random: RandomSource = Math.random): WorkKey[] {
  const out = [...keys];
  for (let i = out.length - 1; i > 0; i--) {
    const r = random();
    if (!(r >= 0 && r < 1)) throw new RangeError('random() must return a number in [0, 1)');
    const j = Math.floor(r * (i + 1));
    const tmp = out[i] as WorkKey;
    out[i] = out[j] as WorkKey;
    out[j] = tmp;
  }
  return out;
}

export interface OrderOptions {
  readonly random?: RandomSource;
  readonly now?: Date | number;
}

/** カタログの全keyを一度だけシャッフルした保存用順列を作る。 */
export function createCatalogOrder(
  catalog: Pick<Catalog, 'version' | 'items'>,
  options: OrderOptions = {},
): CatalogOrder {
  const now = options.now ?? Date.now();
  const nowMs = typeof now === 'number' ? now : now.getTime();
  if (!Number.isFinite(nowMs)) throw new RangeError('invalid now');
  const uniq = [...new Set(catalog.items.map((w) => w.key))];
  return {
    catalogVersion: catalog.version,
    keys: shuffleKeys(uniq, options.random),
    createdAt: new Date(nowMs).toISOString(),
  };
}

/** 保存済み順列がこのカタログ版の全keyの並べ替えか（再利用してよいか）。 */
export function isOrderForCatalog(
  order: CatalogOrder,
  catalog: Pick<Catalog, 'version' | 'items'>,
): boolean {
  if (order.catalogVersion !== catalog.version) return false;
  const keys = new Set(catalog.items.map((w) => w.key));
  if (order.keys.length !== keys.size) return false;
  const seen = new Set<WorkKey>();
  for (const k of order.keys) {
    if (!keys.has(k) || seen.has(k)) return false;
    seen.add(k);
  }
  return true;
}

export interface QueueInput {
  /** 固定順列。 */
  readonly orderKeys: readonly WorkKey[];
  readonly works: ReadonlyMap<WorkKey, FilterableItem> | readonly FilterableItem[];
  readonly filter: Filter;
  /** 保存・スキップ済みkey。 */
  readonly decidedKeys: ReadonlySet<WorkKey>;
}

/** 固定順列から、フィルター不一致・判断済み・カタログ外を除いた探索列。再シャッフルしない。 */
export function buildQueue(input: QueueInput): WorkKey[] {
  const byKey: ReadonlyMap<WorkKey, FilterableItem> =
    input.works instanceof Map
      ? input.works
      : new Map((input.works as readonly FilterableItem[]).map((w) => [w.key, w]));
  const seen = new Set<WorkKey>();
  const out: WorkKey[] = [];
  for (const key of input.orderKeys) {
    if (seen.has(key)) continue;
    seen.add(key);
    const work = byKey.get(key);
    if (!work || input.decidedKeys.has(key)) continue;
    if (matchesFilter(work, input.filter)) out.push(key);
  }
  return out;
}

/** 既存の列からさらに条件で絞る（順序は保ち、再シャッフルしない）。 */
export function narrowQueue(queue: readonly WorkKey[], keep: (key: WorkKey) => boolean): WorkKey[] {
  return queue.filter((k) => keep(k));
}

/**
 * 現在表示するkeyを決める。currentが列に残っていればそのまま。
 * 消えていれば固定順列上でcurrentの次にある列内keyへ進み、末尾なら先頭へ循環。列が空ならnull。
 */
export function resolveCurrentKey(
  orderKeys: readonly WorkKey[],
  queue: readonly WorkKey[],
  current: WorkKey | null,
): WorkKey | null {
  if (queue.length === 0) return null;
  const inQueue = new Set(queue);
  if (current !== null && inQueue.has(current)) return current;
  const start = current === null ? -1 : orderKeys.indexOf(current);
  if (start < 0) return queue[0] ?? null;
  for (let step = 1; step <= orderKeys.length; step++) {
    const k = orderKeys[(start + step) % orderKeys.length] as WorkKey;
    if (inQueue.has(k)) return k;
  }
  return queue[0] ?? null;
}

/**
 * 絞り込みの実変更時に、未判断の候補（queue）だけを引き直した順列を返す。
 * queueを新しく並べ替えて先頭に置き、残りのkeyは元の順で後ろに続ける（順列の長さ・集合は変えない）。
 * 候補が2件以上あり、先頭が現在の作品になった場合は別の候補と入れ替える（必ず違う作品から始まる）。
 */
export function reshuffleQueue(
  orderKeys: readonly WorkKey[],
  queue: readonly WorkKey[],
  current: WorkKey | null,
  random: RandomSource = Math.random,
): WorkKey[] {
  const shuffled = shuffleKeys([...new Set(queue)], random);
  if (shuffled.length > 1 && current !== null && shuffled[0] === current) {
    const r = random();
    if (!(r >= 0 && r < 1)) throw new RangeError('random() must return a number in [0, 1)');
    const j = 1 + Math.floor(r * (shuffled.length - 1));
    shuffled[0] = shuffled[j] as WorkKey;
    shuffled[j] = current;
  }
  const taken = new Set(shuffled);
  const rest: WorkKey[] = [];
  for (const k of orderKeys) {
    if (taken.has(k)) continue;
    taken.add(k);
    rest.push(k);
  }
  return [...shuffled, ...rest];
}
