import { describe, expect, it, vi } from 'vitest';
import { makeDemoCatalog } from '../src/demo/catalog';
import { normalizeRating, parseCatalogJson, validateCatalog, type Catalog } from '../src/domain/index';
import { OVERVIEW_UNAVAILABLE, RATING_PENDING_TEXT, ratingTier, ratingView, starMedal } from '../src/ui/format';
import appSource from '../src/ui/app.ts?raw';
import { LOCAL_NOTES_PATH, loadLocalNotes, MAX_LOCAL_NOTE_CHARS, parseLocalNotes } from '../src/ui/local-notes';
import { buildCatalog } from '../worker/catalog-builder';
import { createTmdbAdapter } from '../worker/tmdb-adapter';
import type { DiscoverItem, FetchPort } from '../worker/types';
import infoSource from '../src/ui/info.ts?raw';

const NOW = Date.parse('2026-12-03T03:00:00+09:00');
const SRC = Date.parse('2026-12-08T18:00:00Z');

function plain(c: Catalog): Record<string, unknown> {
  return JSON.parse(JSON.stringify(c)) as Record<string, unknown>;
}
function firstItem(c: Record<string, unknown>): Record<string, unknown> {
  return (c['items'] as Record<string, unknown>[])[0]!;
}

describe('評価: スキーマ', () => {
  it('評価の無い旧カタログはそのまま通り、評価フィールドを生やさない', () => {
    const demo = makeDemoCatalog(NOW);
    const r = validateCatalog(plain(demo));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.catalog.items.every((w) => !('voteAverage' in w) && !('voteCount' in w))).toBe(true);
  });

  it('有効な対は往復で保たれる', () => {
    const c = plain(makeDemoCatalog(NOW));
    Object.assign(firstItem(c), { voteAverage: 7.8, voteCount: 1234 });
    const r = parseCatalogJson(JSON.stringify(c));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.catalog.items[0]).toMatchObject({ voteAverage: 7.8, voteCount: 1234 });
      const again = parseCatalogJson(JSON.stringify(r.catalog));
      expect(again.ok && again.catalog.items[0]).toMatchObject({ voteAverage: 7.8, voteCount: 1234 });
    }
  });

  it.each([
    [{ voteAverage: 7.8 }],
    [{ voteCount: 10 }],
    [{ voteAverage: 7.85, voteCount: 10 }],
    [{ voteAverage: 11, voteCount: 10 }],
    [{ voteAverage: -1, voteCount: 10 }],
    [{ voteAverage: '7.8', voteCount: 10 }],
    [{ voteAverage: 7.8, voteCount: 0 }],
    [{ voteAverage: 7.8, voteCount: 1.5 }],
    [{ voteAverage: null, voteCount: null }],
    [{ rating: 7 }],
  ])('不正な評価は厳格に拒否: %o', (patch) => {
    const c = plain(makeDemoCatalog(NOW));
    Object.assign(firstItem(c), patch);
    expect(validateCatalog(c).ok).toBe(false);
  });

  it('normalizeRating: 欠落・不正・0件は省略、平均は小数1桁に丸める', () => {
    expect(normalizeRating(7.834, 120)).toEqual({ voteAverage: 7.8, voteCount: 120 });
    expect(normalizeRating(0, 0)).toBeUndefined();
    expect(normalizeRating(8, 0)).toBeUndefined();
    expect(normalizeRating(null, 5)).toBeUndefined();
    expect(normalizeRating(Number.NaN, 5)).toBeUndefined();
    expect(normalizeRating(10.5, 5)).toBeUndefined();
    expect(normalizeRating(7, 2.5)).toBeUndefined();
    expect(normalizeRating(7, undefined)).toBeUndefined();
  });
});

describe('評価: アダプター→ビルダー', () => {
  it('vote_average/vote_countを読み、不正値でも作品は残す', async () => {
    const fetch = vi.fn<FetchPort>(async () =>
      new Response(
        JSON.stringify({
          page: 1,
          total_pages: 1,
          total_results: 3,
          results: [
            { id: 1, title: 'a', genre_ids: [], vote_average: 7.8, vote_count: 1234 },
            { id: 2, title: 'b', genre_ids: [], vote_average: 'x', vote_count: null },
            { id: 3, title: 'c', genre_ids: [] },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json;charset=utf-8' } },
      ),
    );
    const adapter = createTmdbAdapter({ fetch, apiToken: 'test-token-not-secret-000000', now: () => NOW });
    const r = await adapter.execute({ kind: 'discover', mediaType: 'movie', providerId: 8, page: 1 });
    if (!r.ok) throw new Error(r.error.message);
    expect(r.value.results.map((x) => [x.voteAverage, x.voteCount])).toEqual([[7.8, 1234], [null, null], [null, null]]);
  });

  it('ビルダーは有効な対だけを載せ、出力は検証を通る', async () => {
    const base = (id: number, voteAverage: number | null, voteCount: number | null): DiscoverItem => ({
      mediaType: 'movie', id, title: `架空${id}`, originalTitle: null, overview: '', posterPath: null,
      date: '2021-01-01', genreIds: [18], originCountries: null, adult: false, voteAverage, voteCount,
    });
    const r = await buildCatalog({
      sourceFetchedAt: SRC,
      publishPreparedAt: SRC + 60_000,
      jobDateJst: '2026-12-09',
      providerIds: { movie: [8], tv: [8] },
      animationGenreId: 16,
      imageConfig: null,
      slots: [
        {
          slot: 'movie',
          pages: [
            {
              mediaType: 'movie', page: 1, totalPages: 1, totalResults: 4, beyondLastPage: false,
              results: [base(1, 7.84, 99), base(2, 0, 0), base(3, null, null), base(4, 12, 5)],
            },
          ],
        },
      ],
    });
    if (!r.ok) throw new Error(r.detail);
    const [a, b, c, d] = r.catalog.items;
    expect(a).toMatchObject({ voteAverage: 7.8, voteCount: 99 });
    for (const w of [b, c, d]) expect(w && ('voteAverage' in w || 'voteCount' in w)).toBe(false);
    expect(validateCatalog(JSON.parse(JSON.stringify(r.catalog))).ok).toBe(true);
  });
});

describe('評価: 表示文字列', () => {
  it('評価ありだけ表示し、件数は短く・説明は完全', () => {
    expect(ratingView({})).toBeNull();
    expect(ratingView({ voteAverage: 7.8 })).toBeNull();
    expect(ratingView({ voteAverage: 7.8, voteCount: 1234 })).toEqual({
      score: 'TMDB 7.8/10',
      count: '1,234件',
      label: 'TMDB評価 10点中7.8（1,234件の評価）',
      stars: 2,
      medal: 'silver',
      starLabel: 'TMDB評価 星2つ（銀）',
      tier: 'silver',
      pending: false,
    });
    expect(ratingView({ voteAverage: 8, voteCount: 12_345 })?.count).toBe('1.2万件');
    expect(ratingView({ voteAverage: 8, voteCount: 12_345 })?.score).toBe('TMDB 8.0/10');
    expect(ratingView({ voteAverage: 0, voteCount: 0 })).toBeNull();
    expect(OVERVIEW_UNAVAILABLE).toMatch(/日本語のあらすじ/);
  });

  it('カード用の星ラベルには数値（点数・件数）を含めない', () => {
    for (const [a, n] of [[9.1, 40], [7.8, 1234], [5, 30], [9.9, 31]] as const) {
      const r = ratingView({ voteAverage: a, voteCount: n });
      expect(r?.starLabel).toMatch(/^TMDB評価 星[123]つ（[銀金]）$/);
      expect(r?.starLabel).not.toMatch(/\d\.\d|件|\/10/);
    }
  });
});

describe('評価: 星1〜3（★と★★は銀、★★★だけ金、空星なし）', () => {
  const s = (a: number, n: number) => {
    const r = ratingView({ voteAverage: a, voteCount: n });
    return r ? `${r.stars}:${r.medal}` : null;
  };
  it('既存tierと対応: 8.5以上かつ30件以上=★★★金、7.5以上かつ30件以上=★★銀、30件以上で7.5未満=★銀', () => {
    expect(s(8.5, 30)).toBe('3:gold');
    expect(s(10, 100_000)).toBe('3:gold');
    expect(s(8.4, 30)).toBe('2:silver');
    expect(s(7.5, 30)).toBe('2:silver');
    expect(s(7.4, 1000)).toBe('1:silver');
    expect(s(0.5, 30)).toBe('1:silver');
    expect(s(0.5, 1)).toBe('0:null');
  });
  it('1～29票は高得点でも星なし（評価保留）', () => {
    expect(s(9.9, 29)).toBe('0:null');
    expect(s(7.5, 1)).toBe('0:null');
  });
  it('★1の読み上げは銀で、銅の表現は使わない', () => {
    expect(ratingView({ voteAverage: 6, voteCount: 100 })?.starLabel).toBe('TMDB評価 星1つ（銀）');
    expect(ratingView({ voteAverage: 6, voteCount: 30 })?.starLabel).toBe('TMDB評価 星1つ（銀）');
    expect(infoSource).not.toMatch(/銅/);
  });
  it('未評価は星を出さない（null）', () => {
    expect(s(Number.NaN, 10)).toBeNull();
    expect(ratingView({ voteAverage: 8 })).toBeNull();
    expect(ratingView({ voteAverage: 8, voteCount: 0 })).toBeNull();
  });
  it('starMedalは格付けから直接対応する', () => {
    expect(starMedal('gold')).toEqual({ stars: 3, medal: 'gold' });
    expect(starMedal('silver')).toEqual({ stars: 2, medal: 'silver' });
    expect(starMedal(null)).toEqual({ stars: 1, medal: 'silver' });
  });
});

describe('評価: 格付け枠の閾値', () => {
  it('7.5以上かつ30件以上でsilver、8.5以上かつ30件以上でgold', () => {
    expect(ratingTier(7.4, 1000)).toBeNull();
    expect(ratingTier(7.5, 30)).toBe('silver');
    expect(ratingTier(8.4, 30)).toBe('silver');
    expect(ratingTier(8.5, 30)).toBe('gold');
    expect(ratingTier(10, 100_000)).toBe('gold');
  });
  it('29件以下は高得点でも枠なし', () => {
    expect(ratingTier(9.9, 29)).toBeNull();
    expect(ratingTier(7.5, 29)).toBeNull();
    expect(ratingView({ voteAverage: 9, voteCount: 5 })?.tier).toBeNull();
    expect(ratingView({ voteAverage: 9, voteCount: 30 })?.tier).toBe('gold');
  });
});

describe('評価: 利用規約の星の基準と実判定（取得値→normalizeRating→ratingView）', () => {
  const stars = (avg: unknown, n: unknown): number | null => {
    const r = normalizeRating(avg, n);
    return r ? (ratingView(r)?.stars ?? null) : null;
  };
  it('金: 30票以上で8.5以上（小数第2位を四捨五入した値で判定）', () => {
    expect(stars(8.5, 30)).toBe(3);
    expect(stars(8.45, 30)).toBe(3);
    expect(stars(10, 100_000)).toBe(3);
  });
  it('銀: 30票以上で7.5以上8.5未満', () => {
    expect(stars(8.449, 30)).toBe(2);
    expect(stars(8.4, 1000)).toBe(2);
    expect(stars(7.5, 30)).toBe(2);
    expect(stars(7.45, 30)).toBe(2);
  });
  it('★1（銀）: 30票以上で7.5未満', () => {
    expect(stars(7.449, 30)).toBe(1);
    expect(stars(0.5, 30)).toBe(1);
    expect(stars(7.4, 100_000)).toBe(1);
  });
  it('星なし（評価保留）: 1～29票は点数を問わず0', () => {
    expect(stars(10, 29)).toBe(0);
    expect(stars(9, 29)).toBe(0);
    expect(stars(9.9, 1)).toBe(0);
    expect(stars(0, 1)).toBe(0);
  });
  it('無印: 0票やデータ欠損', () => {
    expect(stars(9, 0)).toBeNull();
    expect(stars(undefined, 100)).toBeNull();
    expect(stars(8, null)).toBeNull();
    expect(stars(Number.NaN, 100)).toBeNull();
  });
  it('利用規約に目立つ小見出しと4段階の説明、各配信サービスの評価ではない旨を載せる', () => {
    expect(infoSource).toContain("h('h3', { class: 'rating-criteria-title' }, '3. 星の評価基準')");
    for (const s of [
      'アトミル独自の目安',
      '各配信サービスの評価ではありません',
      '10点満点。小数第2位を四捨五入して小数1桁',
      '★★★ 金: 投票数30票以上で、平均点8.5以上',
      '★★ 銀: 投票数30票以上で、平均点7.5以上8.5未満',
      '★ 銀: 投票数30票以上で、平均点7.5未満',
      '星なし（評価保留）: 投票数1～29票（点数は問わない）',
      '星なし: 投票数0票、または評価のデータがない',
    ]) {
      expect(infoSource).toContain(s);
    }
    expect(infoSource).not.toMatch(/帯/);
    expect(infoSource).not.toContain('投票数1～29票（点数は問わない）、または');
    // 本番公開時のお知らせは「リリースしました」の1件だけ（星の変更告知は載せない）。
    expect(infoSource).not.toContain("title: '投票数が少ない作品は星を表示しません'");
  });
});

describe('評価: 1～29票は星なし（評価保留）・30票の閾値境界', () => {
  it('29票9点: 星なし・読み上げなし、詳細の点数と件数は残し評価保留を明示', () => {
    expect(ratingView({ voteAverage: 9, voteCount: 29 })).toEqual({
      score: 'TMDB 9.0/10',
      count: '29件',
      label: `TMDB評価 10点中9.0（29件の評価）。${RATING_PENDING_TEXT}`,
      stars: 0,
      medal: null,
      starLabel: null,
      tier: null,
      pending: true,
    });
    expect(RATING_PENDING_TEXT).toContain('評価保留');
  });
  it('30票: 閾値どおり★★★金/★★銀/★銀（丸め後の値で判定）', () => {
    const at30 = (a: number) => {
      const r = ratingView({ voteAverage: a, voteCount: 30 });
      return r && `${r.stars}:${r.medal}:${r.pending}`;
    };
    expect(at30(9)).toBe('3:gold:false');
    expect(at30(8.5)).toBe('3:gold:false');
    expect(at30(8.4)).toBe('2:silver:false');
    expect(at30(7.5)).toBe('2:silver:false');
    expect(at30(7.4)).toBe('1:silver:false');
    expect(ratingView({ voteAverage: 9, voteCount: 30 })?.label).toBe('TMDB評価 10点中9.0（30件の評価）');
    const r = normalizeRating(8.45, 30);
    expect(r && ratingView(r)?.stars).toBe(3);
    const r2 = normalizeRating(7.449, 30);
    expect(r2 && ratingView(r2)?.stars).toBe(1);
  });
  it('1票・29票はどの点数でも星0・読み上げなし、0票・未取得は従来どおりnull', () => {
    for (const n of [1, 29]) {
      for (const a of [0, 5, 7.5, 8.5, 10]) {
        const r = ratingView({ voteAverage: a, voteCount: n });
        expect(r?.stars).toBe(0);
        expect(r?.medal).toBeNull();
        expect(r?.starLabel).toBeNull();
        expect(r?.pending).toBe(true);
      }
    }
    expect(ratingView({ voteAverage: 9, voteCount: 0 })).toBeNull();
    expect(ratingView({})).toBeNull();
  });
  it('カード右上は評価保留なら要素を作らず、詳細は星要素を省いて点数・件数と評価保留を出す', () => {
    const ribbon = appSource.slice(appSource.indexOf('private ratingRibbon('), appSource.indexOf('private netflixAnchor('));
    expect(ribbon).toContain('if (!r || r.pending || r.starLabel === null) return null;');
    const starsFn = appSource.slice(appSource.indexOf('private starsEl('), appSource.indexOf('private ratingRibbon('));
    expect(starsFn).toContain('if (r.stars === 0 || r.medal === null) return null;');
    const detail = appSource.slice(appSource.indexOf('private ratingEl('), appSource.indexOf('private renderDetail('));
    expect(detail).toContain('if (stars) el.append(stars);');
    expect(detail).toContain('RATING_PENDING_TEXT');
    expect(detail).toContain("'rating-score'");
    expect(detail).toContain("'rating-count'");
  });
});

describe('補足説明（local-notes）', () => {
  it('平坦なkey→stringだけを受け付け、不正項目は個別に捨てる', () => {
    const notes = parseLocalNotes({
      'movie:1': '  独自の説明  ',
      'tv:22': 'シリーズの説明',
      'movie:0': 'x',
      'anime:1': 'x',
      'movie:01': 'x',
      'tv:3': '',
      'tv:4': 5,
      'tv:5': { text: 'x' },
      'tv:6': 'a\u0000b',
      'tv:7': 'あ'.repeat(MAX_LOCAL_NOTE_CHARS + 1),
    });
    expect([...notes]).toEqual([
      ['movie:1', '独自の説明'],
      ['tv:22', 'シリーズの説明'],
    ]);
    expect(parseLocalNotes(null).size).toBe(0);
    expect(parseLocalNotes(['movie:1']).size).toBe(0);
    expect(parseLocalNotes('x').size).toBe(0);
  });

  it('同一オリジンへ1回だけ取得し、404・通信失敗・不正JSON・型違いは空', async () => {
    const ok = vi.fn<FetchPort>(async () =>
      new Response(JSON.stringify({ 'movie:1': '説明' }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
    expect([...(await loadLocalNotes(ok))]).toEqual([['movie:1', '説明']]);
    expect(ok).toHaveBeenCalledTimes(1);
    expect(ok.mock.calls[0]![0]).toBe(LOCAL_NOTES_PATH);

    const cases: FetchPort[] = [
      async () => new Response('not found', { status: 404, headers: { 'Content-Type': 'text/plain' } }),
      async () => {
        throw new TypeError('network');
      },
      async () => new Response('{bad', { status: 200, headers: { 'Content-Type': 'application/json' } }),
      async () => new Response('{"movie:1":"x"}', { status: 200, headers: { 'Content-Type': 'text/html' } }),
    ];
    for (const f of cases) expect((await loadLocalNotes(f)).size).toBe(0);
  });

  it('応答が来なければ時間切れで空', async () => {
    const hang: FetchPort = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    expect((await loadLocalNotes(hang, 20)).size).toBe(0);
  });
});
