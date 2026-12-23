// @vitest-environment node
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { SqliteLibrary, type LibrarySql, type SqlValue } from '../worker/library';
import {
  SqliteTimeline,
  TIMELINE_KEY_HEADER,
  TIMELINE_BEFORE_HEADER,
  TIMELINE_PAGE_PATH,
  TIMELINE_POST_PATH,
  parseTimelineBody,
  parseTimelineQuery,
} from '../worker/timeline';
import type { Catalog, Work } from '../src/domain/types';

const BASE = 'jp-2026-12-17-0123456789abcdef0123456789abcdef';
const T0 = Date.parse('2026-12-17T03:00:00Z');
const DAY = 24 * 3600e3;
const MIN = 60e3;

function work(id: number, extra: Partial<Work> = {}): Work {
  return {
    key: `movie:${id}`, id, mediaType: 'movie', title: `作品${id}`, overview: `概要${id}`, posterPath: null,
    year: 2020, genreIds: [18], isJapaneseAnime: false, ...extra,
  };
}
function catalog(items: Work[], fetched = T0): Catalog {
  const d = new Date(fetched + 9 * 3600e3).toISOString().slice(0, 10);
  return {
    schemaVersion: 1, version: BASE, jobDateJst: d, region: 'JP', language: 'ja-JP',
    providerIds: { movie: [8], tv: [8] },
    sourceFetchedAt: new Date(fetched).toISOString(), publishPreparedAt: new Date(fetched + 1000).toISOString(),
    freshUntil: new Date(fetched + DAY).toISOString(), expiresAt: new Date(fetched + 3 * DAY).toISOString(),
    imageConfig: null, items,
  };
}

function setup(n = 40) {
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
  lib.syncCatalog(catalog(Array.from({ length: n }, (_, i) => work(i + 1))), T0 + 1000);
  const tl = new SqliteTimeline(sql, transact);
  const rows = () => db.prepare('SELECT at, wkey FROM timeline ORDER BY at').all() as { at: number; wkey: string }[];
  return { db, lib, tl, rows };
}

describe('SqliteTimeline（実SQLite）', () => {
  it('有効な作品だけを記録し、キーとサーバー時刻だけを保存する', () => {
    const { tl, db, rows } = setup();
    expect(tl.add('movie:1', T0 + MIN)).toBe('ok');
    expect(tl.add('movie:999', T0 + MIN)).toBe('unknown_work');
    expect(tl.add('tv:1', T0 + MIN)).toBe('unknown_work');
    expect(tl.add('movie:abc', T0 + MIN)).toBe('unknown_work');
    expect(rows()).toEqual([{ at: T0 + MIN, wkey: 'movie:1' }]);
    const cols = (db.prepare('PRAGMA table_info(timeline)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(['at', 'wkey']);
  });

  it('期限切れ（150日超）の作品は拒否する', () => {
    const { tl } = setup();
    expect(tl.add('movie:1', T0 + 151 * DAY)).toBe('unknown_work');
  });

  it('同キー5分以内は重複（書かない）、5分後は記録', () => {
    const { tl, rows } = setup();
    expect(tl.add('movie:1', T0 + MIN)).toBe('ok');
    expect(tl.add('movie:1', T0 + 2 * MIN)).toBe('duplicate');
    expect(rows()).toHaveLength(1);
    expect(tl.add('movie:1', T0 + 7 * MIN)).toBe('ok');
    expect(rows()).toHaveLength(2);
  });

  it('毎分10件・UTC日1200件で429相当', () => {
    const { tl, db } = setup();
    for (let i = 1; i <= 10; i++) expect(tl.add(`movie:${i}`, T0 + MIN + i)).toBe('ok');
    expect(tl.add('movie:11', T0 + MIN + 20)).toBe('rate_limited');
    expect(tl.add('movie:11', T0 + 3 * MIN)).toBe('ok');
    // 同じUTC日に1200件を直接入れて日上限
    const dayStart = Math.floor(T0 / DAY) * DAY;
    db.exec('DELETE FROM timeline');
    const ins = db.prepare('INSERT INTO timeline (at, wkey) VALUES (?, ?)');
    for (let i = 0; i < 1200; i++) ins.run(dayStart + i, 'movie:30');
    expect(tl.add('movie:1', T0 + 10 * MIN)).toBe('rate_limited');
    // 翌UTC日は再開
    expect(tl.add('movie:1', dayStart + DAY + 1)).toBe('ok');
  });

  it('同msの記録は主キーを+1してずらす', () => {
    const { tl, rows } = setup();
    expect(tl.add('movie:1', T0 + MIN)).toBe('ok');
    expect(tl.add('movie:2', T0 + MIN)).toBe('ok');
    expect(rows().map((r) => r.at)).toEqual([T0 + MIN, T0 + MIN + 1]);
  });

  it('降順の安定したカーソルで20件ずつ、欠落作品は省く', () => {
    const { tl, db } = setup();
    tl.readPage(null, T0);
    const ins = db.prepare('INSERT INTO timeline (at, wkey) VALUES (?, ?)');
    for (let i = 1; i <= 30; i++) ins.run(T0 + i * 1000, `movie:${i}`);
    ins.run(T0 + 30500, 'movie:9999'); // 作品DBに無い
    const now = T0 + DAY;
    const p1 = tl.readPage(null, now);
    expect(p1.items).toHaveLength(20);
    expect(p1.items[0]).toEqual({ key: 'movie:30', title: '作品30', posterPath: null, mediaType: 'movie', year: 2020, overview: '概要30', isJapaneseAnime: false, sourceFetchedAt: new Date(T0).toISOString(), at: T0 + 30000 });
    expect(p1.items.map((x) => x.key)).not.toContain('movie:9999');
    expect(p1.nextBefore).toBe(T0 + 11000);
    // 間に新規が入ってもカーソル以降は変わらない
    ins.run(T0 + 40000, 'movie:31');
    const p2 = tl.readPage(p1.nextBefore, now);
    expect(p2.items.map((x) => x.key)).toEqual(Array.from({ length: 10 }, (_, i) => `movie:${10 - i}`));
    expect(p2.nextBefore).toBeNull();
  });

  it('7日より古い行も時刻で切らずに返し、削除しない', () => {
    const { tl, db, rows } = setup();
    tl.readPage(null, T0);
    const ins = db.prepare('INSERT INTO timeline (at, wkey) VALUES (?, ?)');
    for (let i = 1; i <= 5; i++) ins.run(T0 + i, `movie:${i}`);
    ins.run(T0 + 2 * DAY, 'movie:6');
    const now = T0 + 30 * DAY;
    expect(tl.readPage(null, now).items.map((x) => x.key)).toEqual(['movie:6', 'movie:5', 'movie:4', 'movie:3', 'movie:2', 'movie:1']);
    expect(tl.readPage(null, now).nextBefore).toBeNull();
    expect(rows()).toHaveLength(6);
    expect('purge' in tl).toBe(false);
  });

  it('古い行もカーソルでページ送りできる', () => {
    const { tl, db } = setup();
    tl.readPage(null, T0);
    const ins = db.prepare('INSERT INTO timeline (at, wkey) VALUES (?, ?)');
    for (let i = 1; i <= 25; i++) ins.run(T0 + i * 1000, `movie:${i}`);
    const now = T0 + 60 * DAY;
    const p1 = tl.readPage(null, now);
    expect(p1.items).toHaveLength(20);
    expect(p1.nextBefore).toBe(T0 + 6000);
    const p2 = tl.readPage(p1.nextBefore, now);
    expect(p2.items.map((x) => x.key)).toEqual(['movie:5', 'movie:4', 'movie:3', 'movie:2', 'movie:1']);
    expect(p2.nextBefore).toBeNull();
  });

  it('作品DBの期限が切れた作品はページから省く', () => {
    const { tl } = setup();
    expect(tl.add('movie:1', T0 + MIN)).toBe('ok');
    expect(tl.readPage(null, T0 + 2 * MIN).items).toHaveLength(1);
    expect(tl.readPage(null, T0 + 151 * DAY).items).toHaveLength(0);
  });
});

describe('本文・queryの検証', () => {
  it('厳密な {key} だけ', () => {
    expect(parseTimelineBody('{"key":"movie:1"}')).toBe('movie:1');
    expect(parseTimelineBody('{"key":"tv:42"}')).toBe('tv:42');
    for (const b of ['{"key":"movie:0"}', '{"key":"person:1"}', '{"key":"movie:1","x":1}', '["movie:1"]', '"movie:1"', '{"key":1}', 'null', '{']) {
      expect(parseTimelineBody(b)).toBeNull();
    }
    expect(parseTimelineQuery('')).toBeNull();
    expect(parseTimelineQuery('?before=123')).toBe(123);
    expect(parseTimelineQuery('?before=0')).toBeUndefined();
    expect(parseTimelineQuery('?before=1&x=1')).toBeUndefined();
    expect(parseTimelineQuery('?before=99999999999999999')).toBeUndefined();
  });
});

const WORKER_ENTRY = '../worker/index.ts';
interface WorkerModule {
  handleFetch(request: Request, env: unknown): Promise<Response>;
}
const load = async (): Promise<WorkerModule> => (await import(/* @vite-ignore */ WORKER_ENTRY)) as WorkerModule;

describe('/api/timeline（Worker）', () => {
  const upstream = vi.fn(async () => new Response('should not be called'));
  vi.stubGlobal('fetch', upstream);
  function env(res: () => Response = () => new Response(null, { status: 204 })) {
    const stubFetch = vi.fn(async (_input: string, _init: RequestInit) => res());
    return { env: { CATALOG_KV: {}, CATALOG_COORDINATOR: { idFromName: (n: string) => ({ n }), get: () => ({ fetch: stubFetch }) } }, stubFetch };
  }
  const post = (body: BodyInit | null, headers: Record<string, string> = {}, url = 'https://x.test/api/timeline') =>
    new Request(url, { method: 'POST', body, headers: { Origin: 'https://x.test', 'Content-Type': 'application/json', ...headers } });

  it('POST: 検証済みキーだけを固定DOの内部ルートへ転送（利用者ヘッダーなし・上流0）', async () => {
    const w = await load();
    const m = env();
    const r = await w.handleFetch(post('{"key":"movie:1"}', { Cookie: 'a=b', 'User-Agent': 'u' }), m.env);
    expect(r.status).toBe(204);
    expect(m.stubFetch.mock.calls[0]![0]).toBe(`https://coordinator.internal${TIMELINE_POST_PATH}`);
    expect(m.stubFetch.mock.calls[0]![1]).toEqual({ method: 'POST', headers: { [TIMELINE_KEY_HEADER]: 'movie:1' } });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('POST: 拒否（Origin・query・Content-Type・長さ・形）', async () => {
    const w = await load();
    const m = env();
    const cases: [Request, number][] = [
      [new Request('https://x.test/api/timeline', { method: 'POST', body: '{"key":"movie:1"}', headers: { 'Content-Type': 'application/json' } }), 403],
      [post('{"key":"movie:1"}', { Origin: 'https://evil.test' }), 403],
      [post('{"key":"movie:1"}', {}, 'https://x.test/api/timeline?x=1'), 400],
      [post('{"key":"movie:1"}', { 'Content-Type': 'text/plain' }), 415],
      [post(`{"key":"movie:1","pad":"${'a'.repeat(80)}"}`), 413],
      [post('{"key":"movie:1","x":1}'), 400],
      [post('{"key":"person:1"}'), 400],
      [post(''), 400],
    ];
    for (const [req, status] of cases) expect((await w.handleFetch(req, m.env)).status).toBe(status);
    expect(m.stubFetch).not.toHaveBeenCalled();
  });

  it('POST: 429と404を対応づける', async () => {
    const w = await load();
    expect((await w.handleFetch(post('{"key":"movie:1"}'), env(() => new Response(null, { status: 429 })).env)).status).toBe(429);
    expect((await w.handleFetch(post('{"key":"movie:1"}'), env(() => new Response(null, { status: 404 })).env)).status).toBe(404);
  });

  it('GET: beforeだけを転送し、不正queryは400', async () => {
    const w = await load();
    const body = { items: [], nextBefore: null };
    const m = env(() => new Response(JSON.stringify(body), { status: 200 }));
    const r = await w.handleFetch(new Request('https://x.test/api/timeline'), m.env);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual(body);
    expect(m.stubFetch.mock.calls[0]![0]).toBe(`https://coordinator.internal${TIMELINE_PAGE_PATH}`);
    expect(m.stubFetch.mock.calls[0]![1].headers).toEqual({});
    await w.handleFetch(new Request('https://x.test/api/timeline?before=123', { headers: { [TIMELINE_BEFORE_HEADER]: '5' } }), m.env);
    expect(m.stubFetch.mock.calls[1]![1].headers).toEqual({ [TIMELINE_BEFORE_HEADER]: '123' });
    expect((await w.handleFetch(new Request('https://x.test/api/timeline?before=abc'), m.env)).status).toBe(400);
    expect((await w.handleFetch(new Request('https://x.test/api/timeline', { method: 'PUT' }), m.env)).status).toBe(405);
  });
});
