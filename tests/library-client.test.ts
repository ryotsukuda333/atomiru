import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import {
  LIBRARY_LOAD_THRESHOLD,
  LIBRARY_MAX_AUTO_PAGES,
  LIBRARY_RETENTION_MS,
  LibraryFeed,
  fetchLibraryPage,
  parseLibraryPage,
  type FetchPort,
} from '../src/catalog-client/index';
import { HOUR_MS, type Catalog, type WorkKey } from '../src/domain/index';
import { openMiruStorage } from '../src/storage/index';
import appSource from '../src/ui/app.ts?raw';
import infoSource from '../src/ui/info.ts?raw';

const NOW = Date.parse('2026-12-20T03:00:00Z');
const iso = (ms: number): string => new Date(ms).toISOString();

function context(over: Partial<Catalog> = {}): Catalog {
  return {
    schemaVersion: 1,
    version: '2026-12-20',
    jobDateJst: '2026-12-20',
    region: 'JP',
    language: 'ja-JP',
    providerIds: { movie: [8], tv: [8] },
    sourceFetchedAt: iso(NOW - HOUR_MS),
    publishPreparedAt: iso(NOW - HOUR_MS),
    freshUntil: iso(NOW + 20 * HOUR_MS),
    expiresAt: iso(NOW + 70 * HOUR_MS),
    imageConfig: null,
    items: [],
    ...over,
  };
}

function work(id: number, mediaType: 'movie' | 'tv' = 'movie', extra: Record<string, unknown> = {}) {
  return {
    key: `${mediaType}:${id}`,
    id,
    mediaType,
    title: `作品${id}`,
    overview: '',
    posterPath: null,
    year: 2020,
    genreIds: [18],
    isJapaneseAnime: false,
    ...extra,
  };
}

const entry = (id: number, at = iso(NOW - HOUR_MS), mediaType: 'movie' | 'tv' = 'movie', extra: Record<string, unknown> = {}) => ({
  work: work(id, mediaType, extra),
  sourceFetchedAt: at,
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** URLごとの応答表。呼ばれたURLを記録する。 */
function server(routes: Record<string, () => Response>): { fetch: FetchPort; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push(url);
      expect(init.redirect).toBe('error');
      expect(init.method).toBe('GET');
      const r = routes[url];
      return r ? r() : new Response('not found', { status: 404 });
    },
  };
}

describe('parseLibraryPage', () => {
  it('作品を検証し、movie/tvを区別、重複・期限外・未来・不正を落とす', () => {
    const page = parseLibraryPage(
      {
        context: context(),
        total: 5000,
        items: [
          entry(1),
          entry(1, undefined, 'tv'),
          entry(1),
          entry(2, iso(NOW - LIBRARY_RETENTION_MS - 1)),
          entry(3, iso(NOW + HOUR_MS)),
          { work: { ...work(4), key: 'movie:5' }, sourceFetchedAt: iso(NOW) },
          { work: work(6), sourceFetchedAt: 'x' },
        ],
        nextBefore: 10,
      },
      null,
      NOW,
    );
    expect(page?.items.map((e) => e.work.key)).toEqual(['movie:1', 'tv:1']);
    expect(page?.total).toBe(5000);
    expect(page?.context?.version).toBe('2026-12-20');
  });

  it('72時間より古い作品の単社タグは表示しない', () => {
    const page = parseLibraryPage(
      {
        total: 2,
        items: [
          entry(1, iso(NOW - HOUR_MS), 'movie', { soleJpService: 'netflix' }),
          entry(2, iso(NOW - 80 * HOUR_MS), 'movie', { soleJpService: 'netflix' }),
        ],
        nextBefore: null,
      },
      5,
      NOW,
    );
    expect(page?.items[0]?.work.soleJpService).toBe('netflix');
    expect(page?.items[1]?.work.soleJpService).toBeUndefined();
  });

  it('カーソルは降順のみ。形の不正・100件超はnull。2ページ目以降のcontextは使わない', () => {
    expect(parseLibraryPage({ total: 1, items: [], nextBefore: 5 }, 5, NOW)).toBeNull();
    expect(parseLibraryPage({ total: 1, items: [], nextBefore: 9 }, 5, NOW)).toBeNull();
    expect(parseLibraryPage({ total: 1, items: [], nextBefore: 1.5 }, null, NOW)).toBeNull();
    expect(parseLibraryPage({ total: -1, items: [], nextBefore: null }, null, NOW)).toBeNull();
    expect(parseLibraryPage({ total: 1, items: Array.from({ length: 101 }, (_, i) => entry(i + 1)), nextBefore: null }, null, NOW)).toBeNull();
    expect(parseLibraryPage([], null, NOW)).toBeNull();
    // ランダム巡回: 初回は100件まで、続き（start&before）は500件まで。
    const S = 1;
    const many = (n: number) => ({ total: n, items: Array.from({ length: n }, (_, i) => entry(i + 1)), nextBefore: null });
    expect(parseLibraryPage(many(101), null, NOW, S)).toBeNull();
    expect(parseLibraryPage(many(500), 2 ** 52, NOW, S)?.items).toHaveLength(500);
    expect(parseLibraryPage(many(501), 2 ** 52, NOW, S)).toBeNull();
    expect(parseLibraryPage(many(101), 50, NOW)).toBeNull(); // 連番順の続きは100件のまま
    // キャッシュ経由の古い応答でも端末時刻で保持期限外の作品は落とす。
    expect(parseLibraryPage({ total: 2, items: [entry(1), entry(2, iso(NOW - LIBRARY_RETENTION_MS))], nextBefore: null }, 9, NOW, S)?.items).toHaveLength(1);
    expect(parseLibraryPage({ context: context(), total: 1, items: [], nextBefore: 3 }, 5, NOW)?.context).toBeNull();
    // contextにitemsがあるものは不正（null）として扱う。
    expect(parseLibraryPage({ context: context({ items: [work(1)] as never }), total: 1, items: [], nextBefore: null }, null, NOW)?.context).toBeNull();
  });
});

describe('fetchLibraryPage', () => {
  it('初回は/api/library、次は?before=数字', async () => {
    const s = server({
      '/api/library': () => json({ context: context(), total: 1, items: [entry(1)], nextBefore: 7 }),
      '/api/library?before=7': () => json({ total: 1, items: [], nextBefore: null }),
    });
    expect((await fetchLibraryPage({ fetch: s.fetch, before: null, now: NOW })).kind).toBe('ok');
    expect((await fetchLibraryPage({ fetch: s.fetch, before: 7, now: NOW })).kind).toBe('ok');
    expect(s.calls).toEqual(['/api/library', '/api/library?before=7']);
  });

  it('リダイレクト・404・HTML・1MiB超・timeoutはerror', async () => {
    const big = 'x'.repeat(1024 * 1024 + 10);
    const cases: Array<[() => Promise<Response>, string]> = [
      [async () => new Response(null, { status: 302, headers: { Location: '/x' } }), 'redirect'],
      [async () => new Response('nf', { status: 404 }), 'http-status'],
      [async () => new Response('<html></html>', { status: 200 }), 'invalid-json'],
      [async () => new Response(big, { status: 200 }), 'too-large'],
      [() => new Promise<Response>(() => {}), 'timeout'],
    ];
    for (const [res, reason] of cases) {
      const r = await fetchLibraryPage({ fetch: res, before: null, now: NOW, timeoutMs: 20 });
      expect(r).toMatchObject({ kind: 'error', reason });
    }
  });
});

describe('LibraryFeed', () => {
  const S = 1 + 3 * 2 ** 47;
  const P = `/api/library?start=${S}`;
  const startKey = (): number => S;
  const seq = (): (() => number) => {
    let i = 0;
    return () => ((i++ * 0.37) % 1);
  };

  it('context無し・初回空・期限切れcontext・失敗はfallback', async () => {
    const mk = (body: unknown) => server({ [P]: () => json(body) }).fetch;
    const deps = (body: unknown) => ({ fetch: mk(body), now: () => NOW, startKey });
    expect(await LibraryFeed.start(deps({ total: 1, items: [entry(1)], nextBefore: null }), new Set())).toEqual({ kind: 'fallback', reason: 'no-context' });
    expect(await LibraryFeed.start(deps({ context: null, total: 1, items: [entry(1)], nextBefore: null }), new Set())).toEqual({ kind: 'fallback', reason: 'no-context' });
    expect(await LibraryFeed.start(deps({ context: context(), total: 0, items: [], nextBefore: null }), new Set())).toEqual({ kind: 'fallback', reason: 'empty' });
    // 取得から72時間を過ぎたcontext（端末時刻が進んだ場合）は使わない。作品は保持期間内。
    expect(
      await LibraryFeed.start(
        { fetch: mk({ context: context(), total: 1, items: [entry(1)], nextBefore: null }), now: () => NOW + 80 * HOUR_MS, startKey },
        new Set(),
      ),
    ).toEqual({ kind: 'fallback', reason: 'expired' });
    expect(await LibraryFeed.start({ fetch: server({}).fetch, now: () => NOW }, new Set())).toEqual({ kind: 'fallback', reason: 'fetch' });
  });

  it('ページごとにシャッフルして未判断だけを末尾に足し、既存の順番を変えない。同じカーソルは再要求しない', async () => {
    const s = server({
      [P]: () => json({ context: context(), total: 300, items: [1, 2, 3, 4, 5].map((i) => entry(i)), nextBefore: 50 }),
      [`${P}&before=50`]: () => json({ total: 300, items: [3, 6, 7, 8].map((i) => entry(i)).concat([entry(6, undefined, 'tv')]), nextBefore: 10 }),
      [`${P}&before=10`]: () => json({ total: 300, items: [entry(9)], nextBefore: null }),
    });
    const r = await LibraryFeed.start({ fetch: s.fetch, now: () => NOW, random: seq(), startKey }, new Set<WorkKey>(['movie:2']));
    if (r.kind !== 'ok') throw new Error('fallback');
    const feed = r.feed;
    const first = [...feed.keys];
    expect(new Set(first)).toEqual(new Set(['movie:1', 'movie:3', 'movie:4', 'movie:5']));
    expect(feed.catalog().version).toBe('2026-12-20');
    expect(feed.order().keys).toEqual(first);
    // 判断済みのmovie:7は足さない。movie:3は重複。tv:6は別作品。
    expect(await feed.loadMore(new Set<WorkKey>(['movie:7']))).toBe('added');
    expect(feed.keys.slice(0, first.length)).toEqual(first);
    expect(new Set(feed.keys.slice(first.length))).toEqual(new Set(['movie:6', 'movie:8', 'tv:6']));
    expect(await feed.loadMore(new Set())).toBe('added');
    expect(feed.nextBefore).toBeNull();
    expect(await feed.loadMore(new Set())).toBe('end');
    expect(s.calls).toEqual([P, `${P}&before=50`, `${P}&before=10`]);
    expect(feed.entry('movie:9')?.sourceFetchedAt).toBe(iso(NOW - HOUR_MS));
  });

  it('同時要求は1つ。自動読込は連続上限で止まり、手動で続けられる。失敗後は自動で再試行しない', async () => {
    let n = 100;
    let fail = false;
    const calls: string[] = [];
    const fetch: FetchPort = async (url) => {
      calls.push(url);
      if (url === P) return json({ context: context(), total: 9999, items: [entry(1)], nextBefore: n });
      if (fail) return new Response('x', { status: 503 });
      n -= 1;
      return json({ total: 9999, items: [], nextBefore: n });
    };
    const r = await LibraryFeed.start({ fetch, now: () => NOW, startKey }, new Set());
    if (r.kind !== 'ok') throw new Error('fallback');
    const feed = r.feed;
    const a = feed.loadMore(new Set());
    expect(await feed.loadMore(new Set())).toBe('busy');
    expect(await a).toBe('none');
    for (let i = 1; i < LIBRARY_MAX_AUTO_PAGES; i++) {
      expect(feed.shouldAutoLoad(0)).toBe(true);
      await feed.loadMore(new Set());
    }
    expect(feed.shouldAutoLoad(0)).toBe(false);
    expect(feed.needsManualContinue(0)).toBe(true);
    expect(feed.needsManualContinue(LIBRARY_LOAD_THRESHOLD + 1)).toBe(false);
    feed.noteUserProgress();
    expect(feed.shouldAutoLoad(LIBRARY_LOAD_THRESHOLD)).toBe(true);
    expect(feed.shouldAutoLoad(LIBRARY_LOAD_THRESHOLD + 1)).toBe(false);
    fail = true;
    expect(await feed.loadMore(new Set())).toBe('error');
    expect(feed.shouldAutoLoad(0)).toBe(false);
    expect(feed.needsManualContinue(0)).toBe(true);
    fail = false;
    expect(await feed.loadMore(new Set(), true)).toBe('none');
    expect(calls.filter((u) => u === P)).toHaveLength(1);
    expect(calls.every((u) => u.startsWith(P))).toBe(true);
  });

  it('loadedAtはページ読込に成功した端末時刻だけを保持する（失敗・context・作品の取得日時では変えない）', async () => {
    let clock = NOW;
    let fail = false;
    const fetch: FetchPort = async (url) => {
      // contextは26時間前の短期一覧、作品は10日前の取得。
      const old = {
        version: '2026-12-19',
        jobDateJst: '2026-12-19',
        sourceFetchedAt: iso(NOW - 26 * HOUR_MS),
        publishPreparedAt: iso(NOW - 26 * HOUR_MS),
        freshUntil: iso(NOW - 2 * HOUR_MS),
        expiresAt: iso(NOW + 46 * HOUR_MS),
      };
      if (url === P) return json({ context: context(old), total: 9999, items: [entry(1, iso(NOW - 240 * HOUR_MS))], nextBefore: 90 });
      if (fail) return new Response('x', { status: 503 });
      return json({ total: 9999, items: [entry(2, iso(NOW - 240 * HOUR_MS))], nextBefore: 80 });
    };
    const r = await LibraryFeed.start({ fetch, now: () => clock, startKey }, new Set());
    if (r.kind !== 'ok') throw new Error('fallback');
    const feed = r.feed;
    expect(feed.loadedAt).toBe(iso(NOW));
    expect(feed.loadedAt).not.toBe(feed.context.sourceFetchedAt);
    clock = NOW + 3 * HOUR_MS;
    fail = true;
    expect(await feed.loadMore(new Set())).toBe('error');
    expect(feed.loadedAt, '失敗では更新しない').toBe(iso(NOW));
    fail = false;
    clock = NOW + 4 * HOUR_MS;
    expect(await feed.loadMore(new Set(), true)).toBe('added');
    expect(feed.loadedAt).toBe(iso(NOW + 4 * HOUR_MS));
  });

  it('既定の開始点は起動ごとの乱数で32種類（1+k*2^47）のどれか。URLにはstartとbefore以外を付けない', async () => {
    const calls: string[] = [];
    const fetch: FetchPort = async (url) => {
      calls.push(url);
      return json({ context: context(), total: 1, items: [entry(1)], nextBefore: null });
    };
    for (let i = 0; i < 40; i++) await LibraryFeed.start({ fetch, now: () => NOW }, new Set());
    const starts = calls.map((u) => /^\/api\/library\?start=([1-9][0-9]*)$/.exec(u)?.[1]).map(Number);
    expect(starts.every((v) => Number.isSafeInteger(v) && Number.isInteger((v - 1) / 2 ** 47) && (v - 1) / 2 ** 47 < 32)).toBe(true);
    expect(new Set(starts).size).toBeGreaterThan(1);
    // 不正な開始点（試験用差替え）は既定の32種類へ置き換える。
    calls.length = 0;
    await LibraryFeed.start({ fetch, now: () => NOW, startKey: () => 42 }, new Set());
    expect(Number.isInteger((Number(/start=(\d+)/.exec(calls[0]!)![1]) - 1) / 2 ** 47)).toBe(true);
  });

  it('ランダム巡回のnextBeforeは2^52+start未満だけ受け付ける', () => {
    expect(parseLibraryPage({ total: 1, items: [], nextBefore: 2 ** 52 + S }, null, NOW, S)).toBeNull();
    expect(parseLibraryPage({ total: 1, items: [], nextBefore: 2 ** 52 + S - 1 }, null, NOW, S)?.nextBefore).toBe(2 ** 52 + S - 1);
  });
});

describe('App: 長期DBの組込み（ソース確認）', () => {
  it('sharedでは/api/libraryを先に試し、使えた時は起動時の/api/catalog確認をしない。使えなければ従来の確認へ', () => {
    const start = appSource.slice(appSource.indexOf('  async start(): Promise<void> {'), appSource.indexOf('  /** /api/libraryの初回ページを読む'));
    const lib = start.indexOf('if (await this.startLibrary()) return;');
    const legacy = start.indexOf('void this.checkShared();');
    expect(lib).toBeGreaterThan(0);
    expect(legacy).toBeGreaterThan(lib);
    // デモは従来どおり（startLibraryはsharedの分岐内だけ）。
    expect(start.indexOf("if (this.mode === 'shared') {")).toBeLessThan(lib);
  });

  it('保存時に長期DBの作品と元の取得日時をstorage.decideへ渡す', () => {
    expect(appSource).toContain(
      'storage.decide(key, status, snap.mutationToken, source ? { work: source.work, sourceFetchedAt: source.sourceFetchedAt } : undefined)',
    );
  });

  it('「追加しました」は表示しない。総数はDB全体、残りは読込済み（設定画面の作品数）', () => {
    expect(appSource).not.toMatch(/追加しました/);
    expect(appSource).toContain('this.library.total');
    expect(appSource).toContain("remaining: this.queue('all').length");
  });

  it('長期DBを最後まで読んだ後だけ従来のジャンル追加取得へ進む', () => {
    expect(appSource).toContain('if (this.library && (await this.runLibraryPage())) return;');
  });

  it('過去の候補は現在の配信を保証しない旨を案内・詳細に出す', () => {
    expect(infoSource).toContain('過去の取得時に配信されていた作品も含み、現在も配信されているとは限りません');
    expect(appSource).toContain('現在も配信されているとは限りません');
  });

  it('案内には長期DBのページ読込成功時刻を渡し、予備の短期一覧の日時を長期DBの更新日時として使わない', () => {
    const fn = appSource.match(/private sourceInfo\(\): SourceInfo \{[\s\S]*?\n  \}\n/)![0];
    expect(fn).toContain('libraryLoadedAt: lib?.loadedAt ?? null');
    expect(fn).toContain('libraryFailed: lib?.failed ?? false');
    expect(fn).not.toMatch(/libraryLoadedAt: [^\n]*sourceFetchedAt/);
  });
});

describe('storage.decide: 長期DBの作品', () => {
  it('端末catalogに無い作品も、渡した作品と元の取得日時からタイトル付きmetadataを作る（期限は元取得+150日）', async () => {
    const at = iso(NOW - 100 * 24 * HOUR_MS);
    const s = await openMiruStorage({ indexedDB: new IDBFactory(), dbName: 't', now: () => NOW });
    const tok = (await s.readSnapshot()).mutationToken;
    const w = parseLibraryPage({ total: 1, items: [entry(42, at, 'tv')], nextBefore: null }, 1, NOW)!.items[0]!.work;
    await s.decide('tv:42', 'saved', tok, { work: w, sourceFetchedAt: at });
    const snap = await s.readSnapshot();
    const m = snap.savedMetadata.get('tv:42');
    expect(m?.title).toBe('作品42');
    expect(m?.sourceFetchedAt).toBe(at);
    expect(m?.expiresAt).toBe(iso(Date.parse(at) + 150 * 24 * HOUR_MS));
    s.close();
  });

  it('別keyの作品・未来の取得日時・期限切れは使わない', async () => {
    const s = await openMiruStorage({ indexedDB: new IDBFactory(), dbName: 't', now: () => NOW });
    let tok = (await s.readSnapshot()).mutationToken;
    const w = parseLibraryPage({ total: 1, items: [entry(1)], nextBefore: null }, 1, NOW)!.items[0]!.work;
    tok = (await s.decide('movie:2', 'saved', tok, { work: w, sourceFetchedAt: iso(NOW) })).mutationToken;
    tok = (await s.decide('movie:1', 'saved', tok, { work: w, sourceFetchedAt: iso(NOW + 2 * HOUR_MS) })).mutationToken;
    const snap = await s.readSnapshot();
    expect(snap.savedMetadata.size).toBe(0);
    expect(snap.counts.saved).toBe(2);
    s.close();
  });

  it('あとで観るから外した作品は、再起動後の初回ページ・追加読み込みで再び候補に入らない（同じ数値のtvは別）', async () => {
    const S = 1 + 3 * 2 ** 47;
    const P = `/api/library?start=${S}`;
    const routes = {
      [P]: () => json({ context: context(), total: 300, items: [entry(1), entry(2), entry(5, undefined, 'tv')], nextBefore: 50 }),
      [`${P}&before=50`]: () => json({ total: 300, items: [entry(1), entry(3), entry(1, undefined, 'tv')], nextBefore: null }),
    };
    const factory = new IDBFactory();
    let s = await openMiruStorage({ indexedDB: factory, dbName: 't', now: () => NOW });
    let tok = (await s.readSnapshot()).mutationToken;
    const w = parseLibraryPage({ total: 1, items: [entry(1)], nextBefore: null }, 1, NOW)!.items[0]!.work;
    tok = (await s.decide('movie:1', 'saved', tok, { work: w, sourceFetchedAt: iso(NOW - HOUR_MS) })).mutationToken;
    await s.removeSaved('movie:1', tok);
    s.close();
    // 再起動相当（開き直したDBの判断からdecidedを作る。app.tsと同じく全statusのkey）
    s = await openMiruStorage({ indexedDB: factory, dbName: 't', now: () => NOW });
    const keysOf = async (): Promise<Set<WorkKey>> => new Set((await s.readSnapshot()).decisions.map((d) => d.key));
    const r = await LibraryFeed.start({ fetch: server(routes).fetch, now: () => NOW, startKey: () => S }, await keysOf());
    if (r.kind !== 'ok') throw new Error('fallback');
    expect(new Set(r.feed.keys)).toEqual(new Set(['movie:2', 'tv:5']));
    expect(await r.feed.loadMore(await keysOf())).toBe('added');
    expect(r.feed.keys).not.toContain('movie:1');
    expect(new Set(r.feed.keys)).toEqual(new Set(['movie:2', 'tv:5', 'movie:3', 'tv:1']));
    s.close();
  });
});
