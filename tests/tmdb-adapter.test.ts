import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_RETRY_AT_MS,
  MAX_UPSTREAM_BODY_BYTES,
  TmdbRequestError,
  buildTmdbUrl,
  createTmdbAdapter,
  parseRetryAfter,
  resolveAnimationGenreId,
  resolveJpProviderIds,
  resolveNetflixProviderId,
  soleJpServiceFromWatchProviders,
  type TmdbRequest,
} from '../worker/tmdb-adapter';
import { createMemoryMeter, type FetchPort } from '../worker/types';

const TOKEN = 'test-secret-token-DO-NOT-LEAK';
const NOW = Date.parse('2026-12-09T03:00:00Z');

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json;charset=utf-8' },
    ...init,
  });
}

function setup(fetchImpl: FetchPort) {
  const fetch = vi.fn(fetchImpl);
  const meter = createMemoryMeter();
  const adapter = createTmdbAdapter({ fetch, apiToken: TOKEN, now: () => NOW, meter });
  return { fetch, meter, adapter };
}

const DISCOVER_MOVIE: TmdbRequest = { kind: 'discover', mediaType: 'movie', providerId: 8, page: 2 };

afterEach(() => {
  vi.useRealTimers();
});

describe('buildTmdbUrl: 固定JP条件', () => {
  it('一般Discoverは国籍制限なし・region無し・JP/ja-JP/flatrate/adult除外', () => {
    const url = buildTmdbUrl(DISCOVER_MOVIE);
    expect(url.origin).toBe('https://api.themoviedb.org');
    expect(url.pathname).toBe('/3/discover/movie');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      include_adult: 'false',
      language: 'ja-JP',
      page: '2',
      sort_by: 'popularity.desc',
      watch_region: 'JP',
      with_watch_monetization_types: 'flatrate',
      with_watch_providers: '8',
    });
    expect(url.searchParams.has('region')).toBe(false);
    expect(url.searchParams.has('with_origin_country')).toBe(false);
  });

  it('日本アニメ枠だけwith_origin_country=JPと確認済みAnimation IDを付ける', () => {
    const url = buildTmdbUrl({ kind: 'discover', mediaType: 'tv', providerId: 8, page: 1, japaneseAnime: { animationGenreId: 16 } });
    expect(url.pathname).toBe('/3/discover/tv');
    expect(url.searchParams.get('with_origin_country')).toBe('JP');
    expect(url.searchParams.get('with_genres')).toBe('16');
    expect(url.searchParams.get('watch_region')).toBe('JP');
  });

  it('ジャンル指定はwith_genresのAND（カンマ）でJP・定額条件を保つ', () => {
    const tv = buildTmdbUrl({ kind: 'discover', mediaType: 'tv', providerId: 8, page: 2, withGenres: [18, 80] });
    expect(tv.searchParams.get('with_genres')).toBe('18,80');
    expect(tv.searchParams.get('watch_region')).toBe('JP');
    expect(tv.searchParams.get('with_watch_monetization_types')).toBe('flatrate');
    expect(tv.searchParams.get('with_watch_providers')).toBe('8');
    expect(tv.searchParams.has('with_origin_country')).toBe(false);
    const anime = buildTmdbUrl({ kind: 'discover', mediaType: 'movie', providerId: 8, page: 1, japaneseAnime: { animationGenreId: 16 }, withGenres: [35] });
    expect(anime.searchParams.get('with_genres')).toBe('16,35');
    expect(anime.searchParams.get('with_origin_country')).toBe('JP');
  });

  it('複数providerはパイプ（OR）で結合し、JP/flatrate/ja-JPを保つ', () => {
    const url = buildTmdbUrl({ kind: 'discover', mediaType: 'tv', providerIds: [8, 9, 84], page: 1, withGenres: [18] });
    expect(url.searchParams.get('with_watch_providers')).toBe('8|9|84');
    expect(url.searchParams.get('watch_region')).toBe('JP');
    expect(url.searchParams.get('with_watch_monetization_types')).toBe('flatrate');
    expect(url.searchParams.get('language')).toBe('ja-JP');
    expect(url.searchParams.get('with_genres')).toBe('18');
    expect(buildTmdbUrl({ kind: 'discover', mediaType: 'movie', providerIds: [15], page: 1 }).searchParams.get('with_watch_providers')).toBe('15');
    // providerIdsがあれば旧providerIdより優先
    expect(
      buildTmdbUrl({ kind: 'discover', mediaType: 'movie', providerIds: [9], providerId: 8, page: 1 }).searchParams.get('with_watch_providers'),
    ).toBe('9');
  });

  it('provider/genre/configuration/details/watchProviders/陰性検索の固定path', () => {
    expect(buildTmdbUrl({ kind: 'providers', mediaType: 'tv' }).toString()).toBe(
      'https://api.themoviedb.org/3/watch/providers/tv?language=ja-JP&watch_region=JP',
    );
    expect(buildTmdbUrl({ kind: 'genres', mediaType: 'movie' }).toString()).toBe(
      'https://api.themoviedb.org/3/genre/movie/list?language=ja-JP',
    );
    expect(buildTmdbUrl({ kind: 'configuration' }).toString()).toBe('https://api.themoviedb.org/3/configuration');
    expect(buildTmdbUrl({ kind: 'details', mediaType: 'tv', id: 5 }).toString()).toBe(
      'https://api.themoviedb.org/3/tv/5?language=ja-JP&append_to_response=translations',
    );
    expect(buildTmdbUrl({ kind: 'watchProviders', mediaType: 'movie', id: 7 }).toString()).toBe('https://api.themoviedb.org/3/movie/7/watch/providers');
    const pt = buildTmdbUrl({ kind: 'providersAndTrailer', mediaType: 'tv', id: 9 });
    expect(pt.pathname).toBe('/3/tv/9');
    expect(Object.fromEntries(pt.searchParams)).toEqual({ language: 'ja-JP', append_to_response: 'watch/providers,videos', include_video_language: 'ja,en' });
    expect(() => buildTmdbUrl({ kind: 'providersAndTrailer', mediaType: 'tv', id: 0 })).toThrow(TmdbRequestError);
    expect(() => buildTmdbUrl({ kind: 'providersAndTrailer', mediaType: 'x' as never, id: 1 })).toThrow(TmdbRequestError);
    const s = buildTmdbUrl({ kind: 'negativeSearch', mediaType: 'movie', query: 'x/../../evil?a=1#' });
    expect(s.pathname).toBe('/3/search/movie');
    expect(s.searchParams.get('query')).toBe('x/../../evil?a=1#');
    expect(s.hash).toBe('');
  });

  it('禁止URL: 未知種別・不正mediaType/ID/page・path注入は送信前に拒否', async () => {
    const bad: unknown[] = [
      { kind: 'proxy', url: 'https://evil.example/' },
      { kind: 'providers', mediaType: '../../evil' },
      { kind: 'discover', mediaType: 'movie', providerId: 0, page: 1 },
      { kind: 'discover', mediaType: 'movie', page: 1 },
      { kind: 'discover', mediaType: 'movie', providerIds: [], page: 1 },
      { kind: 'discover', mediaType: 'movie', providerIds: [8, 8], page: 1 },
      { kind: 'discover', mediaType: 'movie', providerIds: [8, 0], page: 1 },
      { kind: 'discover', mediaType: 'movie', providerIds: ['8|9'], page: 1 },
      { kind: 'discover', mediaType: 'movie', providerIds: '8|9', page: 1 },
      { kind: 'discover', mediaType: 'movie', providerIds: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], page: 1 },
      { kind: 'discover', mediaType: 'movie', providerId: 8, page: 0 },
      { kind: 'discover', mediaType: 'movie', providerId: 8, page: 501 },
      { kind: 'discover', mediaType: 'movie', providerId: 8, page: 1, japaneseAnime: { animationGenreId: -1 } },
      { kind: 'discover', mediaType: 'movie', providerId: 8, page: 1, withGenres: [] },
      { kind: 'discover', mediaType: 'movie', providerId: 8, page: 1, withGenres: [18, 35, 80] },
      { kind: 'discover', mediaType: 'movie', providerId: 8, page: 1, withGenres: ['35|80'] },
      { kind: 'discover', mediaType: 'movie', providerId: 8, page: 1, withGenres: [0] },
      { kind: 'discover', mediaType: 'movie', providerId: 8, page: 1, withGenres: '35' },
      { kind: 'discover', mediaType: 'movie', providerId: 8, page: 1, japaneseAnime: { animationGenreId: 16 }, withGenres: [16] },
      { kind: 'details', mediaType: 'movie', id: '1/../../x' },
      { kind: 'negativeSearch', mediaType: 'movie', query: '' },
      { kind: 'negativeSearch', mediaType: 'movie', query: 'a\nb' },
    ];
    const { fetch, meter, adapter } = setup(async () => jsonResponse({}));
    for (const b of bad) {
      expect(() => buildTmdbUrl(b as TmdbRequest)).toThrow(TmdbRequestError);
      await expect(adapter.execute(b as TmdbRequest)).rejects.toThrow(TmdbRequestError);
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(meter.snapshot().upstream).toBe(0);
  });
});

describe('createTmdbAdapter: 送信', () => {
  it('fetchは注入・redirect:manual（自動追従なし）・signal付き。キーはAuthorizationのみでURLに含めない', async () => {
    const { fetch, meter, adapter } = setup(async () =>
      jsonResponse({ page: 2, total_pages: 3, total_results: 41, results: [] }),
    );
    const r = await adapter.execute(DISCOVER_MOVIE);
    expect(r.ok).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).not.toContain(TOKEN);
    expect(url.startsWith('https://api.themoviedb.org/3/')).toBe(true);
    expect(init.redirect).toBe('manual');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect((init.headers as Record<string, string>)['Authorization']).toBe(`Bearer ${TOKEN}`);
    expect(meter.snapshot()).toEqual({ upstream: 1, kvRead: 0, http: 0, image: 0 });
  });

  it('不正なトークン・fetch未注入は作成時に拒否', () => {
    expect(() => createTmdbAdapter({ fetch: vi.fn(), apiToken: '', now: () => NOW })).toThrow();
    expect(() => createTmdbAdapter({ fetch: vi.fn(), apiToken: 'a\r\nX-Evil: 1', now: () => NOW })).toThrow();
    expect(() => createTmdbAdapter({ fetch: undefined as unknown as FetchPort, apiToken: TOKEN, now: () => NOW })).toThrow();
  });

  it('Discover: 正規化・国籍欠損はnull・page一致検査', async () => {
    const { adapter } = setup(async () =>
      jsonResponse({
        page: 2,
        total_pages: 3,
        total_results: 41,
        results: [
          { id: 10, title: '架空映画', original_title: 'Fictional', overview: 'あらすじ', poster_path: '/a.jpg', release_date: '2020-01-02', genre_ids: [16], adult: false },
          { id: 11, title: null, poster_path: null, genre_ids: [], origin_country: [] },
        ],
      }),
    );
    const r = await adapter.execute(DISCOVER_MOVIE);
    if (!r.ok) throw new Error(r.error.message);
    expect(r.value.results[0]).toMatchObject({ id: 10, mediaType: 'movie', originCountries: null, genreIds: [16] });
    expect(r.value.results[1]).toMatchObject({ id: 11, title: null, originCountries: null, overview: null });
    expect(r.value.beyondLastPage).toBe(false);
  });

  it('total_pages=0・page超過かつ空resultsは枠完了、超過なのに結果ありはschema', async () => {
    const a = setup(async () => jsonResponse({ page: 1, total_pages: 0, total_results: 0, results: [] }));
    const r0 = await a.adapter.execute({ kind: 'discover', mediaType: 'tv', providerId: 8, page: 1 });
    expect(r0.ok && r0.value.beyondLastPage).toBe(true);
    const b = setup(async () => jsonResponse({ page: 2, total_pages: 1, total_results: 1, results: [{ id: 1 }] }));
    const r1 = await b.adapter.execute(DISCOVER_MOVIE);
    expect(!r1.ok && r1.error.kind).toBe('schema');
    const c = setup(async () => jsonResponse({ page: 1, total_pages: 3, total_results: 1, results: [] }));
    const r2 = await c.adapter.execute(DISCOVER_MOVIE);
    expect(!r2.ok && r2.error.kind).toBe('schema'); // 要求page不一致
  });

  it('巨大本文: Content-Length無しでもストリーム中に1MiB超で打切り', async () => {
    let pulled = 0;
    const { adapter } = setup(async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled++;
          controller.enqueue(new Uint8Array(256 * 1024).fill(0x20));
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const r = await adapter.execute(DISCOVER_MOVIE);
    expect(!r.ok && r.error.kind).toBe('too_large');
    expect(pulled).toBeLessThan(10);
  });

  it('巨大本文: 小さいContent-Lengthの偽装を信用しない／大きい宣言は即拒否', async () => {
    const big = ' '.repeat(MAX_UPSTREAM_BODY_BYTES + 1);
    const lie = setup(async () => new Response(big, { status: 200, headers: { 'Content-Type': 'application/json', 'Content-Length': '10' } }));
    const r1 = await lie.adapter.execute(DISCOVER_MOVIE);
    expect(!r1.ok && r1.error.kind).toBe('too_large');
    const declared = setup(async () =>
      new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json', 'Content-Length': String(MAX_UPSTREAM_BODY_BYTES + 1) } }),
    );
    const r2 = await declared.adapter.execute(DISCOVER_MOVIE);
    expect(!r2.ok && r2.error.kind).toBe('too_large');
  });

  it('timeout: 応答待ち10秒でabortし、retryしない', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const { fetch, adapter } = setup((_u, init) => {
      signal = init.signal ?? undefined;
      return new Promise<Response>(() => {});
    });
    const p = adapter.execute(DISCOVER_MOVIE);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const r = await p;
    expect(!r.ok && r.error.kind).toBe('timeout');
    expect(signal?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('timeout: 本文読取りの停滞も10秒に含める', async () => {
    vi.useFakeTimers();
    const { adapter } = setup(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"page":'));
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const p = adapter.execute(DISCOVER_MOVIE);
    await vi.advanceTimersByTimeAsync(10_000);
    const r = await p;
    expect(!r.ok && r.error.kind).toBe('timeout');
  });

  it('429: Retry-After秒/HTTP日付/不正/欠損を有限時刻へ。retryしない', async () => {
    const cases: [string | null, number][] = [
      ['120', NOW + 120_000],
      ['Wed, 09 Dec 2026 05:00:00 GMT', Date.parse('2026-12-09T05:00:00Z')],
      ['Tue, 08 Dec 2026 00:00:00 GMT', NOW],
      ['soon', NOW + 86_400_000],
      ['-5', NOW + 86_400_000],
      ['Mon, 31 Feb 2026 00:00:00 GMT', NOW + 86_400_000],
      [null, NOW + 86_400_000],
      ['', NOW + 86_400_000],
      ['1.5', NOW + 86_400_000],
      // 30日超の有効値は縮めない
      [String(45 * 86_400), NOW + 45 * 86_400_000],
      ['Sat, 23 Jan 2027 03:00:00 GMT', Date.parse('2027-01-23T03:00:00Z')], // 45日後のHTTP日付
      ['99999999999', NOW + 99_999_999_999_000], // 約3170年後だがDate範囲内→そのまま
      // Date範囲/安全整数を越える巨大値は最大時刻（実質停止）へ。24hへ縮めて早期再開しない
      ['9999999999999', MAX_RETRY_AT_MS],
      ['9'.repeat(400), MAX_RETRY_AT_MS],
    ];
    for (const [header, expected] of cases) {
      const headers: Record<string, string> = header === null ? {} : { 'Retry-After': header };
      const { fetch, adapter } = setup(async () => new Response('', { status: 429, headers }));
      const r = await adapter.execute(DISCOVER_MOVIE);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.kind).toBe('rate_limited');
        expect(r.error.retryAt).toBe(expected);
        expect(Number.isFinite(r.error.retryAt)).toBe(true);
      }
      expect(fetch).toHaveBeenCalledTimes(1);
    }
    expect(parseRetryAfter('0', NOW)).toBe(NOW);
    expect(parseRetryAfter('Fri, 31 Dec 9999 23:59:59 GMT', NOW)).toBe(Date.parse('9999-12-31T23:59:59Z'));
    expect(Number.isSafeInteger(MAX_RETRY_AT_MS)).toBe(true);
    expect(new Date(MAX_RETRY_AT_MS).getTime()).toBe(MAX_RETRY_AT_MS);
    expect(Number.isNaN(new Date(MAX_RETRY_AT_MS + 1).getTime())).toBe(true);
  });

  it('302→別hostのLocationを提示されても追わず、呼出1回でterminalなredirect。キーは他へ送らない', async () => {
    const { fetch, meter, adapter } = setup(async () =>
      new Response(null, { status: 302, headers: { Location: 'https://evil.example/steal?x=1' } }),
    );
    const r = await adapter.execute(DISCOVER_MOVIE);
    expect(!r.ok && r.error.kind).toBe('redirect');
    expect(!r.ok && r.error.status).toBe(302);
    expect(JSON.stringify(r)).not.toContain('evil');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls.every(([u]) => u.startsWith('https://api.themoviedb.org/3/'))).toBe(true);
    expect(fetch.mock.calls[0]![1].redirect).toBe('manual');
    expect(meter.snapshot().upstream).toBe(1);
  });

  it('opaqueredirect（manualでのstatus 0応答）もterminalなredirect', async () => {
    const opaque = { type: 'opaqueredirect', status: 0, url: '', headers: new Headers(), body: null } as unknown as Response;
    const { fetch, adapter } = setup(async () => opaque);
    const r = await adapter.execute(DISCOVER_MOVIE);
    expect(!r.ok && r.error).toMatchObject({ kind: 'redirect', status: null });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('401/403/3xx/5xx/4xx/通信失敗/不正JSON/schema/content-typeを区別し、すべて1回だけ', async () => {
    const cases: [() => Promise<Response>, string, number | null][] = [
      [async () => new Response('', { status: 401 }), 'auth', 401],
      [async () => new Response('', { status: 403 }), 'auth', 403],
      [async () => new Response('', { status: 302, headers: { Location: 'https://evil.example/' } }), 'redirect', 302],
      [async () => new Response('', { status: 503 }), 'server', 503],
      [async () => new Response('', { status: 422 }), 'client', 422],
      [async () => { throw new TypeError('connection reset'); }, 'network', null],
      [async () => new Response('{not json', { status: 200, headers: { 'Content-Type': 'application/json' } }), 'schema', 200],
      [async () => jsonResponse({ results: 'x' }), 'schema', 200],
      [async () => new Response('<html>', { status: 200, headers: { 'Content-Type': 'text/html' } }), 'schema', 200],
    ];
    for (const [impl, kind, status] of cases) {
      const { fetch, meter, adapter } = setup(impl);
      const r = await adapter.execute(DISCOVER_MOVIE);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.kind).toBe(kind);
        expect(r.error.status).toBe(status);
        expect(JSON.stringify(r.error)).not.toContain(TOKEN);
        expect(JSON.stringify(r.error)).not.toContain('evil');
      }
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(meter.snapshot().upstream).toBe(1);
    }
  });

  it('configuration/details/watchProviders/陰性検索の最小抽出', async () => {
    const conf = setup(async () => jsonResponse({ images: { secure_base_url: 'https://image.tmdb.org/t/p/', poster_sizes: ['w342'] }, change_keys: [] }));
    const c = await conf.adapter.execute({ kind: 'configuration' });
    expect(c.ok && c.value).toEqual({ secureBaseUrl: 'https://image.tmdb.org/t/p/', posterSizes: ['w342'] });

    const det = setup(async () =>
      jsonResponse({ id: 5, origin_country: ['JP'], production_countries: [{ iso_3166_1: 'JP', name: 'Japan' }], translations: { translations: [{ iso_639_1: 'ja', iso_3166_1: 'JP', data: {} }] } }),
    );
    const d = await det.adapter.execute({ kind: 'details', mediaType: 'tv', id: 5 });
    expect(d.ok && d.value).toEqual({ mediaType: 'tv', id: 5, originCountries: ['JP'], productionCountries: ['JP'], translationLocales: ['ja-JP'] });

    const wp = setup(async () => jsonResponse({ id: 7, results: { US: { flatrate: [{ provider_id: 99 }] }, JP: { flatrate: [{ provider_id: 8 }] } } }));
    const w = await wp.adapter.execute({ kind: 'watchProviders', mediaType: 'movie', id: 7 });
    expect(w.ok && w.value.jpFlatrateProviderIds).toEqual([8]);

    const se = setup(async () => jsonResponse({ page: 1, total_pages: 0, total_results: 0, results: [] }));
    const s = await se.adapter.execute({ kind: 'negativeSearch', mediaType: 'movie', query: '存在しない架空作品' });
    expect(s.ok && s.value).toEqual({ mediaType: 'movie', totalResults: 0, ids: [] });
  });
});

describe('一覧照合: IDを決め打ちしない', () => {
  it('Netflixは名称完全一致の1件だけ。広告付きは混ぜない', () => {
    expect(resolveNetflixProviderId([{ id: 8, name: 'Netflix' }, { id: 1796, name: 'Netflix basic with Ads' }])).toEqual({ ok: true, id: 8 });
    expect(resolveNetflixProviderId([{ id: 1796, name: 'Netflix basic with Ads' }])).toEqual({ ok: false, reason: 'not_found' });
    expect(resolveNetflixProviderId([{ id: 8, name: 'Netflix' }, { id: 9, name: 'Netflix' }])).toEqual({ ok: false, reason: 'ambiguous' });
  });

  it('JP定額: 許可リスト完全一致で種類毎に解決（表記揺れ可・広告付き/チャンネル型は除外）', () => {
    const list = [
      { id: 1796, name: 'Netflix basic with Ads' },
      { id: 9, name: 'Prime Video' },
      { id: 2100, name: 'Amazon Prime Video with Ads' },
      { id: 84, name: 'U-Next' },
      { id: 2101, name: 'U-NEXT Amazon Channel' },
      { id: 15, name: ' Hulu ' },
      { id: 1860, name: 'Abema Premium' },
      { id: 8, name: 'Netflix' },
      { id: 337, name: 'Disney Plus' },
    ];
    expect(resolveJpProviderIds(list)).toEqual({
      ok: true,
      ids: [8, 9, 84, 15, 1860],
      services: ['netflix', 'primeVideo', 'unext', 'hulu', 'abema'],
    });
  });

  it('JP定額: 1社のみ・Netflixなし・単社欠落は可、全滅/不正IDはnot_found', () => {
    expect(resolveJpProviderIds([{ id: 8, name: 'Netflix' }])).toEqual({ ok: true, ids: [8], services: ['netflix'] });
    expect(resolveJpProviderIds([{ id: 15, name: 'Hulu' }, { id: 1860, name: 'ABEMA' }])).toEqual({
      ok: true,
      ids: [15, 1860],
      services: ['hulu', 'abema'],
    });
    expect(resolveJpProviderIds([])).toEqual({ ok: false, reason: 'not_found' });
    expect(resolveJpProviderIds([{ id: 1796, name: 'Netflix basic with Ads' }, { id: 1, name: 'netflix' }])).toEqual({
      ok: false,
      reason: 'not_found',
    });
    const bad = [
      { id: 0, name: 'Netflix' },
      { id: -1, name: 'Hulu' },
      { id: 1.5, name: 'ABEMA' },
      { id: '9', name: 'Prime Video' },
      { id: 84, name: null },
      null,
    ] as unknown as Parameters<typeof resolveJpProviderIds>[0];
    expect(resolveJpProviderIds(bad)).toEqual({ ok: false, reason: 'not_found' });
    // 不正IDは捨て、正しい社だけ残す
    expect(resolveJpProviderIds([...(bad as unknown[]), { id: 15, name: 'Hulu' }] as Parameters<typeof resolveJpProviderIds>[0])).toEqual({
      ok: true,
      ids: [15],
      services: ['hulu'],
    });
  });

  it('JP定額: 1社に3ID以上（曖昧）や他社と同じIDならその社だけ省く', () => {
    const r = resolveJpProviderIds([
      { id: 8, name: 'Netflix' },
      { id: 1860, name: 'ABEMA' },
      { id: 1861, name: 'Abema' },
      { id: 1862, name: 'AbemaTV' },
      { id: 8, name: 'Hulu' },
    ]);
    expect(r).toEqual({ ok: true, ids: [8], services: ['netflix'] });
  });

  it('Animationはgenre一覧の名称から確認', () => {
    expect(resolveAnimationGenreId([{ id: 28, name: 'アクション' }, { id: 16, name: 'アニメーション' }])).toEqual({ ok: true, id: 16 });
    expect(resolveAnimationGenreId([{ id: 28, name: 'アクション' }])).toEqual({ ok: false, reason: 'not_found' });
  });
});

describe('作品別watchProviders: 単社判定', () => {
  type Wp = Parameters<typeof soleJpServiceFromWatchProviders>[0];
  type Entry = { id: number; name: string | null };
  const wp = (entries: Entry[]): Wp => ({
    mediaType: 'movie', id: 7, jpFlatrateProviderIds: entries.map((e) => e.id), jpFlatrateProviders: entries,
  });

  it('parseWatchProvidersはID数検査の前に他社・名称不明を除外しない（JPのみ・順序維持）', async () => {
    const s = setup(async () =>
      jsonResponse({
        id: 7,
        results: {
          US: { flatrate: [{ provider_id: 99, provider_name: 'Netflix' }] },
          JP: { flatrate: [{ provider_id: 8, provider_name: 'Netflix' }, { provider_id: 555, provider_name: 'Other' }, { provider_id: 556 }] },
        },
      }),
    );
    const w = await s.adapter.execute({ kind: 'watchProviders', mediaType: 'movie', id: 7 });
    expect(w.ok && w.value.jpFlatrateProviders).toEqual([{ id: 8, name: 'Netflix' }, { id: 555, name: 'Other' }, { id: 556, name: null }]);
    expect(w.ok && w.value.jpFlatrateProviderIds).toEqual([8, 555, 556]);
    expect(w.ok && soleJpServiceFromWatchProviders(w.value, [8])).toBeNull();
    const none = setup(async () => jsonResponse({ id: 7, results: {} }));
    const n = await none.adapter.execute({ kind: 'watchProviders', mediaType: 'movie', id: 7 });
    expect(n.ok && n.value).toEqual({ mediaType: 'movie', id: 7, jpFlatrateProviderIds: [], jpFlatrateProviders: [] });
  });

  it('ID1つ・許可名と完全一致・元の種別のproviderIdsに含まれるときだけキー', () => {
    expect(soleJpServiceFromWatchProviders(wp([{ id: 8, name: 'Netflix' }]), [8, 9])).toBe('netflix');
    expect(soleJpServiceFromWatchProviders(wp([{ id: 9, name: 'Amazon Prime Video' }]), [8, 9])).toBe('primeVideo');
    expect(soleJpServiceFromWatchProviders(wp([{ id: 84, name: 'U-NEXT' }]))).toBe('unext');
    expect(soleJpServiceFromWatchProviders(wp([{ id: 15, name: 'Hulu' }, { id: 15, name: 'Hulu' }]), [15])).toBe('hulu');
    expect(soleJpServiceFromWatchProviders(wp([{ id: 1860, name: 'ABEMA' }]), [1860])).toBe('abema');
  });

  it('空・複数・他社混在・不明・名称不一致・ID不一致・同IDで別名は省略', () => {
    const bad: [Entry[], number[]][] = [
      [[], [8]],
      [[{ id: 8, name: 'Netflix' }, { id: 9, name: 'Amazon Prime Video' }], [8, 9]],
      [[{ id: 8, name: 'Netflix' }, { id: 555, name: 'Other' }], [8]],
      [[{ id: 8, name: 'Netflix' }, { id: 556, name: null }], [8]],
      [[{ id: 8, name: null }], [8]],
      [[{ id: 8, name: 'Netflix basic with Ads' }], [8]],
      [[{ id: 8, name: ' Netflix' }], [8]],
      [[{ id: 8, name: 'NETFLIX' }], [8]],
      [[{ id: 555, name: 'Other' }], [555]],
      [[{ id: 8, name: 'Netflix' }, { id: 8, name: 'Hulu' }], [8]],
      [[{ id: 8, name: 'Netflix' }], [9]],
    ];
    for (const [entries, allowed] of bad) expect(soleJpServiceFromWatchProviders(wp(entries), allowed)).toBeNull();
    expect(soleJpServiceFromWatchProviders(null)).toBeNull();
    const inconsistent = { mediaType: 'movie', id: 7, jpFlatrateProviderIds: [8, 9], jpFlatrateProviders: [{ id: 8, name: 'Netflix' }] } as const;
    expect(soleJpServiceFromWatchProviders(inconsistent, [8])).toBeNull();
  });

  it('Netflix通常(8)＋広告付き(1796)の2プランのみ（順不同・重複可）はNetflix 1社', () => {
    const std = { id: 8, name: 'Netflix' };
    const adsStd = { id: 1796, name: 'Netflix Standard with Ads' };
    const adsBasic = { id: 1796, name: 'Netflix basic with Ads' };
    const good: [Entry[], number[] | undefined][] = [
      [[std, adsStd], [8]],
      [[adsStd, std], [8, 9]],
      [[std, adsBasic], [8]],
      [[adsBasic, std, adsStd, std], [8]],
      [[std, adsStd], undefined],
      [[std, adsStd], [8, 1796]],
    ];
    for (const [entries, allowed] of good) expect(soleJpServiceFromWatchProviders(wp(entries), allowed)).toBe('netflix');
  });

  it('Netflixプラン束ね: 広告付き単独・他社併存・不明・ID名称食い違い・ID配列不整合・通常プラン非許可は省略', () => {
    const std = { id: 8, name: 'Netflix' };
    const ads = { id: 1796, name: 'Netflix Standard with Ads' };
    const bad: [Entry[], number[]][] = [
      [[ads], [8, 1796]],
      [[ads, ads], [1796]],
      [[{ id: 1796, name: 'Netflix basic with Ads' }], [1796]],
      [[std, ads, { id: 9, name: 'Amazon Prime Video' }], [8, 9]],
      [[std, ads, { id: 555, name: 'Other' }], [8]],
      [[std, ads, { id: 556, name: null }], [8]],
      [[std, { id: 1796, name: null }], [8]],
      [[{ id: 8, name: null }, ads], [8]],
      [[{ id: 8, name: 'Netflix Standard with Ads' }, ads], [8]],
      [[std, { id: 1796, name: 'Netflix' }], [8]],
      [[std, { id: 1797, name: 'Netflix Standard with Ads' }], [8]],
      [[std, { id: 1796, name: 'Netflix standard with ads' }], [8]],
      [[std, { id: 1796, name: ' Netflix Standard with Ads' }], [8]],
      [[std, { id: 1796, name: 'Netflix with Ads' }], [8]],
      [[std, ads], [1796]],
      [[std, ads], [9]],
    ];
    for (const [entries, allowed] of bad) expect(soleJpServiceFromWatchProviders(wp(entries), allowed)).toBeNull();
    const withIds = (ids: number[]) =>
      ({ mediaType: 'movie', id: 7, jpFlatrateProviderIds: ids, jpFlatrateProviders: [std, ads] }) as const;
    for (const ids of [[8, 1796, 9], [8], [1796], []]) expect(soleJpServiceFromWatchProviders(withIds(ids), [8])).toBeNull();
    expect(soleJpServiceFromWatchProviders(withIds([1796, 8, 8]), [8])).toBe('netflix');
  });

  it('Netflixプラン束ね: 複合応答経由でも同じ判定（追加取得なし）', async () => {
    const s = setup(async () =>
      jsonResponse({
        id: 7,
        results: { JP: { flatrate: [{ provider_id: 1796, provider_name: 'Netflix Standard with Ads' }, { provider_id: 8, provider_name: 'Netflix' }] } },
      }),
    );
    const w = await s.adapter.execute({ kind: 'watchProviders', mediaType: 'movie', id: 7 });
    expect(s.fetch).toHaveBeenCalledTimes(1);
    expect(w.ok && soleJpServiceFromWatchProviders(w.value, [8])).toBe('netflix');
    expect(w.ok && soleJpServiceFromWatchProviders(w.value, [1796])).toBeNull();
  });
});

describe('Cron複合照会: watch/providers+videos', () => {
  const REQ = { kind: 'providersAndTrailer', mediaType: 'movie', id: 7 } as const;
  const vid = (o: Record<string, unknown>) => ({ site: 'YouTube', type: 'Trailer', official: true, iso_639_1: 'en', key: 'enTrailer01', ...o });
  const body = (o: Record<string, unknown> = {}) => ({
    id: 7,
    title: 'x',
    'watch/providers': { results: { JP: { flatrate: [{ provider_id: 8, provider_name: 'Netflix' }] } } },
    videos: { results: [vid({})] },
    ...o,
  });
  const run = async (b: unknown) => {
    const s = setup(async () => jsonResponse(b));
    const r = await s.adapter.execute(REQ);
    expect(s.fetch).toHaveBeenCalledTimes(1);
    return r;
  };

  it('1回のHTTPで両部を独立に読む（単社は既存と同じ判定）', async () => {
    const r = await run(body());
    expect(r.ok && r.value).toEqual({
      mediaType: 'movie', id: 7,
      watchProviders: { mediaType: 'movie', id: 7, jpFlatrateProviderIds: [8], jpFlatrateProviders: [{ id: 8, name: 'Netflix' }] },
      youtubeTrailerId: 'enTrailer01',
      trailerChecked: true,
      details: {
        mediaType: 'movie', id: 7, title: 'x', originalTitle: null, overview: null, posterPath: null, date: null,
        genreIds: [], originCountries: null, adult: false, voteAverage: null, voteCount: null,
      },
      movieInfo: null,
    });
    expect(r.ok && soleJpServiceFromWatchProviders(r.value.watchProviders, [8])).toBe('netflix');
  });

  it('映画だけ同じ呼出しにcreditsを足し、runtimeと監督を読む（追加通信なし）', async () => {
    const movie = buildTmdbUrl({ kind: 'providersAndTrailer', mediaType: 'movie', id: 7 });
    expect(movie.searchParams.get('append_to_response')).toBe('watch/providers,videos,credits');
    const r = await run(body({
      runtime: 106,
      credits: {
        crew: [
          { job: 'Director', name: ' 新海誠 ' },
          { job: 'Director', name: '新海誠' },
          { job: 'Writer', name: '脚本家' },
          { job: 'Director', name: '' },
          { job: 'Director', name: 5 },
          { job: 'Director', name: 'x'.repeat(101) },
          { job: 'Director', name: '共同監督' },
        ],
      },
    }));
    expect(r.ok && r.value.movieInfo).toEqual({ runtimeMinutes: 106, directors: ['新海誠', '共同監督'] });
    // 上映時間だけ・監督だけ・不正は省く
    const rtOnly = await run(body({ runtime: 90 }));
    expect(rtOnly.ok && rtOnly.value.movieInfo).toEqual({ runtimeMinutes: 90 });
    const bad = await run(body({ runtime: 0, credits: { crew: 'x' } }));
    expect(bad.ok && bad.value.movieInfo).toBeNull();
    const frac = await run(body({ runtime: 90.5, credits: { crew: [{ job: 'Director', name: 'A' }] } }));
    expect(frac.ok && frac.value.movieInfo).toEqual({ directors: ['A'] });
  });

  it('TVは監督・上映時間を読まない', async () => {
    const s = setup(async () => jsonResponse({ id: 7, name: 'x', runtime: 30, credits: { crew: [{ job: 'Director', name: 'A' }] } }));
    const r = await s.adapter.execute({ kind: 'providersAndTrailer', mediaType: 'tv', id: 7 });
    expect(r.ok && r.value.movieInfo).toBeNull();
  });

  it('同じ本体の詳細: genres→genreIds、種類別の題名キーで照合、不正はdetailsだけnull（他の部は保持）', async () => {
    const full = await run(body({
      title: '新題名', original_title: 'New', overview: 'あらすじ', poster_path: '/p.jpg', release_date: '2020-01-02',
      genres: [{ id: 16, name: 'アニメ' }, { id: 18, name: 'ドラマ' }], origin_country: ['JP'], vote_average: 7.5, vote_count: 100,
    }));
    expect(full.ok && full.value.details).toEqual({
      mediaType: 'movie', id: 7, title: '新題名', originalTitle: 'New', overview: 'あらすじ', posterPath: '/p.jpg', date: '2020-01-02',
      genreIds: [16, 18], originCountries: ['JP'], adult: false, voteAverage: 7.5, voteCount: 100,
    });
    // tvの応答（nameのみ）をmovieとして読まない・genresの不正・adultの型不正
    for (const o of [{ title: undefined, name: 'tv' }, { genres: [{ id: 'x' }] }, { genres: 'x' }, { adult: 'no' }]) {
      const r = await run(body(o));
      expect(r.ok && r.value.details).toBeNull();
      expect(r.ok && r.value.youtubeTrailerId).toBe('enTrailer01');
    }
  });

  it('前回の単社保証を新複合応答でも維持（他社・不明混在・JPなし・US無視）', async () => {
    const mixed = await run(body({
      'watch/providers': {
        results: {
          US: { flatrate: [{ provider_id: 99, provider_name: 'Netflix' }] },
          JP: { flatrate: [{ provider_id: 8, provider_name: 'Netflix' }, { provider_id: 555, provider_name: 'Other' }, { provider_id: 556 }] },
        },
      },
    }));
    expect(mixed.ok && mixed.value.watchProviders?.jpFlatrateProviders).toEqual([{ id: 8, name: 'Netflix' }, { id: 555, name: 'Other' }, { id: 556, name: null }]);
    expect(mixed.ok && soleJpServiceFromWatchProviders(mixed.value.watchProviders, [8])).toBeNull();
    const usOnly = await run(body({ 'watch/providers': { results: { US: { flatrate: [{ provider_id: 8, provider_name: 'Netflix' }] } } } }));
    expect(usOnly.ok && usOnly.value.watchProviders?.jpFlatrateProviders).toEqual([]);
    expect(usOnly.ok && soleJpServiceFromWatchProviders(usOnly.value.watchProviders, [8])).toBeNull();
    const ads = await run(body({ 'watch/providers': { results: { JP: { flatrate: [{ provider_id: 8, provider_name: 'Netflix basic with Ads' }] } } } }));
    expect(ads.ok && soleJpServiceFromWatchProviders(ads.value.watchProviders, [8])).toBeNull();
  });

  it('トップid不一致・非オブジェクトは全体schemaエラー', async () => {
    for (const b of [body({ id: 8 }), body({ id: '7' }), [], null]) {
      const r = await run(b);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.kind).toBe('schema');
    }
  });

  it('watch/providers部の欠落・不正・サブid不一致はその部だけnull（予告は保持）', async () => {
    const bad = [
      undefined,
      null,
      [],
      { results: null },
      { id: 8, results: { JP: { flatrate: [{ provider_id: 8, provider_name: 'Netflix' }] } } },
      { results: { JP: { flatrate: [{ provider_id: 'x' }] } } },
      { results: { JP: { flatrate: 'Netflix' } } },
      { results: { JP: [] } },
    ];
    for (const wp of bad) {
      const r = await run(body({ 'watch/providers': wp }));
      expect(r.ok && r.value.watchProviders).toBeNull();
      expect(r.ok && r.value.youtubeTrailerId).toBe('enTrailer01');
    }
    const sameId = await run(body({ 'watch/providers': { id: 7, results: { JP: { flatrate: [{ provider_id: 8, provider_name: 'Netflix' }] } } } }));
    expect(sameId.ok && soleJpServiceFromWatchProviders(sameId.value.watchProviders, [8])).toBe('netflix');
  });

  it('videos部の欠落・不正・サブid不一致は予告だけnull（単社は保持）', async () => {
    for (const videos of [undefined, null, [], { results: null }, { results: {} }, { id: 8, results: [vid({})] }, { results: Array(501).fill(vid({})) }]) {
      const r = await run(body({ videos }));
      expect(r.ok && r.value.youtubeTrailerId).toBeNull();
      expect(r.ok && r.value.trailerChecked).toBe(false); // 予告なしの確認ではなく未確認
      expect(r.ok && soleJpServiceFromWatchProviders(r.value.watchProviders, [8])).toBe('netflix');
    }
    const empty = await run(body({ videos: { results: [] } }));
    expect(empty.ok && empty.value.trailerChecked).toBe(true);
  });

  it('動画の優先: 日本語Trailer→日本語Teaser→英語Trailer→英語Teaser→その他Trailer（他言語Teaserは不可）', async () => {
    const pick = async (results: unknown[]) => {
      const r = await run(body({ videos: { id: 7, results } }));
      return r.ok ? r.value.youtubeTrailerId : 'ERR';
    };
    const jaT = vid({ iso_639_1: 'ja', key: 'jaTrailer01' });
    const jaS = vid({ iso_639_1: 'ja', type: 'Teaser', key: 'jaTeaser001' });
    const enT = vid({ key: 'enTrailer01' });
    const enS = vid({ type: 'Teaser', key: 'enTeaser001' });
    const frT = vid({ iso_639_1: 'fr', key: 'frTrailer01' });
    const frS = vid({ iso_639_1: 'fr', type: 'Teaser', key: 'frTeaser001' });
    expect(await pick([frT, enS, enT, jaS, jaT])).toBe('jaTrailer01');
    expect(await pick([frT, enS, enT, jaS])).toBe('jaTeaser001');
    expect(await pick([frT, enS, enT])).toBe('enTrailer01');
    expect(await pick([frT, enS])).toBe('enTeaser001');
    expect(await pick([frS, frT])).toBe('frTrailer01');
    expect(await pick([frS])).toBeNull();
    expect(await pick([vid({ iso_639_1: 'ja', type: 'Teaser', official: false })])).toBeNull();
  });

  it('公式YouTube予告のみ・厳密11文字キー・日本語優先・URL不可', async () => {
    const pick = async (results: unknown[]) => {
      const r = await run(body({ videos: { id: 7, results } }));
      return r.ok ? r.value.youtubeTrailerId : 'ERR';
    };
    expect(await pick([vid({ key: 'enTrailer01' }), vid({ iso_639_1: 'ja', key: 'jaTrailer01' })])).toBe('jaTrailer01');
    expect(await pick([vid({ key: 'enTrailer01' }), vid({ key: 'enTrailer02' })])).toBe('enTrailer01');
    expect(await pick([])).toBeNull();
    const rejected = [
      vid({ site: 'Vimeo' }),
      vid({ site: 'youtube' }),
      vid({ type: 'Teaser', iso_639_1: 'fr' }),
      vid({ type: 'Clip' }),
      vid({ official: false }),
      vid({ official: 'true' }),
      vid({ official: undefined }),
      vid({ key: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }),
      vid({ key: 'youtu.be/dQw' }),
      vid({ key: 'dQw4w9WgXc' }),
      vid({ key: 'dQw4w9WgXcQQ' }),
      vid({ key: ' dQw4w9WgXc' }),
      vid({ key: 'dQw4w9WgXc\n' }),
      vid({ key: 'dQw4w9WgXcＱ' }),
      vid({ key: 'dQw4w9WgXc.' }),
      vid({ key: 11 }),
      null,
      'dQw4w9WgXcQ',
    ];
    expect(await pick(rejected)).toBeNull();
    // 不正な項目は飛ばし、後ろの正しい公式予告を選ぶ。
    expect(await pick([...rejected, vid({ key: 'a_B-c9D0e1F' })])).toBe('a_B-c9D0e1F');
  });

  it('既存watchProviders要求は従来の個別endpoint・形のまま', async () => {
    const s = setup(async () => jsonResponse({ id: 7, results: { JP: { flatrate: [{ provider_id: 8, provider_name: 'Netflix' }] } } }));
    const w = await s.adapter.execute({ kind: 'watchProviders', mediaType: 'movie', id: 7 });
    expect(String(s.fetch.mock.calls[0]![0])).toBe('https://api.themoviedb.org/3/movie/7/watch/providers');
    expect(w.ok && w.value).toEqual({ mediaType: 'movie', id: 7, jpFlatrateProviderIds: [8], jpFlatrateProviders: [{ id: 8, name: 'Netflix' }] });
  });
});
