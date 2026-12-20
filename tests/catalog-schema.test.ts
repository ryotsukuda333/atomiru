import { describe, expect, it } from 'vitest';
import {
  buildPosterUrl,
  getFreshness,
  MAX_CATALOG_BYTES,
  parseCatalogJson,
  validateCatalog,
  type Catalog,
} from '../src/domain/index';
import {
  DEMO_ITEM_COUNT,
  isDemoCatalog,
  isDemoWorkId,
  makeDemoCatalog,
} from '../src/demo/catalog';

const NOW = Date.parse('2026-12-03T03:00:00+09:00');

function clone(c: Catalog): Record<string, unknown> {
  return JSON.parse(JSON.stringify(c)) as Record<string, unknown>;
}
function items(c: Record<string, unknown>): Record<string, unknown>[] {
  return c['items'] as Record<string, unknown>[];
}
function rejects(c: unknown): void {
  const r = validateCatalog(c);
  expect(r.ok).toBe(false);
}

describe('makeDemoCatalog', () => {
  const demo = makeDemoCatalog(NOW);

  it('架空作品120件で検証を通る', () => {
    const r = validateCatalog(demo);
    expect(r.ok).toBe(true);
    expect(demo.items).toHaveLength(DEMO_ITEM_COUNT);
    expect(demo.items.every((w) => isDemoWorkId(w.id))).toBe(true);
    expect(isDemoCatalog(demo)).toBe(true);
    expect(demo.imageConfig).toBeNull();
    expect(getFreshness(demo, NOW).status).toBe('fresh');
    expect(demo.jobDateJst).toBe('2026-12-03');
  });

  it('映画/シリーズ/日本アニメ映画/日本アニメシリーズ・各種欠損を含む', () => {
    const w = demo.items;
    expect(w.some((x) => x.mediaType === 'movie' && !x.isJapaneseAnime)).toBe(true);
    expect(w.some((x) => x.mediaType === 'tv' && !x.isJapaneseAnime)).toBe(true);
    expect(w.some((x) => x.mediaType === 'movie' && x.isJapaneseAnime)).toBe(true);
    expect(w.some((x) => x.mediaType === 'tv' && x.isJapaneseAnime)).toBe(true);
    expect(w.some((x) => [...x.title].length > 150)).toBe(true);
    expect(w.some((x) => [...x.overview].length > 3000 && [...x.overview].length <= 4000)).toBe(true);
    expect(w.some((x) => x.overview === '')).toBe(true);
    expect(w.some((x) => x.posterPath === null)).toBe(true);
    expect(w.some((x) => /[ぁ-んァ-ン一-龯]/.test(x.title))).toBe(true);
    // 海外アニメは日本アニメに含めない
    expect(w.filter((x) => x.title.includes('海外アニメ')).every((x) => !x.isJapaneseAnime)).toBe(true);
    expect(w.filter((x) => x.title.includes('共同制作')).every((x) => x.isJapaneseAnime)).toBe(true);
  });

  it('識別用versionを外から渡せ、同じnowなら決定的', () => {
    expect(makeDemoCatalog(NOW, { version: 'demo-storybook' }).version).toBe('demo-storybook');
    expect(demo.version.startsWith('demo-')).toBe(true);
    expect(makeDemoCatalog(new Date(NOW))).toEqual(demo);
  });
});

describe('validateCatalog', () => {
  const base = makeDemoCatalog(NOW);

  it('非object・配列・nullを拒否', () => {
    for (const v of [null, undefined, 1, 'x', [], new Date()]) rejects(v);
  });

  it('旧/将来のschemaVersionを拒否', () => {
    for (const sv of [0, 2, '1']) rejects({ ...clone(base), schemaVersion: sv });
  });

  it('未知フィールド・__proto__を拒否', () => {
    rejects({ ...clone(base), extra: 1 });
    rejects(JSON.parse(JSON.stringify(base).replace('{"schemaVersion"', '{"__proto__":{"x":1},"schemaVersion"')));
    const c = clone(base);
    items(c)[0] = { ...items(c)[0], html: '<b>' };
    rejects(c);
  });

  it('JP/ja-JP以外を拒否', () => {
    rejects({ ...clone(base), region: 'US' });
    rejects({ ...clone(base), language: 'en-US' });
    rejects({ ...clone(base), providerIds: { movie: [], tv: [1] } });
  });

  it('累積1000件までは受理し、1001件以上を拒否', () => {
    const c = clone(base);
    const first = items(c)[0];
    const extra = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ ...first, overview: '', id: 950000000 + i, key: `movie:${950000000 + i}` }));
    const n0 = items(c).length;
    c['items'] = [...items(c), ...extra(1000 - n0)];
    expect(items(c)).toHaveLength(1000);
    expect(validateCatalog(c).ok).toBe(true);
    c['items'] = [...items(c), { ...first, overview: '', id: 960000000, key: 'movie:960000000' }];
    expect(items(c)).toHaveLength(1001);
    rejects(c);
  });

  it('1MiB超を拒否（件数・文字数は範囲内でも）', () => {
    const c = clone(base);
    const big = 'あ'.repeat(4000); // 12000 bytes
    c['items'] = items(c).map((w) => ({ ...w, overview: big }));
    const r = validateCatalog(c);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join()).toContain(String(MAX_CATALOG_BYTES));
    expect(parseCatalogJson(JSON.stringify(c)).ok).toBe(false);
  });

  it('文字数上限（title 300 / overview 4000）', () => {
    const c1 = clone(base);
    items(c1)[0]!['title'] = 'あ'.repeat(301);
    rejects(c1);
    const c2 = clone(base);
    items(c2)[0]!['overview'] = 'あ'.repeat(4001);
    rejects(c2);
    const ok = clone(base);
    items(ok)[0]!['title'] = '𠮷'.repeat(300); // サロゲートペアは1文字
    expect(validateCatalog(ok).ok).toBe(true);
  });

  it('重複key・key/id/type不一致を拒否', () => {
    const dup = clone(base);
    items(dup)[1] = { ...items(dup)[0] };
    rejects(dup);
    const mismatch = (patch: Record<string, unknown>): void => {
      const c = clone(base);
      items(c)[0] = { ...items(c)[0], ...patch };
      rejects(c);
    };
    mismatch({ key: 'tv:900000001' });
    mismatch({ id: 900000999 });
    mismatch({ mediaType: 'tv' });
    mismatch({ mediaType: 'person', key: 'person:900000001' });
    mismatch({ id: 0, key: 'movie:0' });
    mismatch({ id: '900000001' });
    mismatch({ key: 'movie:0900000001' });
    mismatch({ isJapaneseAnime: null });
    mismatch({ genreIds: [1, 1] });
    mismatch({ genreIds: [-1] });
    mismatch({ year: 20.5 });
    mismatch({ title: null });
    mismatch({ title: 'a\u0000b' });
    mismatch({ title: 'a\uD800b' });
  });

  it('ISO日時と source<=fresh<=expires、72h・24h上限、jobDate一致', () => {
    const patch = (p: Record<string, unknown>): Record<string, unknown> => ({ ...clone(base), ...p });
    rejects(patch({ sourceFetchedAt: '2026-12-03 03:00' }));
    rejects(patch({ expiresAt: '2026-12-03T03:00:00' }));
    rejects(patch({ freshUntil: '2026-13-01T00:00:00Z' }));
    rejects(patch({ freshUntil: new Date(NOW - 1).toISOString() }));
    rejects(patch({ expiresAt: new Date(NOW + 72 * 3600_000 + 1).toISOString() }));
    rejects(patch({ freshUntil: new Date(NOW + 24 * 3600_000 + 1).toISOString() }));
    rejects(patch({ expiresAt: new Date(NOW + 3600_000).toISOString() })); // fresh > expires
    rejects(patch({ publishPreparedAt: new Date(NOW - 1).toISOString() }));
    rejects(patch({ jobDateJst: '2026-12-02' }));
    rejects(patch({ jobDateJst: '2026-02-30' }));
    expect(validateCatalog(patch({ expiresAt: new Date(NOW + 72 * 3600_000).toISOString() })).ok).toBe(true);
  });

  it('期限切れの版も構造としては有効（鮮度はgetFreshnessで判定）', () => {
    const old = makeDemoCatalog(NOW - 100 * 3600_000);
    expect(validateCatalog(old).ok).toBe(true);
    expect(getFreshness(old, NOW).status).toBe('expired');
  });

  describe('画像', () => {
    const cfg = {
      secureBaseUrl: 'https://image.tmdb.org/t/p/',
      posterSize: 'w342',
      fetchedAt: '2026-12-03T03:00:00+09:00',
      expiresAt: '2027-04-01T03:00:00+09:00',
    };

    it('許可済みhost/path/サイズの設定とnullを受理し、URLを組める', () => {
      const r = validateCatalog({ ...clone(base), imageConfig: cfg });
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(buildPosterUrl(r.catalog.imageConfig, '/abc_DEF-1.jpg')).toBe('https://image.tmdb.org/t/p/w342/abc_DEF-1.jpg');
        expect(buildPosterUrl(r.catalog.imageConfig, null)).toBeNull();
      }
      expect(buildPosterUrl(null, '/a.jpg')).toBeNull();
    });

    it.each([
      { secureBaseUrl: 'http://image.tmdb.org/t/p/' },
      { secureBaseUrl: 'https://evil.example/t/p/' },
      { secureBaseUrl: 'https://image.tmdb.org.evil.example/t/p/' },
      { secureBaseUrl: 'https://image.tmdb.org/t/p/../x/' },
      { secureBaseUrl: 'https://image.tmdb.org/t/p/?q=1' },
      { secureBaseUrl: 'https://user@image.tmdb.org/t/p/' },
      { secureBaseUrl: 'https://image.tmdb.org/other/' },
      { posterSize: 'w999' },
      { posterSize: 'original/../x' },
      { expiresAt: '2027-12-01T00:00:00Z' },
      { extra: 1 },
    ])('不正なimageConfig %j を拒否', (p) => {
      rejects({ ...clone(base), imageConfig: { ...cfg, ...p } });
    });

    it.each([
      'https://evil.example/a.jpg',
      '//evil.example/a.jpg',
      'a.jpg',
      '/../a.jpg',
      '/dir/a.jpg',
      '/a.jpg?x=1',
      '/a.jpg#x',
      '/a%2F.jpg',
      '/a.svg',
      '/a.jpg\n',
      'javascript:alert(1)',
      '',
    ])('不正なposterPath %j を拒否', (posterPath) => {
      const c = clone(base);
      items(c)[0] = { ...items(c)[0], posterPath };
      rejects(c);
      expect(buildPosterUrl({ ...cfg, posterSize: 'w342' } as never, posterPath)).toBeNull();
    });
  });

  it('本文はHTMLとして解釈せずそのまま保持', () => {
    const c = clone(base);
    const html = '<img src=x onerror=alert(1)><script>alert(1)</script>&amp;';
    items(c)[0]!['overview'] = html;
    items(c)[0]!['title'] = '<b>太字</b>';
    const r = validateCatalog(c);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.catalog.items[0]!.overview).toBe(html);
      expect(r.catalog.items[0]!.title).toBe('<b>太字</b>');
    }
  });

  it('JSON文字列: 巨大・不正JSONを拒否、正常は受理', () => {
    expect(parseCatalogJson('{').ok).toBe(false);
    expect(parseCatalogJson(' '.repeat(MAX_CATALOG_BYTES + 1)).ok).toBe(false);
    expect(parseCatalogJson(JSON.stringify(base)).ok).toBe(true);
  });

  it('成功時は入力と独立した新しいオブジェクト', () => {
    const c = clone(base);
    const r = validateCatalog(c);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.catalog).toEqual(base);
      expect(r.catalog).not.toBe(c);
    }
  });
});
