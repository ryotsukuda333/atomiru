import { describe, expect, it } from 'vitest';
import { parseCatalogJson, utf8ByteLength, MAX_CATALOG_BYTES } from '../src/domain/validate';
import { buildCatalog, toImageConfig, type BuildCatalogInput, type SlotPages } from '../worker/catalog-builder';
import type { DiscoverItem, DiscoverPage } from '../worker/types';

// すべて架空の合成データ（上流の生応答ではない）。
const SRC = Date.parse('2026-12-08T18:00:00Z'); // JST 2026-12-09 03:00
const ANIM = 16;

function item(p: Partial<DiscoverItem> & Pick<DiscoverItem, 'id' | 'mediaType'>): DiscoverItem {
  return {
    title: `架空${p.id}`,
    originalTitle: null,
    overview: 'あらすじ',
    posterPath: null,
    date: '2021-04-01',
    genreIds: [],
    originCountries: null,
    adult: false,
    voteAverage: null,
    voteCount: null,
    ...p,
  };
}

function page(mediaType: 'movie' | 'tv', results: DiscoverItem[]): DiscoverPage {
  return { mediaType, page: 1, totalPages: 1, totalResults: results.length, results, beyondLastPage: false };
}

function input(slots: SlotPages[], extra: Partial<BuildCatalogInput> = {}): BuildCatalogInput {
  return {
    sourceFetchedAt: SRC,
    publishPreparedAt: SRC + 60_000,
    jobDateJst: '2026-12-09',
    providerIds: { movie: [8], tv: [8] },
    animationGenreId: ANIM,
    imageConfig: null,
    slots,
    ...extra,
  };
}

describe('buildCatalog: 分類と重複除去', () => {
  it('全枠を結合しkeyで重複除去、国籍欠損はJP枠由来だけ日本アニメ', async () => {
    const r = await buildCatalog(
      input([
        {
          slot: 'movie',
          pages: [
            page('movie', [
              item({ id: 1, mediaType: 'movie', genreIds: [ANIM] }), // 国籍不明だがJP枠にもある→アニメ
              item({ id: 2, mediaType: 'movie', genreIds: [ANIM] }), // 国籍不明・JP枠なし→除外
              item({ id: 3, mediaType: 'movie', genreIds: [28] }), // 非Animation→映画
            ]),
          ],
        },
        {
          slot: 'tv',
          pages: [
            page('tv', [
              item({ id: 1, mediaType: 'tv', genreIds: [ANIM], originCountries: ['US'] }), // 明確に非JP→false
              item({ id: 2, mediaType: 'tv', genreIds: [ANIM], originCountries: ['JP'] }), // JP→true
            ]),
          ],
        },
        { slot: 'animeMovie', pages: [page('movie', [item({ id: 1, mediaType: 'movie', genreIds: [ANIM] })])] },
        {
          slot: 'animeTv',
          pages: [
            page('tv', [
              item({ id: 2, mediaType: 'tv', genreIds: [ANIM], originCountries: ['JP'] }),
              item({ id: 9, mediaType: 'tv', genreIds: [ANIM], originCountries: ['KR'] }), // JP枠と国籍が矛盾→除外
            ]),
          ],
        },
      ]),
    );
    if (!r.ok) throw new Error(r.detail);
    const byKey = Object.fromEntries(r.catalog.items.map((w) => [w.key, w.isJapaneseAnime]));
    expect(byKey).toEqual({ 'movie:1': true, 'movie:3': false, 'tv:1': false, 'tv:2': true });
    expect(r.catalog.items.map((w) => w.key)).toEqual(['movie:1', 'movie:3', 'tv:1', 'tv:2']);
    expect(r.excluded.duplicate).toBe(2);
    expect(r.excluded.unknownAnimation).toBe(2);
  });

  it('一般枠とJP枠で明示国籍が食い違うkeyは除外', async () => {
    const r = await buildCatalog(
      input([
        { slot: 'tv', pages: [page('tv', [item({ id: 5, mediaType: 'tv', genreIds: [ANIM], originCountries: ['JP'] }), item({ id: 6, mediaType: 'tv' })])] },
        { slot: 'animeTv', pages: [page('tv', [item({ id: 5, mediaType: 'tv', genreIds: [ANIM], originCountries: ['US'] })])] },
      ]),
    );
    if (!r.ok) throw new Error(r.detail);
    expect(r.catalog.items.map((w) => w.key)).toEqual(['tv:6']);
  });

  it('重複keyのgenreは全出現を統合: 一般枠genreIds=[]でもJP枠のAnimation根拠を捨てない（枠順に依らない）', async () => {
    const general = { slot: 'tv' as const, pages: [page('tv', [item({ id: 7, mediaType: 'tv', title: '一般枠の本文', genreIds: [] })])] };
    const jp = { slot: 'animeTv' as const, pages: [page('tv', [item({ id: 7, mediaType: 'tv', title: 'JP枠の本文', genreIds: [ANIM] })])] };
    for (const [slots, title] of [[[general, jp], '一般枠の本文'], [[jp, general], 'JP枠の本文']] as const) {
      const r = await buildCatalog(input([...slots]));
      if (!r.ok) throw new Error(r.detail);
      expect(r.catalog.items).toHaveLength(1);
      expect(r.catalog.items[0]).toMatchObject({ key: 'tv:7', isJapaneseAnime: true, genreIds: [ANIM], title });
      expect(r.excluded.duplicate).toBe(1);
    }
    // genreの和集合（重複なし・最初の出現順）
    const r2 = await buildCatalog(
      input([
        { slot: 'movie', pages: [page('movie', [item({ id: 8, mediaType: 'movie', genreIds: [28, 12] })])] },
        { slot: 'animeMovie', pages: [page('movie', [item({ id: 8, mediaType: 'movie', genreIds: [ANIM, 28] })])] },
      ]),
    );
    if (!r2.ok) throw new Error(r2.detail);
    expect(r2.catalog.items[0]).toMatchObject({ key: 'movie:8', genreIds: [28, 12, ANIM], isJapaneseAnime: true });
  });

  it('重複keyのどれか1つでもadult=trueなら除外（最初の出現がfalseでも）', async () => {
    const r = await buildCatalog(
      input([
        { slot: 'movie', pages: [page('movie', [item({ id: 1, mediaType: 'movie', adult: false }), item({ id: 2, mediaType: 'movie' })])] },
        { slot: 'animeMovie', pages: [page('movie', [item({ id: 1, mediaType: 'movie', genreIds: [ANIM], adult: true })])] },
      ]),
    );
    if (!r.ok) throw new Error(r.detail);
    expect(r.catalog.items.map((w) => w.key)).toEqual(['movie:2']);
    expect(r.excluded.adult).toBe(1);
  });

  it('文字/画像欠損は正本どおり（原題→空文字、不正パス→null）。adultと制御文字は丸ごと除外', async () => {
    const r = await buildCatalog(
      input([
        {
          slot: 'movie',
          pages: [
            page('movie', [
              item({ id: 1, mediaType: 'movie', title: '', originalTitle: 'Original', posterPath: 'https://evil.example/x.jpg' }),
              item({ id: 2, mediaType: 'movie', title: null, originalTitle: null, overview: null, posterPath: '/ok_1.jpg', date: '' }),
              item({ id: 3, mediaType: 'movie', adult: true }),
              item({ id: 4, mediaType: 'movie', title: 'bad\u0007title' }),
              item({ id: 5, mediaType: 'movie', posterPath: '/../x.jpg' }),
            ]),
          ],
        },
      ]),
    );
    if (!r.ok) throw new Error(r.detail);
    const [a, b, c] = r.catalog.items;
    expect(a).toMatchObject({ key: 'movie:1', title: 'Original', posterPath: null, year: 2021 });
    expect(b).toMatchObject({ key: 'movie:2', title: '', overview: '', posterPath: '/ok_1.jpg', year: null });
    expect(c).toMatchObject({ key: 'movie:5', posterPath: null });
    expect(r.excluded.adult).toBe(1);
    expect(r.excluded.invalid).toBe(1);
  });

  it('全体0件は公開しない', async () => {
    const r = await buildCatalog(input([{ slot: 'movie', pages: [page('movie', [])] }]));
    expect(r).toMatchObject({ ok: false, reason: 'empty' });
  });

  it('jobDateJstとsourceFetchedAtのJST日付不一致・枠と種別の不一致は拒否', async () => {
    expect(await buildCatalog(input([], { jobDateJst: '2026-12-08' }))).toMatchObject({ ok: false, reason: 'invalid_input' });
    expect(await buildCatalog(input([{ slot: 'animeTv', pages: [page('movie', [])] }]))).toMatchObject({ ok: false, reason: 'invalid_input' });
  });
});

describe('buildCatalog: 上限とmetadata', () => {
  it('最大200件・超過は件数として記録', async () => {
    const results = Array.from({ length: 230 }, (_, i) => item({ id: i + 1, mediaType: 'movie' }));
    const r = await buildCatalog(input([{ slot: 'movie', pages: [page('movie', results)] }]));
    if (!r.ok) throw new Error(r.detail);
    expect(r.catalog.items).toHaveLength(200);
    expect(r.excluded.overItemLimit).toBe(30);
  });

  it('UTF-8全体1MiB: 超過作品は切り詰めず丸ごと除外し、本文・metadataが一致', async () => {
    const longOverview = 'あ'.repeat(4000); // 12,000 bytes
    const results = Array.from({ length: 200 }, (_, i) => item({ id: i + 1, mediaType: 'tv', overview: longOverview }));
    const r = await buildCatalog(input([{ slot: 'tv', pages: [page('tv', results)] }]));
    if (!r.ok) throw new Error(r.detail);
    expect(r.excluded.overByteLimit).toBeGreaterThan(0);
    expect(r.catalog.items.length + r.excluded.overByteLimit).toBe(200);
    expect(r.catalog.items.every((w) => w.overview === longOverview)).toBe(true);
    expect(utf8ByteLength(r.body)).toBeLessThanOrEqual(MAX_CATALOG_BYTES);
    expect(r.metadata.byteLength).toBe(utf8ByteLength(r.body));
    const parsed = parseCatalogJson(r.body);
    expect(parsed.ok).toBe(true);
  });

  it('metadataは本文と100%同じ版。version/日付/期限が一致し1024bytes以内', async () => {
    const r = await buildCatalog(input([{ slot: 'movie', pages: [page('movie', [item({ id: 1, mediaType: 'movie' })])] }]));
    if (!r.ok) throw new Error(r.detail);
    const body = JSON.parse(r.body) as Record<string, unknown>;
    for (const f of ['version', 'jobDateJst', 'region', 'sourceFetchedAt', 'freshUntil', 'expiresAt', 'schemaVersion'] as const) {
      expect(r.metadata[f]).toBe(body[f]);
    }
    expect(r.metadata.expiresAt).toBe('2026-12-11T18:00:00.000Z');
    expect(r.metadata.freshUntil).toBe('2026-12-09T18:00:00.000Z');
    expect(utf8ByteLength(JSON.stringify(r.metadata))).toBeLessThanOrEqual(1024);
    // 同じ入力は同じversion（決定的）
    const r2 = await buildCatalog(input([{ slot: 'movie', pages: [page('movie', [item({ id: 1, mediaType: 'movie' })])] }]));
    expect(r2.ok && r2.metadata.version).toBe(r.metadata.version);
  });
});

describe('toImageConfig: 画像host', () => {
  it('許可されたHTTPSベースと一覧にあるサイズだけ', () => {
    const ok = toImageConfig({ secureBaseUrl: 'https://image.tmdb.org/t/p/', posterSizes: ['w92', 'w342', 'original'] }, SRC);
    expect(ok).toEqual({
      secureBaseUrl: 'https://image.tmdb.org/t/p/',
      posterSize: 'w342',
      fetchedAt: '2026-12-08T18:00:00.000Z',
      expiresAt: new Date(SRC + 150 * 86_400_000).toISOString(),
    });
    for (const base of ['http://image.tmdb.org/t/p/', 'https://evil.example/t/p/', 'https://image.tmdb.org.evil.example/t/p/', 'https://image.tmdb.org/x/']) {
      expect(toImageConfig({ secureBaseUrl: base, posterSizes: ['w342'] }, SRC)).toBeNull();
    }
    expect(toImageConfig({ secureBaseUrl: 'https://image.tmdb.org/t/p/', posterSizes: ['w9999'] }, SRC)).toBeNull();
  });
});
