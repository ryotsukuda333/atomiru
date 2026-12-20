// 更新コーディネーター（純粋ロジック）。Cloudflare型に依存せず、同期transactionのstorage portと
// 上流adapter・KV書込・時刻・乱数を注入する。実DO（SQLite）への接続はworker/durable-object.ts。
//
// 不変条件:
// - 状態・予算・attemptはすべてstore.transaction内で確定し、HTTP/KVはtransactionの外で行う。
// - 送信前にattemptをconsumedで永続化し、job/日次の予算を同時に減らす。返却しない。
// - 同じattemptは再送しない。consumedのまま見つかり、このinstanceで生きた実行が無い（別token・
//   結果記録の例外・MAX_LIVE_EXECUTION_MS超過）ならunknownとしてjobを失敗終了。KV putも同様。
// - 429は受信時点で共有notBeforeを延長し、日付・期限判定より先に全activeジョブを止める。
// - 途中状態はMAX_WORK_STATE_BYTES（UTF-8）以下。超えれば当日失敗・作業データ削除。
// - 進行はonAlarmだけ。registerは当日未作成ジョブの登録だけ。
import { toJstDate } from '../src/domain/time';
import type { ImageConfig } from '../src/domain/types';
import { buildCatalog, toImageConfig, SLOT_MEDIA_TYPE, type SlotName } from './catalog-builder';
import {
  resolveAnimationGenreId,
  resolveJpProviderIds,
  type TmdbAdapter,
  type TmdbRequest,
} from './tmdb-adapter';
import { MAX_KV_METADATA_BYTES, catalogKvKey, type CatalogKvMetadata, type DiscoverPage, type UpstreamResult } from './types';

// ---- 定数 ----

export const COORDINATOR_NAME = 'jp-netflix-catalog' as const;
/** 初回（通常）ジョブ1件あたりの試行上限（再試行込み）。 */
export const NORMAL_JOB_LIMIT = 18;
/**
 * 全ユーザー共通の通常枠の日次上限（JST日）。毎5分Cron 288枠×2＋初回ジョブ18＋手動6。
 * DO無料枠（書込10万行/日）に収める値。旧記録（DayRecord.normalに旧sole振替分を含む）もそのまま同じ枠として数える。
 */
export const NORMAL_DAILY_LIMIT = 600;
export const NORMAL_RETRY_LIMIT = 3;
export const VERIFY_JOB_LIMIT = 80;
export const VERIFY_RETRY_LIMIT = 6;
/** 検証の基本（再試行を除く）試行の上限。 */
export const VERIFY_BASE_LIMIT = VERIFY_JOB_LIMIT - VERIFY_RETRY_LIMIT;
export const DAILY_LIMIT = NORMAL_DAILY_LIMIT + VERIFY_JOB_LIMIT; // 680
export const JOB_TTL_MS = 15 * 60 * 1000;
export const MIN_SEND_INTERVAL_MS = 1000;
export const RETRY_DELAY_MS = 2000;
export const RETRY_JITTER_MS = 1000;
export const WORK_TTL_MS = 72 * 60 * 60 * 1000;
export const HISTORY_DAYS = 7;
/**
 * 通常cursorの上限（TMDB Discoverの上限500）。初回ジョブ・定期補充とも系列を通して
 * min(500, totalPages)まで進め、末尾の次はpage1へ循環する（旧25での強制巻戻しはしない）。
 */
export const MAX_CURSOR_PAGE = 500;
/** KV expirationの残りがこれ未満なら書かない。 */
export const MIN_KV_EXPIRATION_REMAINING_MS = 60_000;
export const SLOT_ORDER: readonly SlotName[] = ['movie', 'tv', 'animeMovie', 'animeTv'];
export const SLOT_PAGE_LIMIT: Readonly<Record<SlotName, number>> = { movie: 3, tv: 3, animeMovie: 2, animeTv: 2 };
/**
 * 途中状態（work:*の1 SQL値）のUTF-8上限。Cloudflare DOのSQL string/BLOB/row上限8MB
 * （2026-12-10確認）に余裕を持たせたアプリ上限。上流1応答の上限（MAX_UPSTREAM_BODY_BYTES=1MiB、
 * 正規化前のraw本文）や公開本文の上限（KV 1MiB）とは別物で、正規化後の累積状態に対して掛ける。
 */
export const MAX_WORK_STATE_BYTES = 4 * 1024 * 1024;
/**
 * 同じinstance内で「生きている」HTTP/KV putをbusyとみなす最長時間。上流timeout（10秒）に
 * 十分な余裕を持たせる。これを越えたconsumedは生存中でもunknownとして終了し、永久busyにしない。
 */
export const MAX_LIVE_EXECUTION_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;

function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).byteLength;
}

// ---- storage port（同期transaction） ----

export interface StoreTx {
  get(key: string): unknown;
  put(key: string, value: unknown): void;
  delete(key: string): void;
  /** prefixで始まるキー（昇順）。 */
  keys(prefix: string): string[];
}

export interface CoordinatorStore {
  /** fnを原子的に実行する。fnが例外を投げたら何も書かれない。fn内でawaitしない。 */
  transaction<T>(fn: (tx: StoreTx) => T): T;
}

/** 試験用。Mapを保持し、coordinatorを作り直しても状態が残る。transactionは失敗時に巻き戻す。 */
export function createMemoryStore(): CoordinatorStore & { dump(): Record<string, unknown> } {
  let data = new Map<string, string>();
  return {
    transaction(fn) {
      const draft = new Map(data);
      const tx: StoreTx = {
        get: (k) => {
          const v = draft.get(k);
          return v === undefined ? undefined : JSON.parse(v);
        },
        put: (k, v) => {
          draft.set(k, JSON.stringify(v));
        },
        delete: (k) => {
          draft.delete(k);
        },
        keys: (p) => [...draft.keys()].filter((k) => k.startsWith(p)).sort(),
      };
      const out = fn(tx);
      if (out instanceof Promise) throw new Error('transaction must be synchronous');
      data = draft;
      return out;
    },
    dump() {
      return Object.fromEntries([...data].map(([k, v]) => [k, JSON.parse(v)]));
    },
  };
}

// ---- 永続レコード ----

export type JobKind = 'normal' | 'verify';
export type JobStatus =
  | 'active'
  | 'publishing'
  | 'succeeded'
  | 'failed'
  | 'expired'
  | 'rate_limited'
  | 'skipped'
  | 'refused'
  /** 検証の手順は実行したが、標本出力は未実装＝検証済みではない。 */
  | 'ran_unverified';

export interface JobRecord {
  kind: JobKind;
  date: string;
  createdAt: number;
  expiresAt: number;
  status: JobStatus;
  reason: string | null;
  used: number;
  retriesUsed: number;
  inflight: string | null;
  nextStepAt: number;
  endedAt: number | null;
}

export type AttemptStatus = 'consumed' | 'succeeded' | 'failed' | 'unknown';
export interface AttemptRecord {
  id: string;
  jobKind: JobKind;
  date: string;
  logical: string;
  status: AttemptStatus;
  instanceToken: string;
  consumedAt: number;
  errorKind: string | null;
}

export interface DayRecord {
  date: string;
  total: number;
  normal: number;
  verify: number;
  /**
   * 旧毎時Cronの補充で通常枠から振り替えた作品別watchProviders（単社判定）の送信予約数（失敗含む）。
   * normal/totalにも同時に数えてある。旧記録は省略（=0）。現在のCronは照会しないため増やさない。
   */
  sole?: number;
}

/** 作品別watchProviders照会の日次上限（JST）。現在のCronは使わない（次の別処理用に保持）。 */
export const SOLE_LOOKUP_DAILY_LIMIT = 3;

export interface PublishRecord {
  date: string;
  publishAttemptConsumed: true;
  status: AttemptStatus;
  instanceToken: string;
  consumedAt: number;
}

interface SlotWork {
  next: number | null;
  fetched: number[];
  pages: DiscoverPage[];
  nextCursor: number;
}

type StoredProviders = number | readonly number[] | null;

/** 保存形式（旧: 単一number / 新: 配列）を検証済みID配列へ。未解決・不正はnull。 */
export function providerList(v: unknown): number[] | null {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v > 0 ? [v] : null;
  if (!Array.isArray(v) || v.length === 0) return null;
  const out: number[] = [];
  for (const id of v as unknown[]) {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 || out.includes(id)) return null;
    out.push(id);
  }
  return out;
}

interface NormalWork {
  kind: 'normal';
  createdAt: number;
  retried: string[];
  /** 解決済みJP定額provider ID群。旧作業状態（進行中job）は単一IDのnumberで保存されている。 */
  providers: { movie: StoredProviders; tv: StoredProviders };
  genres: { movie: number | null; tv: number | null };
  configDone: boolean;
  imageConfig: ImageConfig | null;
  slots: Record<SlotName, SlotWork>;
}

interface VerifyWork {
  kind: 'verify';
  createdAt: number;
  retried: string[];
  index: number;
}

type Work = NormalWork | VerifyWork;

export const KEYS = {
  job: (date: string, kind: JobKind) => `job:${date}:${kind}`,
  attempt: (date: string, id: string) => `attempt:${date}:${id}`,
  day: (date: string) => `day:${date}`,
  publish: (date: string) => `publish:${date}`,
  work: (date: string, kind: JobKind) => `work:${date}:${kind}`,
  cursor: (slot: SlotName) => `cursor:${slot}`,
  notBefore: 'meta:notBefore',
  lastSendAt: 'meta:lastSendAt',
  lastRegisteredDate: 'meta:lastRegisteredDate',
  /** 最新の初回版に対するrefillの種（version/Animation ID/開始cursor/期限）。 */
  refillSeed: 'refill:seed',
  /** 最新の累積refill版（本文・cursor）。期限はseedのexpiresAtMsまで。 */
  refillState: 'refill:state',
} as const;

export interface RefillSeed {
  version: string;
  animationGenreId: number;
  expiresAtMs: number;
  cursors: Record<SlotName, { nextPage: number; done: boolean }>;
}
const HISTORY_PREFIXES = ['job:', 'attempt:', 'day:', 'publish:'] as const;

// ---- 依存 ----

export interface UpstreamGate {
  /** ENABLE_UPSTREAM==='true' かつ Secretあり。既定false。 */
  readonly enabled: boolean;
  /** VERIFY_DATE（YYYY-MM-DD）。未指定はnull。 */
  readonly verifyDate: string | null;
}

/** 固定済みの検証標本計画。今回は未確定（null）なので検証は拒否される。 */
export interface VerifySamplePlan {
  readonly id: string;
  readonly requests: readonly TmdbRequest[];
}
/** 本番で使う標本計画。未確定のためnull＝検証ジョブは`refused`で0回終了する。 */
export const FIXED_VERIFY_SAMPLE_PLAN: VerifySamplePlan | null = null;

export interface KvWritePort {
  put(key: string, value: string, options: { expiration: number; metadata: CatalogKvMetadata }): Promise<void>;
}

export interface CoordinatorDeps {
  readonly store: CoordinatorStore;
  readonly instanceToken: string;
  readonly now: () => number;
  readonly random: () => number;
  readonly newId: () => string;
  readonly gate: UpstreamGate;
  /** gate.enabledのときだけ呼ばれる。 */
  readonly createAdapter: () => TmdbAdapter;
  readonly kv: KvWritePort;
  /** 既定はFIXED_VERIFY_SAMPLE_PLAN。試験でのみ差し替える（DO adapterは渡さない）。 */
  readonly verifyPlan?: VerifySamplePlan | null;
  /** 集計のみ。作品情報・URL・キーは渡さない。 */
  readonly log?: (event: Readonly<Record<string, string | number | boolean | null>>) => void;
}

/** noop=アラームを触らない（実行中の別ハンドラーが後で設定する）。 */
export type AlarmPlan = { readonly kind: 'set'; readonly at: number } | { readonly kind: 'clear' } | { readonly kind: 'noop' };

// ---- 補助 ----

function nextJstMidnight(date: string): number {
  return Date.parse(`${date}T00:00:00+09:00`) + DAY_MS;
}

function getJob(tx: StoreTx, date: string, kind: JobKind): JobRecord | undefined {
  return tx.get(KEYS.job(date, kind)) as JobRecord | undefined;
}

function num(tx: StoreTx, key: string): number {
  const v = tx.get(key);
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function readCursor(tx: StoreTx, slot: SlotName): number {
  const v = tx.get(KEYS.cursor(slot)) as { nextPage?: unknown } | undefined;
  const p = v?.nextPage;
  return typeof p === 'number' && Number.isSafeInteger(p) && p >= 1 && p <= MAX_CURSOR_PAGE ? p : 1;
}

function jobLimit(kind: JobKind): number {
  return kind === 'normal' ? NORMAL_JOB_LIMIT : VERIFY_JOB_LIMIT;
}
/** 日次の種類別上限。通常は全ユーザー共通枠、検証は別枠。 */
function dailyKindLimit(kind: JobKind): number {
  return kind === 'normal' ? NORMAL_DAILY_LIMIT : VERIFY_JOB_LIMIT;
}
function retryLimit(kind: JobKind): number {
  return kind === 'normal' ? NORMAL_RETRY_LIMIT : VERIFY_RETRY_LIMIT;
}

function endJob(tx: StoreTx, job: JobRecord, status: JobStatus, reason: string | null, now: number): void {
  job.status = status;
  job.reason = reason;
  job.inflight = null;
  job.endedAt = now;
  tx.put(KEYS.job(job.date, job.kind), job);
  tx.delete(KEYS.work(job.date, job.kind)); // 終了時に作品情報を破棄
}

type Step = { readonly logical: string; readonly req: TmdbRequest } | { readonly done: true };

function nextNormalStep(w: NormalWork): Step {
  for (const mt of ['movie', 'tv'] as const) {
    if (providerList(w.providers[mt]) === null) return { logical: `providers:${mt}`, req: { kind: 'providers', mediaType: mt } };
  }
  for (const mt of ['movie', 'tv'] as const) {
    if (w.genres[mt] === null) return { logical: `genres:${mt}`, req: { kind: 'genres', mediaType: mt } };
  }
  if (!w.configDone) return { logical: 'configuration', req: { kind: 'configuration' } };
  for (const slot of SLOT_ORDER) {
    const s = w.slots[slot];
    if (s.next === null) continue;
    const mt = SLOT_MEDIA_TYPE[slot];
    const providerIds = providerList(w.providers[mt]) as number[];
    const base = { kind: 'discover', mediaType: mt, providerIds, page: s.next } as const;
    const req: TmdbRequest =
      slot === 'animeMovie' || slot === 'animeTv'
        ? { ...base, japaneseAnime: { animationGenreId: w.genres.movie as number } }
        : base;
    return { logical: `discover:${slot}:${s.next}`, req };
  }
  return { done: true };
}

function nextVerifyStep(w: VerifyWork, plan: VerifySamplePlan): Step {
  const req = plan.requests[w.index];
  return req === undefined ? { done: true } : { logical: `verify:${w.index}`, req };
}

// ---- 本体 ----

export class Coordinator {
  private readonly verifyPlan: VerifySamplePlan | null;
  /** このinstanceで本当に実行中の上流attempt id。送信直前に追加し、finallyで外す。 */
  private readonly liveAttempts = new Set<string>();
  /** このinstanceで本当に実行中のKV put（日付）。 */
  private readonly livePublishes = new Set<string>();

  constructor(private readonly deps: CoordinatorDeps) {
    const plan = deps.verifyPlan === undefined ? FIXED_VERIFY_SAMPLE_PLAN : deps.verifyPlan;
    if (plan !== null && (plan.requests.length < 1 || plan.requests.length > VERIFY_BASE_LIMIT)) {
      throw new RangeError(`verify plan must have 1..${VERIFY_BASE_LIMIT} requests`);
    }
    this.verifyPlan = plan;
  }

  private log(event: Record<string, string | number | boolean | null>): void {
    this.deps.log?.(event);
  }

  /** Cron（DO binding経由）から呼ぶ。当日の未作成ジョブを登録するだけで、上流は呼ばない。 */
  register(opts: { readonly allowVerify?: boolean } = {}): AlarmPlan {
    const allowVerify = opts.allowVerify !== false;
    const now = this.deps.now();
    const date = toJstDate(now);
    const { gate } = this.deps;
    this.deps.store.transaction((tx) => {
      this.sweep(tx, now);
      const last = tx.get(KEYS.lastRegisteredDate);
      if (typeof last === 'string' && date < last) return; // 過去日の再作成を禁止
      tx.put(KEYS.lastRegisteredDate, date);
      const notBefore = num(tx, KEYS.notBefore);
      const make = (kind: JobKind, status: JobStatus, reason: string | null): JobRecord => {
        const job: JobRecord = {
          kind,
          date,
          createdAt: now,
          expiresAt: Math.min(now + JOB_TTL_MS, nextJstMidnight(date)),
          status,
          reason,
          used: 0,
          retriesUsed: 0,
          inflight: null,
          nextStepAt: now,
          endedAt: status === 'active' ? null : now,
        };
        tx.put(KEYS.job(date, kind), job);
        this.log({ event: 'job_registered', kind, date, status, reason });
        return job;
      };
      const gateStatus = (): [JobStatus, string | null] => {
        if (!gate.enabled) return ['skipped', 'upstream_disabled'];
        if (now < notBefore) return ['skipped', 'not_before'];
        return ['active', null];
      };

      if (getJob(tx, date, 'normal') === undefined) {
        const [status, reason] = gateStatus();
        make('normal', status, reason);
        if (status === 'active') {
          const slots = {} as Record<SlotName, SlotWork>;
          for (const slot of SLOT_ORDER) {
            const start = readCursor(tx, slot);
            slots[slot] = { next: start, fetched: [], pages: [], nextCursor: start };
          }
          const work: NormalWork = {
            kind: 'normal',
            createdAt: now,
            retried: [],
            providers: { movie: null, tv: null },
            genres: { movie: null, tv: null },
            configDone: false,
            imageConfig: null,
            slots,
          };
          tx.put(KEYS.work(date, 'normal'), work);
        }
      }
      if (allowVerify && gate.verifyDate === date && getJob(tx, date, 'verify') === undefined) {
        let [status, reason] = gateStatus();
        if (status === 'active' && this.verifyPlan === null) {
          status = 'refused';
          reason = 'verify_sample_plan_not_fixed';
        }
        make('verify', status, reason);
        if (status === 'active') {
          const work: VerifyWork = { kind: 'verify', createdAt: now, retried: [], index: 0 };
          tx.put(KEYS.work(date, 'verify'), work);
        }
      }
    });
    return this.planAlarm(now);
  }

  /** alarmから呼ぶ。原則1回の上流HTTP試行（またはKV 1put）だけ進める。 */
  async onAlarm(): Promise<AlarmPlan> {
    const now = this.deps.now();
    const token = this.deps.instanceToken;

    const picked = this.deps.store.transaction((tx): JobRecord | 'busy' | null => {
      let busy = false;
      // 公開中: 生きたputが無いconsumedは結果不明として終了（再putしない）。
      for (const key of tx.keys('job:')) {
        const job = tx.get(key) as JobRecord;
        if (job.status !== 'publishing') continue;
        const pub = tx.get(KEYS.publish(job.date)) as PublishRecord | undefined;
        if (pub === undefined || pub.status !== 'consumed') {
          endJob(tx, job, 'failed', 'publish_state_inconsistent', now);
          continue;
        }
        const reason = this.unknownReason(pub.instanceToken, this.livePublishes.has(job.date), pub.consumedAt, now);
        if (reason === null) continue; // 実行中のputは触らない（他ジョブの処理は続ける）
        pub.status = 'unknown';
        tx.put(KEYS.publish(job.date), pub);
        endJob(tx, job, 'failed', `publish_${reason}`, now);
      }
      const notBefore = num(tx, KEYS.notBefore);
      const active: JobRecord[] = [];
      for (const key of tx.keys('job:')) {
        const job = tx.get(key) as JobRecord;
        if (job.status !== 'active') continue;
        if (job.inflight !== null) {
          const att = tx.get(KEYS.attempt(job.date, job.inflight)) as AttemptRecord | undefined;
          if (att !== undefined && att.status === 'consumed') {
            const reason = this.unknownReason(att.instanceToken, this.liveAttempts.has(att.id), att.consumedAt, now);
            if (reason === null) {
              busy = true; // 同じinstanceで実際に実行中のHTTPに来た重複通知。触らない。
              continue;
            }
            // 生きた実行が無い（再起動・結果記録の例外・期限超過）。結果不明として再送しない。
            att.status = 'unknown';
            tx.put(KEYS.attempt(job.date, att.id), att);
            endJob(tx, job, 'failed', `attempt_${reason}`, now);
            continue;
          }
          job.inflight = null;
        }
        if (toJstDate(now) !== job.date || now >= job.expiresAt) {
          endJob(tx, job, 'expired', 'job_expired', now);
          continue;
        }
        if (now < notBefore) {
          endJob(tx, job, 'rate_limited', 'not_before', now);
          continue;
        }
        active.push(job);
      }
      this.sweep(tx, now);
      if (busy) return 'busy';
      active.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'normal' ? -1 : 1));
      return active[0] ?? null;
    });
    if (picked === 'busy') return { kind: 'noop' };
    if (picked === null) return this.planAlarm(now);

    const job = picked;
    const lastSendAt = this.deps.store.transaction((tx) => num(tx, KEYS.lastSendAt));
    const readyAt = Math.max(lastSendAt + MIN_SEND_INTERVAL_MS, job.nextStepAt);
    if (now < readyAt) return { kind: 'set', at: readyAt };

    const work = this.deps.store.transaction((tx) => tx.get(KEYS.work(job.date, job.kind)) as Work | undefined);
    if (work === undefined) {
      this.deps.store.transaction((tx) => {
        const j = getJob(tx, job.date, job.kind);
        if (j?.status === 'active') endJob(tx, j, 'failed', 'work_missing', now);
      });
      return this.planAlarm(now);
    }
    let step: Step;
    if (work.kind === 'normal') step = nextNormalStep(work);
    else if (this.verifyPlan === null) {
      this.deps.store.transaction((tx) => {
        const j = getJob(tx, job.date, job.kind);
        if (j?.status === 'active') endJob(tx, j, 'refused', 'verify_sample_plan_not_fixed', now);
      });
      return this.planAlarm(now);
    } else step = nextVerifyStep(work, this.verifyPlan);

    if ('done' in step) {
      if (job.kind === 'normal') await this.publish(job.date);
      else {
        this.deps.store.transaction((tx) => {
          const j = getJob(tx, job.date, 'verify');
          // 標本出力は未実装。成功・検証済みとは記録しない。
          if (j?.status === 'active') endJob(tx, j, 'ran_unverified', 'sample_output_not_implemented', this.deps.now());
        });
      }
      return this.planAlarm(this.deps.now());
    }
    await this.attempt(job.date, job.kind, step.logical, step.req);
    return this.planAlarm(this.deps.now());
  }

  /** 1回の上流試行。consumed記録→（transaction外で）送信→結果記録。 */
  private async attempt(date: string, kind: JobKind, logical: string, req: TmdbRequest): Promise<void> {
    const { store, instanceToken } = this.deps;
    const consumedAt = this.deps.now();
    const attemptId = store.transaction((tx): string | null => {
      const job = getJob(tx, date, kind);
      if (job === undefined || job.status !== 'active' || job.inflight !== null) return null;
      // 送信直前の実日付・期限・待機・gate・予算を再確認する。
      if (toJstDate(consumedAt) !== date || consumedAt >= job.expiresAt) {
        endJob(tx, job, 'expired', 'job_expired', consumedAt);
        return null;
      }
      if (consumedAt < num(tx, KEYS.notBefore)) {
        endJob(tx, job, 'rate_limited', 'not_before', consumedAt);
        return null;
      }
      if (consumedAt < num(tx, KEYS.lastSendAt) + MIN_SEND_INTERVAL_MS || consumedAt < job.nextStepAt) return null;
      if (!this.deps.gate.enabled) {
        endJob(tx, job, 'skipped', 'upstream_disabled', consumedAt);
        return null;
      }
      const day = (tx.get(KEYS.day(date)) as DayRecord | undefined) ?? { date, total: 0, normal: 0, verify: 0 };
      if (job.used + 1 > jobLimit(kind)) {
        endJob(tx, job, 'failed', 'job_budget_exhausted', consumedAt);
        return null;
      }
      if (day.total + 1 > DAILY_LIMIT || day[kind] + 1 > dailyKindLimit(kind)) {
        endJob(tx, job, 'failed', 'daily_budget_exhausted', consumedAt);
        return null;
      }
      const id = this.deps.newId();
      if (tx.get(KEYS.attempt(date, id)) !== undefined) throw new Error('attempt id collision');
      const att: AttemptRecord = { id, jobKind: kind, date, logical, status: 'consumed', instanceToken, consumedAt, errorKind: null };
      tx.put(KEYS.attempt(date, id), att);
      day.total += 1;
      day[kind] += 1;
      tx.put(KEYS.day(date), day);
      job.used += 1;
      job.inflight = id;
      tx.put(KEYS.job(date, kind), job);
      tx.put(KEYS.lastSendAt, consumedAt);
      return id;
    });
    if (attemptId === null) return;

    // consumed確定と同じ同期区間で生存登録する（awaitを挟まない）。
    this.liveAttempts.add(attemptId);
    try {
      let result: UpstreamResult<unknown> | 'threw';
      try {
        result = await this.deps.createAdapter().execute(req);
      } catch {
        result = 'threw';
      }

      const after = this.deps.now();
      if (result !== 'threw' && !result.ok && result.error.kind === 'rate_limited') {
        // 429は日付・期限・job状態・attempt状態より先に、独立transactionで共有待機へ反映する。
        const retryAt = result.error.retryAt;
        store.transaction((tx) => this.applyRateLimit(tx, retryAt, after));
      }
      let oversized: number | null = null;
      store.transaction((tx) => {
        const att = tx.get(KEYS.attempt(date, attemptId)) as AttemptRecord | undefined;
        if (att === undefined || att.status !== 'consumed') return;
        att.status = result !== 'threw' && result.ok ? 'succeeded' : result === 'threw' ? 'unknown' : 'failed';
        att.errorKind = result === 'threw' ? 'threw' : result.ok ? null : result.error.kind;
        tx.put(KEYS.attempt(date, attemptId), att);
        const job = getJob(tx, date, kind);
        if (job === undefined) return;
        if (job.inflight === attemptId) job.inflight = null;
        tx.put(KEYS.job(date, kind), job);
        if (job.status !== 'active') return; // 既に終了：結果は破棄（予算は返さない）
        if (toJstDate(after) !== date || after >= job.expiresAt) {
          endJob(tx, job, 'expired', 'job_expired', after);
          return;
        }
        const work = tx.get(KEYS.work(date, kind)) as Work | undefined;
        if (work === undefined) {
          endJob(tx, job, 'failed', 'work_missing', after);
          return;
        }
        if (result === 'threw') {
          endJob(tx, job, 'failed', 'attempt_unknown', after);
          return;
        }
        if (!result.ok) {
          this.applyError(tx, job, work, logical, result.error.kind, result.error.retryAt, after);
          return;
        }
        const failure = work.kind === 'normal' ? this.applyNormal(work, logical, result.value, after) : this.applyVerify(work);
        if (failure !== null) {
          endJob(tx, job, 'failed', failure, after);
          return;
        }
        const bytes = utf8Bytes(JSON.stringify(work));
        if (bytes > MAX_WORK_STATE_BYTES) {
          // 当日失敗・途中状態削除（endJob）・予算返却なし。
          endJob(tx, job, 'failed', 'work_state_too_large', after);
          oversized = bytes;
          return;
        }
        tx.put(KEYS.work(date, kind), work);
      });
      // サイズ等の集計値だけを記録する（本文・作品情報は出さない）。
      if (oversized !== null) this.log({ event: 'work_state_too_large', date, kind, bytes: oversized, limit: MAX_WORK_STATE_BYTES });
    } finally {
      this.liveAttempts.delete(attemptId);
    }
  }

  /**
   * 同じtokenで実際に生きている実行がMAX_LIVE_EXECUTION_MS以内ならnull（触らない）。
   * それ以外は結果不明の理由。
   */
  private unknownReason(owner: string, live: boolean, consumedAt: number, now: number): string | null {
    if (owner !== this.deps.instanceToken) return 'unknown_after_restart';
    if (!live) return 'unknown_no_live_execution';
    if (now - consumedAt >= MAX_LIVE_EXECUTION_MS) return 'unknown_live_deadline';
    return null;
  }

  /** 429: 共有notBeforeを延長し、日付を問わず全activeジョブを停止する。 */
  private applyRateLimit(tx: StoreTx, retryAt: number | undefined, now: number): void {
    const at = typeof retryAt === 'number' && Number.isFinite(retryAt) ? retryAt : now + DAY_MS;
    tx.put(KEYS.notBefore, Math.max(num(tx, KEYS.notBefore), at));
    for (const key of tx.keys('job:')) {
      const j = tx.get(key) as JobRecord;
      if (j.status === 'active') endJob(tx, j, 'rate_limited', 'upstream_429', now);
    }
  }

  private applyError(
    tx: StoreTx,
    job: JobRecord,
    work: Work,
    logical: string,
    kind: string,
    retryAt: number | undefined,
    now: number,
  ): void {
    if (kind === 'rate_limited') {
      // 通常は直前の独立transactionで反映済み（ここではjobは既に非active）。冪等な保険。
      this.applyRateLimit(tx, retryAt, now);
      if (job.status === 'active') endJob(tx, job, 'rate_limited', 'upstream_429', now);
      return;
    }
    if (kind === 'server' || kind === 'network' || kind === 'timeout') {
      if (!work.retried.includes(logical) && job.retriesUsed < retryLimit(job.kind)) {
        work.retried.push(logical);
        job.retriesUsed += 1;
        job.nextStepAt = now + RETRY_DELAY_MS + Math.floor(Math.min(Math.max(this.deps.random(), 0), 0.999) * RETRY_JITTER_MS);
        tx.put(KEYS.job(job.date, job.kind), job);
        tx.put(KEYS.work(job.date, job.kind), work);
        return;
      }
      endJob(tx, job, 'failed', `retry_exhausted_${kind}`, now);
      return;
    }
    if (kind === 'client' && logical.startsWith('discover:')) {
      // 不明4xx：当日失敗。該当枠だけ翌日page1から回復する。
      const slot = logical.split(':')[1] as SlotName;
      tx.put(KEYS.cursor(slot), { nextPage: 1 });
    }
    endJob(tx, job, 'failed', `upstream_${kind}`, now);
  }

  /** 正常応答を作業状態へ反映。停止理由（文字列）またはnull。 */
  private applyNormal(w: NormalWork, logical: string, value: unknown, now: number): string | null {
    const [kind, a, b] = logical.split(':') as [string, string | undefined, string | undefined];
    if (kind === 'providers' && (a === 'movie' || a === 'tv')) {
      const r = resolveJpProviderIds(value as Parameters<typeof resolveJpProviderIds>[0]);
      if (!r.ok) return `jp_provider_${r.reason}_${a}`;
      w.providers[a] = [...r.ids];
      return null;
    }
    if (kind === 'genres' && (a === 'movie' || a === 'tv')) {
      const r = resolveAnimationGenreId(value as Parameters<typeof resolveAnimationGenreId>[0]);
      if (!r.ok) return `animation_genre_${r.reason}_${a}`;
      w.genres[a] = r.id;
      // builderは1つのAnimation IDしか受けない。movie/tvで違えば片方で分類せず当日停止。
      if (w.genres.movie !== null && w.genres.tv !== null && w.genres.movie !== w.genres.tv) {
        return 'animation_genre_mismatch';
      }
      return null;
    }
    if (kind === 'configuration') {
      w.imageConfig = toImageConfig(value as Parameters<typeof toImageConfig>[0], now);
      w.configDone = true;
      return null;
    }
    if (kind === 'discover' && a !== undefined && b !== undefined) {
      const slot = a as SlotName;
      const s = w.slots[slot];
      const page = value as DiscoverPage;
      const requested = Number(b);
      if (s === undefined || s.next !== requested || page.page !== requested || page.mediaType !== SLOT_MEDIA_TYPE[slot]) {
        return 'discover_state_mismatch';
      }
      s.fetched.push(requested);
      if (page.beyondLastPage) {
        // 正常200の範囲縮小/0件：枠を終え、翌日はpage1。
        s.next = null;
        s.nextCursor = 1;
        return null;
      }
      s.pages.push(page);
      const range = Math.min(page.totalPages, MAX_CURSOR_PAGE);
      const nn = requested >= range ? 1 : requested + 1;
      s.nextCursor = nn;
      s.next = s.fetched.length >= SLOT_PAGE_LIMIT[slot] || s.fetched.includes(nn) ? null : nn;
      return null;
    }
    return 'unknown_step';
  }

  private applyVerify(w: VerifyWork): string | null {
    // 標本結果は破棄する（出力手順は未実装）。
    w.index += 1;
    return null;
  }

  /** 全枠の検証後、公開準備transaction→KV 1put→結果記録。 */
  private async publish(date: string): Promise<void> {
    const { store, instanceToken } = this.deps;
    const snap = store.transaction((tx) => ({
      job: getJob(tx, date, 'normal'),
      work: tx.get(KEYS.work(date, 'normal')) as Work | undefined,
    }));
    const { job, work } = snap;
    if (job === undefined || job.status !== 'active' || job.kind !== 'normal' || work?.kind !== 'normal') return;
    const g = work.genres.movie;
    const movieProviders = providerList(work.providers.movie);
    const tvProviders = providerList(work.providers.tv);
    if (movieProviders === null || tvProviders === null || g === null || g !== work.genres.tv) {
      store.transaction((tx) => {
        const j = getJob(tx, date, 'normal');
        if (j?.status === 'active') endJob(tx, j, 'failed', 'publish_precondition', this.deps.now());
      });
      return;
    }
    const built = await buildCatalog({
      sourceFetchedAt: job.createdAt,
      publishPreparedAt: this.deps.now(),
      jobDateJst: date,
      providerIds: { movie: movieProviders, tv: tvProviders },
      animationGenreId: g,
      imageConfig: work.imageConfig,
      slots: SLOT_ORDER.map((slot) => ({ slot, pages: work.slots[slot].pages })),
    });
    const now = this.deps.now();
    const nextCursors = Object.fromEntries(SLOT_ORDER.map((s) => [s, work.slots[s].nextCursor])) as Record<SlotName, number>;
    const writeCursors = (tx: StoreTx) => {
      for (const s of SLOT_ORDER) tx.put(KEYS.cursor(s), { nextPage: nextCursors[s] });
    };
    if (!built.ok) {
      store.transaction((tx) => {
        const j = getJob(tx, date, 'normal');
        if (j?.status !== 'active') return;
        // 全体0件は旧版維持。ページは正常に検証済みなのでcursorは進める。
        if (built.reason === 'empty') writeCursors(tx);
        endJob(tx, j, 'failed', built.reason === 'empty' ? 'empty_kept_previous' : `build_${built.reason}`, now);
      });
      return;
    }
    const expiresAtMs = Date.parse(built.metadata.expiresAt);
    const expiration = Math.floor(expiresAtMs / 1000);
    const metaBytes = new TextEncoder().encode(JSON.stringify(built.metadata)).byteLength;
    const allowed = store.transaction((tx): boolean => {
      const j = getJob(tx, date, 'normal');
      if (j === undefined || j.status !== 'active' || j.kind !== 'normal') return false;
      if (toJstDate(now) !== date || now >= j.expiresAt) {
        endJob(tx, j, 'expired', 'job_expired_before_publish', now);
        return false;
      }
      if (!Number.isFinite(expiration) || expiration * 1000 - now < MIN_KV_EXPIRATION_REMAINING_MS || metaBytes > MAX_KV_METADATA_BYTES) {
        endJob(tx, j, 'failed', 'publish_limits', now);
        return false;
      }
      if (tx.get(KEYS.publish(date)) !== undefined) {
        endJob(tx, j, 'failed', 'publish_already_consumed', now);
        return false;
      }
      const pub: PublishRecord = { date, publishAttemptConsumed: true, status: 'consumed', instanceToken, consumedAt: now };
      tx.put(KEYS.publish(date), pub);
      writeCursors(tx); // publishAttemptConsumedと同じtransaction
      // refill用の種（作品情報は含まない）。期限はカタログのexpiresAtまで。
      const seed: RefillSeed = {
        version: built.catalog.version,
        animationGenreId: g,
        expiresAtMs,
        cursors: Object.fromEntries(
          SLOT_ORDER.map((s) => [s, { nextPage: nextCursors[s], done: nextCursors[s] <= 1 }]),
        ) as RefillSeed['cursors'],
      };
      tx.put(KEYS.refillSeed, seed);
      tx.delete(KEYS.refillState); // 新しい初回版で旧系列の累積を破棄
      j.status = 'publishing';
      tx.put(KEYS.job(date, 'normal'), j);
      tx.delete(KEYS.work(date, 'normal')); // 本文はこの実行のメモリーにだけ残る
      return true;
    });
    if (!allowed) return;

    this.livePublishes.add(date);
    let ok = false;
    try {
      try {
        await this.deps.kv.put(catalogKvKey(date), built.body, { expiration, metadata: built.metadata });
        ok = true;
      } catch {
        ok = false;
      }
      const done = this.deps.now();
      store.transaction((tx) => {
        const pub = tx.get(KEYS.publish(date)) as PublishRecord | undefined;
        if (pub === undefined || pub.status !== 'consumed' || pub.instanceToken !== instanceToken) return;
        pub.status = ok ? 'succeeded' : 'failed';
        tx.put(KEYS.publish(date), pub);
        const j = getJob(tx, date, 'normal');
        if (j?.status === 'publishing') endJob(tx, j, ok ? 'succeeded' : 'failed', ok ? null : 'kv_put_failed', done);
      });
    } finally {
      this.livePublishes.delete(date);
    }
    this.log({ event: 'publish', date, ok, items: built.catalog.items.length });
  }

  /** 72h超の途中状態・非activeジョブの残骸と、7日超の履歴を消す。cursor/notBefore/現日は残す。 */
  private sweep(tx: StoreTx, now: number): void {
    for (const key of tx.keys('work:')) {
      const [, date, kind] = key.split(':') as [string, string, JobKind];
      const job = getJob(tx, date, kind);
      const w = tx.get(key) as { createdAt?: unknown } | undefined;
      const created = typeof w?.createdAt === 'number' ? w.createdAt : -Infinity;
      if (job === undefined || job.status !== 'active' || now - created >= WORK_TTL_MS) tx.delete(key);
    }
    const today = toJstDate(now);
    const cutoff = toJstDate(now - HISTORY_DAYS * DAY_MS);
    for (const prefix of HISTORY_PREFIXES) {
      for (const key of tx.keys(prefix)) {
        const date = key.split(':')[1] ?? '';
        if (date < cutoff && date !== today) tx.delete(key);
      }
    }
    const nb = tx.get(KEYS.notBefore);
    if (typeof nb === 'number' && nb <= now - HISTORY_DAYS * DAY_MS) tx.delete(KEYS.notBefore);
  }

  private planAlarm(now: number): AlarmPlan {
    return this.deps.store.transaction((tx): AlarmPlan => {
      const lastSendAt = num(tx, KEYS.lastSendAt);
      let at = Infinity;
      for (const key of tx.keys('job:')) {
        const job = tx.get(key) as JobRecord;
        if (job.status !== 'active') continue;
        at = Math.min(at, Math.max(now, lastSendAt + MIN_SEND_INTERVAL_MS, job.nextStepAt));
      }
      for (const key of tx.keys('work:')) {
        const w = tx.get(key) as { createdAt?: unknown } | undefined;
        if (typeof w?.createdAt === 'number') at = Math.min(at, Math.max(now, w.createdAt + WORK_TTL_MS));
      }
      return Number.isFinite(at) ? { kind: 'set', at } : { kind: 'clear' };
    });
  }
}
