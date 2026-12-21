// T101: 長期作品DB 第2段階。短期カタログ（1000件/1MiB）満杯後も毎時Cronで未取得ページを開拓し、
// 長期DBにだけ作品を増やす。node:sqliteでDO SQLiteを模し、fake adapter・fake KVだけで試験（実通信なし）。
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { CRON_SLOT_MS, CloudRefill, MANUAL_RESERVE_NORMAL, cronDiscoverPages, type RefillState } from '../worker/cloud-refill';
import { KEYS, NORMAL_DAILY_LIMIT, createMemoryStore, type DayRecord, type RefillSeed } from '../worker/coordinator';
import { SqliteLibrary, type LibrarySql, type SqlValue } from '../worker/library';
import { MAX_SLOT_PAGE, type RefillCursors } from '../worker/refill';
import type { TmdbAdapter, TmdbRequest } from '../worker/tmdb-adapter';
import type { Catalog, Work } from '../src/domain/types';
import type { DiscoverPage } from '../worker/types';

const BASE = 'jp-2026-12-17-0123456789abcdef0123456789abcdef';
const T0 = Date.parse('2026-12-17T03:00:00Z'); // JST 12:00
const DAY_MS = 24 * 3600e3;
const EXP = T0 + 72 * 3600e3;
const D1 = '2026-12-17';
const D2 = '2026-12-18';
const TRAILER = 'abcdefghijk';

function work(id: number, extra: Partial<Work> = {}): Work {
  return {
    key: `movie:${id}`, id, mediaType: 'movie', title: `作品${id}`, overview: '', posterPath: null,
    year: 2020, genreIds: [18], isJapaneseAnime: false, voteAverage: 7.5, voteCount: 10, ...extra,
  };
}
function catalog(items: Work[]): Catalog {
  return {
    schemaVersion: 1, version: BASE, jobDateJst: D1, region: 'JP', language: 'ja-JP',
    providerIds: { movie: [8], tv: [8] },
    sourceFetchedAt: new Date(T0).toISOString(), publishPreparedAt: new Date(T0 + 1000).toISOString(),
    freshUntil: new Date(T0 + DAY_MS).toISOString(), expiresAt: new Date(EXP).toISOString(),
    imageConfig: null, items,
  };
}
const SEED_CURSORS: RefillCursors = {
  movie: { nextPage: 4, done: false }, tv: { nextPage: 4, done: false },
  animeMovie: { nextPage: 3, done: false }, animeTv: { nextPage: 3, done: false },
};
const SEED: RefillSeed = { version: BASE, animationGenreId: 16, expiresAtMs: EXP, cursors: SEED_CURSORS };

function setupDb() {
  const db = new DatabaseSync(':memory:');
  const sql: LibrarySql = {
    exec(query: string, ...bindings: SqlValue[]) {
      const st = db.prepare(query);
      if (/^\s*SELECT/i.test(query)) {
        const rows = st.all(...bindings) as Record<string, unknown>[];
        return { toArray: () => rows };
      }
      st.run(...bindings);
      return { toArray: () => [] };
    },
  };
  const transact = <T>(fn: () => T): T => {
    db.exec('BEGIN');
    try {
      const r = fn();
      db.exec('COMMIT');
      return r;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };
  const lib = new SqliteLibrary(sql, transact);
  const row = (key: string) =>
    db.prepare('SELECT seq, fetched_at, work, trailer, sole, sole_ms, checked_ms FROM library_works WHERE wkey = ?').get(key) as
      | { seq: number; fetched_at: string; work: string; trailer: string | null; sole: string | null; sole_ms: number | null; checked_ms: number | null }
      | undefined;
  const queue = () => (db.prepare('SELECT seq FROM library_enrich_queue ORDER BY seq DESC').all() as { seq: number }[]).map((r) => r.seq);
  return { lib, row, queue, db };
}

/** 枠ごとに重ならないID（既存カタログのmovie:1..1000とも重ならない）。 */
function discoverId(req: Extract<TmdbRequest, { kind: 'discover' }>, i: number): number {
  const slot = req.japaneseAnime ? (req.mediaType === 'movie' ? 3 : 4) : req.mediaType === 'movie' ? 1 : 2;
  return slot * 1_000_000 + req.page * 10 + i;
}

function setup(opts: {
  items: Work[];
  library?: boolean;
  totalPages?: number;
  now?: number;
  fail?: (n: number) => unknown;
  /** 1件目の結果IDを差し替える（既存作品の再発見）。 */
  rediscover?: number;
}) {
  const store = createMemoryStore();
  store.transaction((tx) => tx.put(KEYS.refillSeed, SEED));
  let clock = opts.now ?? T0 + 3600e3;
  const calls: Extract<TmdbRequest, { kind: 'discover' }>[] = [];
  const sentAt: number[] = [];
  const adapter: TmdbAdapter = {
    execute: (async (req: TmdbRequest) => {
      if (req.kind !== 'discover') throw new Error('unexpected');
      calls.push(req);
      sentAt.push(clock);
      clock += 1500;
      const f = opts.fail?.(calls.length);
      if (f) return f;
      const page: DiscoverPage = {
        mediaType: req.mediaType, page: req.page, totalPages: opts.totalPages ?? 1000, totalResults: 20000, beyondLastPage: false,
        results: [0, 1].map((i) => ({
          mediaType: req.mediaType,
          id: opts.rediscover !== undefined && calls.length === 1 && i === 0 ? opts.rediscover : discoverId(req, i),
          title: 't', originalTitle: null, overview: 'x', posterPath: '/p.jpg', date: '2020-01-01',
          genreIds: req.japaneseAnime ? [16] : [18], originCountries: req.japaneseAnime ? ['JP'] : ['US'],
          adult: false, voteAverage: 8, voteCount: 50,
        })),
      };
      return { ok: true, value: page };
    }) as TmdbAdapter['execute'],
  };
  const kvBody = JSON.stringify(catalog(opts.items));
  const kvMeta = { schemaVersion: 1, version: BASE, jobDateJst: D1, region: 'JP', sourceFetchedAt: catalog([]).sourceFetchedAt, freshUntil: catalog([]).freshUntil, expiresAt: catalog([]).expiresAt, byteLength: 10 };
  const puts: string[] = [];
  const db = opts.library === false ? null : setupDb();
  const r = new CloudRefill({
    store,
    now: () => clock,
    gate: { enabled: true, verifyDate: null },
    createAdapter: () => adapter,
    readBase: async () => kvBody,
    kvGetMetadata: async () => kvMeta,
    kvPut: async (_k, v) => {
      puts.push(v);
    },
    sleep: async (ms) => {
      clock += ms;
    },
    probeKv: async () => 'valid',
    ...(db !== null ? { library: db.lib } : {}),
  });
  const state = () => store.dump()[KEYS.refillState] as RefillState | undefined;
  const day = (d: string) => store.dump()[KEYS.day(d)] as DayRecord | undefined;
  const pages = () => calls.map((c) => `${c.japaneseAnime ? 'anime' : ''}${c.mediaType}:${c.page}`);
  const total = () => db!.lib.readPage(null, clock).total;
  return { store, r, calls, sentAt, puts, db, kvBody, state, day, pages, total, setClock: (t: number) => (clock = t) };
}

const FULL = Array.from({ length: 1000 }, (_, i) => work(i + 1));

describe('満杯後の毎時Cron（長期DBだけに保存）', () => {
  it('1000件到達後もDiscover最大2（movie/tv優先）を同じ予約で行い、DBにだけ保存（短期版・r番号・KVは維持、cursorだけ進む）', async () => {
    const s = setup({ items: FULL });
    const out = await s.r.scheduled();
    expect(out).toEqual({ kind: 'refill', reply: { status: 204 } });
    expect(s.pages()).toEqual(['movie:4', 'tv:4']);
    expect(s.day(D1)).toMatchObject({ normal: 2, total: 2 });
    expect(s.puts).toHaveLength(0);
    const st = s.state()!;
    expect(st.version).toBe(BASE);
    expect(st.body).toBe(s.kvBody);
    expect(st.cursors.movie).toEqual({ nextPage: 5, done: false });
    expect(s.store.dump()[KEYS.cursor('movie')]).toEqual({ nextPage: 5 });
    // 既存1000件（現在版の取り込み）＋新規4件
    expect(s.total()).toBe(1004);
    const fresh = s.db!.row(`movie:${discoverId({ kind: 'discover', mediaType: 'movie', providerIds: [8], page: 4 }, 0)}`)!;
    expect(fresh.fetched_at).toBe(new Date(s.sentAt[0]!).toISOString()); // 実取得時刻
  });

  it('2日目も前日のcursorから続け、同じページを再取得しない', async () => {
    const s = setup({ items: FULL });
    await s.r.scheduled();
    s.setClock(T0 + 2 * 3600e3);
    await s.r.scheduled();
    s.setClock(T0 + DAY_MS + 3600e3); // 翌JST日
    await s.r.scheduled();
    expect(s.pages()).toEqual(['movie:4', 'tv:4', 'movie:5', 'tv:5', 'movie:6', 'tv:6']);
    expect(new Set(s.pages()).size).toBe(6);
    expect(s.day(D2)).toMatchObject({ normal: 2 });
    expect(s.total()).toBe(1000 + 12);
    expect(s.state()!.version).toBe(BASE);
    expect(s.puts).toHaveLength(0);
  });

  it('cursorは25/100で巻き戻さずmin(500, totalPages)まで進み、末尾後は呼ばない（次系列でpage1）', async () => {
    expect(MAX_SLOT_PAGE).toBe(500);
    const s = setup({ items: FULL });
    const only = (movie: number): RefillCursors => ({
      movie: { nextPage: movie, done: false }, tv: { nextPage: 1, done: true },
      animeMovie: { nextPage: 1, done: true }, animeTv: { nextPage: 1, done: true },
    });
    s.store.transaction((tx) => tx.put(KEYS.refillState, { version: BASE, body: s.kvBody, animationGenreId: 16, expiresAtMs: EXP, cursors: only(120) } satisfies RefillState));
    await s.r.scheduled();
    expect(s.pages()).toEqual(['movie:120', 'movie:121']);
    expect(s.store.dump()[KEYS.cursor('movie')]).toEqual({ nextPage: 122 }); // 初回ジョブへ引き継ぐ

    s.store.transaction((tx) => tx.put(KEYS.refillState, { ...s.state()!, cursors: only(499) }));
    s.setClock(T0 + 2 * 3600e3);
    await s.r.scheduled();
    expect(s.pages().slice(2)).toEqual(['movie:499', 'movie:500']);
    expect(s.state()!.cursors.movie.done).toBe(true);
    expect(s.store.dump()[KEYS.cursor('movie')]).toEqual({ nextPage: 1 });
    s.setClock(T0 + 3 * 3600e3);
    expect(await s.r.scheduled()).toEqual({ kind: 'refill', reply: { status: 204 } });
    expect(s.calls).toHaveLength(4); // 全枠終端後は上流0（無駄な再走なし）

    const small = setup({ items: FULL, totalPages: 60 });
    small.store.transaction((tx) => tx.put(KEYS.refillState, { version: BASE, body: small.kvBody, animationGenreId: 16, expiresAtMs: EXP, cursors: only(59) } satisfies RefillState));
    await small.r.scheduled();
    expect(small.pages()).toEqual(['movie:59', 'movie:60']);
    expect(small.state()!.cursors.movie.done).toBe(true);
  });

  it('movie/tvの片方が終端なら残りの一般枠とアニメ枠を進め、両方終端ならアニメだけを回収する', async () => {
    const s = setup({ items: FULL });
    const cur = (movieDone: boolean, tvDone: boolean): RefillCursors => ({
      movie: { nextPage: 9, done: movieDone }, tv: { nextPage: 9, done: tvDone },
      animeMovie: { nextPage: 3, done: false }, animeTv: { nextPage: 3, done: false },
    });
    s.store.transaction((tx) => tx.put(KEYS.refillState, { version: BASE, body: s.kvBody, animationGenreId: 16, expiresAtMs: EXP, cursors: cur(true, false) } satisfies RefillState));
    await s.r.scheduled();
    expect(s.pages()).toEqual(['tv:9', 'animemovie:3']);
    s.store.transaction((tx) => tx.put(KEYS.refillState, { ...s.state()!, cursors: cur(true, true) }));
    s.setClock(T0 + 2 * 3600e3);
    expect(await s.r.scheduled()).toEqual({ kind: 'refill', reply: { status: 204 } });
    expect(s.pages().slice(2)).toEqual(['animemovie:3', 'animetv:3']);
  });

  it('手動補充は従来通り満杯なら上流0で204（DB開拓はCron限定）', async () => {
    const s = setup({ items: FULL });
    expect(await s.r.handle(BASE, 'all')).toEqual({ status: 204 });
    expect(await s.r.handle(BASE, 'movie', 28)).toEqual({ status: 204 });
    expect(s.calls).toHaveLength(0);
    expect(s.day(D1)).toBeUndefined();
  });

  it('長期DBが無ければ従来通りcatalog_fullでskip', async () => {
    const s = setup({ items: FULL, library: false });
    expect(await s.r.scheduled()).toEqual({ kind: 'skip', reason: 'catalog_full' });
    expect(s.calls).toHaveLength(0);
  });

  it('通常90枠（日中は手動分3を残す）・429・最短間隔を守る', async () => {
    const b = setup({ items: FULL });
    b.store.transaction((tx) => tx.put(KEYS.day(D1), { date: D1, total: NORMAL_DAILY_LIMIT - MANUAL_RESERVE_NORMAL, normal: NORMAL_DAILY_LIMIT - MANUAL_RESERVE_NORMAL, verify: 0 }));
    expect(await b.r.scheduled()).toEqual({ kind: 'skip', reason: 'budget' });
    expect(b.calls).toHaveLength(0);

    const r = setup({ items: FULL, fail: () => ({ ok: false, error: { kind: 'rate_limited', retryAt: T0 + 7200e3 } }) });
    const out = await r.r.scheduled();
    expect(out.kind === 'refill' && out.reply.status).toBe(429);
    expect(r.calls).toHaveLength(1);
    expect(r.store.dump()[KEYS.notBefore]).toBe(T0 + 7200e3);
    expect(await r.r.scheduled()).toEqual({ kind: 'skip', reason: 'rate_limited' });
    expect(r.calls).toHaveLength(1);
    expect(r.state()?.version ?? BASE).toBe(BASE);

    const p = setup({ items: FULL });
    await p.r.scheduled();
    for (let i = 1; i < p.sentAt.length; i++) expect(p.sentAt[i]! - p.sentAt[i - 1]!).toBeGreaterThanOrEqual(1000);
  });

  it('既存作品の再発見は実取得時刻へ更新し、保存済みの予告IDを保つ。読み直しでは延長しない', async () => {
    const items = FULL.map((w) => (w.id === 7 ? { ...w, youtubeTrailerId: TRAILER } : w));
    const s = setup({ items, rediscover: 7 });
    await s.r.scheduled();
    const r7 = s.db!.row('movie:7')!;
    expect(r7.fetched_at).toBe(new Date(s.sentAt[0]!).toISOString());
    expect(r7.trailer).toBe(TRAILER);    // 実取得の無い作品は元カタログの取得時刻のまま（推測で延長しない）
    expect(s.db!.row('movie:8')!.fetched_at).toBe(new Date(T0).toISOString());
    s.setClock(T0 + 10 * DAY_MS);
    s.db!.lib.syncCatalog(catalog(items), T0 + 10 * DAY_MS);
    expect(s.db!.row('movie:8')!.fetched_at).toBe(new Date(T0).toISOString());
  });
});

describe('T112: 未確認件数によるCronの新規取得と詳細確認の自動配分', () => {
  /** 1時間の先頭の枠（4でも12でも割り切れる）。 */
  const S0 = Math.ceil((T0 + 3600e3) / CRON_SLOT_MS / 12) * 12;
  const at = (slot: number) => slot * CRON_SLOT_MS;
  type Setup = ReturnType<typeof setup>;
  const setQueue = (s: Setup, n: number) => {
    s.db!.db.exec('DELETE FROM library_enrich_queue');
    s.db!.db
      .prepare('WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 1000) INSERT INTO library_enrich_queue (seq, fails) SELECT 100000 + i, 0 FROM c WHERE i <= ?')
      .run(n);
  };
  /** 取り込み済み（以後の同期で件数が変わらない）の満杯カタログ。 */
  const ready = (cursors: Partial<RefillCursors> = {}) => {
    const s = setup({ items: FULL });
    s.db!.lib.syncCatalog(catalog(FULL), T0 + 3600e3);
    s.store.transaction((tx) =>
      tx.put(KEYS.refillState, { version: BASE, body: s.kvBody, animationGenreId: 16, expiresAtMs: EXP, cursors: { ...SEED_CURSORS, ...cursors } } satisfies RefillState),
    );
    return s;
  };
  const runSlot = async (s: Setup, slot: number, pending: number) => {
    setQueue(s, pending);
    s.setClock(at(slot) + 1000);
    const before = s.calls.length;
    await s.r.scheduled(at(slot));
    return s.pages().slice(before);
  };

  it('境界値: 20/21・100/101・500/501、件数不明・不正は1', () => {
    const plan = (n: number | null) => [0, 1, 2, 3, 4, 5, 6, 7].map((i) => cronDiscoverPages(n, S0 + i));
    for (const n of [0, 20]) expect(plan(n)).toEqual([2, 2, 2, 2, 2, 2, 2, 2]);
    for (const n of [21, 100]) expect(plan(n)).toEqual([2, 1, 2, 1, 2, 1, 2, 1]);
    for (const n of [101, 500]) expect(plan(n)).toEqual([2, 1, 1, 1, 2, 1, 1, 1]);
    for (const n of [501, 9999, null, NaN, -1, 1.5]) expect(plan(n)).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
    expect(cronDiscoverPages(0, NaN)).toBe(1);
  });

  it('pendingCount: 上限で打ち切り、不正なcapは例外', () => {
    const s = ready();
    for (const [n, want] of [[0, 0], [500, 500], [501, 501], [900, 501]] as const) {
      setQueue(s, n);
      expect(s.db!.lib.pendingCount(501)).toBe(want);
    }
    expect(() => s.db!.lib.pendingCount(0)).toThrow();
  });

  it('実キューの件数と枠番号でDiscover回数が決まる（予約も同数）', async () => {
    const cases = [[20, [2, 2, 2, 2]], [21, [2, 1, 2, 1]], [100, [2, 1, 2, 1]], [101, [2, 1, 1, 1]], [500, [2, 1, 1, 1]], [501, [1, 1, 1, 1]]] as const;
    for (const [n, want] of cases) {
      const s = ready();
      const got: number[] = [];
      for (let i = 0; i < 4; i++) got.push((await runSlot(s, S0 + i, n)).length);
      expect(got, `pending=${n}`).toEqual(want);
      expect(s.day(D1)!.normal).toBe(s.calls.length);
    }
  });

  it('件数の取得に失敗・未対応なら1ページで続ける', async () => {
    const boom = () => {
      throw new Error('sql');
    };
    for (const broken of [boom, undefined, () => NaN]) {
      const s = ready();
      Object.defineProperty(s.db!.lib, 'pendingCount', { value: broken });
      expect(await runSlot(s, S0, 0)).toHaveLength(1);
    }
  });

  it('手動取得は従来の最大3回のままで、件数を数えない', async () => {
    const s = setup({ items: FULL.slice(0, 900) });
    let counted = 0;
    Object.defineProperty(s.db!.lib, 'pendingCount', { value: () => ++counted });
    expect((await s.r.handle(BASE, 'all')).status).toBe(200);
    expect(s.pages()).toEqual(['movie:4', 'tv:4', 'animemovie:3']);
    expect(counted).toBe(0);
  });

  it('公平性: 1ページの枠が続いても映画とTVを交互に進め、遅れている方を優先する', async () => {
    const s = ready();
    for (let i = 0; i < 6; i++) await runSlot(s, S0 + i, 501);
    const movies = s.calls.filter((c) => c.mediaType === 'movie').length;
    expect([movies, s.calls.length - movies]).toEqual([3, 3]);
    expect(new Set(s.pages()).size).toBe(6);

    const lag = ready({ movie: { nextPage: 9, done: false }, tv: { nextPage: 7, done: false } });
    expect(await runSlot(lag, S0, 501)).toEqual(['tv:7']);
    expect(await runSlot(lag, S0 + 1, 501)).toEqual(['tv:8']);
    expect((await runSlot(lag, S0 + 4, 20)).sort()).toEqual(['movie:9', 'tv:9']); // 2ページなら両方
  });

  it('公平性: 毎時の公開枠（UTC分35）が映画かTVの片方に固定されない', async () => {
    const s = ready();
    const media: string[] = [];
    for (let i = 0; i < 48; i++) {
      const got = await runSlot(s, S0 + i, 501);
      if (i % 12 === 7) media.push(got[0]!.split(':')[0]!);
    }
    expect(media.sort()).toEqual(['movie', 'movie', 'tv', 'tv']);
  });

  it('片方が終端: 1ページの枠でも残りの一般枠とアニメ枠の両方が進む（どの配分でも停滞しない）', async () => {
    for (const n of [21, 101, 501]) {
      const s = ready({ movie: { nextPage: 9, done: true }, tv: { nextPage: 200, done: false } });
      for (let i = 0; i < 16; i++) await runSlot(s, S0 + i, n);
      const count = (p: string) => s.pages().filter((x) => x.startsWith(p)).length;
      expect(count('movie:')).toBe(0);
      expect(count('tv:')).toBeGreaterThanOrEqual(8);
      expect(count('animemovie:')).toBeGreaterThanOrEqual(4);
      expect(count('animetv:')).toBeGreaterThanOrEqual(4);
      expect(new Set(s.pages()).size).toBe(s.calls.length);
    }
    const two = ready({ tv: { nextPage: 9, done: true } });
    expect(await runSlot(two, S0, 20)).toEqual(['movie:4', 'animemovie:3']);
    const none = ready({ movie: { nextPage: 9, done: true }, tv: { nextPage: 9, done: true } });
    expect(await runSlot(none, S0, 501)).toEqual(['animemovie:3']);
    expect(await runSlot(none, S0 + 1, 501)).toEqual(['animetv:3']);
  });
});

describe('通常補充でも1000件/1MiBの切捨て前に長期DBへ保存', () => {
  it('999件の版: 短期版には1件だけ足し、取得した6件はすべてDBへ', async () => {
    const s = setup({ items: FULL.slice(0, 999) });
    const out = await s.r.handle(BASE, 'all');
    expect(out.status).toBe(200);
    expect((JSON.parse(out.body!) as Catalog).items).toHaveLength(1000);
    expect(s.calls).toHaveLength(3);
    // DBには新規6件（現在版の取り込み前でも漏れない）
    const keys = s.calls.flatMap((c) => [0, 1].map((i) => `${c.mediaType}:${discoverId(c, i)}`));
    for (const k of keys) expect(s.db!.row(k)).toBeDefined();
    // 次のCronでは満杯としてDBだけを増やす（同じページは呼ばない）
    s.setClock(T0 + 2 * 3600e3);
    const next = await s.r.scheduled();
    expect(next).toEqual({ kind: 'refill', reply: { status: 204 } });
    expect(s.pages()).toEqual(['movie:4', 'tv:4', 'animemovie:3', 'movie:5', 'tv:5']);
    expect(s.total()).toBe(999 + 10);
  });
});
