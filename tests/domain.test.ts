import { describe, expect, it } from 'vitest';
import {
  applyFilter,
  buildQueue,
  classifyJapaneseAnime,
  compareCatalogVersion,
  createCatalogOrder,
  getFreshness,
  HOUR_MS,
  isOrderForCatalog,
  isWorkKey,
  makeWorkKey,
  matchesFilter,
  narrowQueue,
  parseIsoDateTime,
  parseWorkKey,
  resolveCurrentKey,
  shouldReplaceCatalog,
  shuffleKeys,
  toJstDate,
  ANIMATION_GENRE_IDS,
  DRAMA_GENRE_IDS,
  isDrama,
  isDramaMeta,
  type Filter,
  type WorkKey,
} from '../src/domain/index';
import { DEMO_GENRE_IDS, makeDemoCatalog } from '../src/demo/catalog';

// 架空のAnimationジャンルID（実IDの検証済み値として扱わない）
const ANIM = 900_000_016;
const DRAMA = 900_000_018;
const opts = { animationGenreId: ANIM };

describe('WorkKey', () => {
  it('movie:idとtv:idを区別し衝突しない', () => {
    const m = makeWorkKey('movie', 900000001);
    const t = makeWorkKey('tv', 900000001);
    expect(m).toBe('movie:900000001');
    expect(t).toBe('tv:900000001');
    expect(m).not.toBe(t);
    expect(new Set([m, t]).size).toBe(2);
    expect(parseWorkKey(t)).toEqual({ mediaType: 'tv', id: 900000001 });
  });

  it.each([
    'movie:0', 'movie:-1', 'movie:01', 'movie:1.5', 'movie: 1', 'Movie:1', 'person:1', 'tv:', ':1',
    'movie:1 ', 'movie:9007199254740992', 'movie:1e3', 'tv:0x10', '',
  ])('不正なkey %j を拒否', (s) => {
    expect(isWorkKey(s)).toBe(false);
    expect(parseWorkKey(s)).toBeNull();
  });

  it('最大安全整数は許可、非安全整数・0・小数はmakeで例外', () => {
    expect(isWorkKey(`tv:${Number.MAX_SAFE_INTEGER}`)).toBe(true);
    expect(() => makeWorkKey('movie', 0)).toThrow();
    expect(() => makeWorkKey('movie', 1.5)).toThrow();
    expect(() => makeWorkKey('movie', 2 ** 53)).toThrow();
    expect(() => makeWorkKey('person' as 'movie', 1)).toThrow();
  });
});

describe('classifyJapaneseAnime', () => {
  it('非Animationはfalse（JP枠由来でも、JP国籍でも）', () => {
    expect(classifyJapaneseAnime({ genreIds: [DRAMA], originCountries: ['JP'], fromJapaneseAnimeSlot: false }, opts)).toBe(false);
    expect(classifyJapaneseAnime({ genreIds: [], originCountries: null, fromJapaneseAnimeSlot: true }, opts)).toBe(false);
  });

  it('Animation+JPはtrue、JPを含む共同制作もtrue', () => {
    expect(classifyJapaneseAnime({ genreIds: [ANIM], originCountries: ['JP'], fromJapaneseAnimeSlot: false }, opts)).toBe(true);
    expect(classifyJapaneseAnime({ genreIds: [DRAMA, ANIM], originCountries: ['FR', 'JP'], fromJapaneseAnimeSlot: false }, opts)).toBe(true);
    expect(classifyJapaneseAnime({ genreIds: [ANIM], originCountries: ['JP', 'KR'], fromJapaneseAnimeSlot: true }, opts)).toBe(true);
  });

  it('海外アニメ（JPなしが明示）はfalse', () => {
    expect(classifyJapaneseAnime({ genreIds: [ANIM], originCountries: ['US'], fromJapaneseAnimeSlot: false }, opts)).toBe(false);
  });

  it('日本語吹替・原語ja・日本配信だけではtrueにしない', () => {
    const dubbedForeign = {
      genreIds: [ANIM],
      originCountries: ['US'],
      fromJapaneseAnimeSlot: false,
      originalLanguage: 'ja',
      spokenLanguages: ['ja'],
      watchRegion: 'JP',
    };
    expect(classifyJapaneseAnime(dubbedForeign, opts)).toBe(false);
    const unknownJa = { genreIds: [ANIM], fromJapaneseAnimeSlot: false, originalLanguage: 'ja' };
    expect(classifyJapaneseAnime(unknownJa, opts)).toBeNull();
  });

  it('国籍欠損: JP枠由来ならtrue、JP枠外のAnimationはnull（公開除外）', () => {
    for (const originCountries of [undefined, null, []]) {
      expect(classifyJapaneseAnime({ genreIds: [ANIM], originCountries, fromJapaneseAnimeSlot: true }, opts)).toBe(true);
      expect(classifyJapaneseAnime({ genreIds: [ANIM], originCountries, fromJapaneseAnimeSlot: false }, opts)).toBeNull();
    }
    expect(classifyJapaneseAnime({ genreIds: [ANIM], fromJapaneseAnimeSlot: false }, opts)).toBeNull();
  });

  it('JP枠と明示国籍の矛盾はnull', () => {
    expect(classifyJapaneseAnime({ genreIds: [ANIM], originCountries: ['US'], fromJapaneseAnimeSlot: true }, opts)).toBeNull();
  });

  it('ジャンルIDは引数次第（16を内蔵しない）', () => {
    expect(classifyJapaneseAnime({ genreIds: [16], originCountries: ['JP'], fromJapaneseAnimeSlot: false }, opts)).toBe(false);
    expect(classifyJapaneseAnime({ genreIds: [16], originCountries: ['JP'], fromJapaneseAnimeSlot: false }, { animationGenreId: 16 })).toBe(true);
    expect(() => classifyJapaneseAnime({ genreIds: [], fromJapaneseAnimeSlot: false }, { animationGenreId: 0 })).toThrow();
  });
});

describe('filter', () => {
  const items = [
    { key: 'movie:900000001' as WorkKey, isJapaneseAnime: false, genreIds: [18] },
    { key: 'movie:900000002' as WorkKey, isJapaneseAnime: true, genreIds: [16, 18] },
    { key: 'tv:900000002' as WorkKey, isJapaneseAnime: true, genreIds: [16, 18] },
    { key: 'tv:900000003' as WorkKey, isJapaneseAnime: false, genreIds: [18, 35] }, // ドラマ
    { key: 'tv:900000004' as WorkKey, isJapaneseAnime: null }, // メタ欠損
    { key: 'movie:900000005' as WorkKey },
    { key: 'tv:900000006' as WorkKey, isJapaneseAnime: false, genreIds: [35] }, // ドラマ以外のシリーズ
    { key: 'tv:900000007' as WorkKey, isJapaneseAnime: false, genreIds: [16, 18] }, // 海外アニメ（16含む）
    { key: 'tv:900000008' as WorkKey, isJapaneseAnime: false }, // ジャンル不明
    { key: 'tv:900000009' as WorkKey, isJapaneseAnime: false, genreIds: [DRAMA] }, // 架空デモのドラマID
    { key: 'movie:900000002' as WorkKey, isJapaneseAnime: true }, // 重複
  ];
  const keys = (f: Filter): WorkKey[] => applyFilter(items, f).map((i) => i.key);

  it('日本アニメ映画はmovieとanime両方。tv（ドラマ）は18を含み16を含まない非アニメのtvだけ', () => {
    expect(keys('movie')).toEqual(['movie:900000001', 'movie:900000002', 'movie:900000005']);
    expect(keys('tv')).toEqual(['tv:900000003', 'tv:900000009']);
    expect(keys('anime')).toEqual(['movie:900000002', 'tv:900000002']);
  });

  it('TV全般はドラマではない: ドラマ以外・アニメ・ジャンル不明・映画のドラマは除外', () => {
    for (const k of ['tv:900000006', 'tv:900000007', 'tv:900000008', 'tv:900000002', 'movie:900000001']) {
      const item = items.find((i) => i.key === k)!;
      expect(isDrama(item)).toBe(false);
      expect(matchesFilter(item, 'tv')).toBe(false);
    }
  });

  it('allはkeyで重複除去', () => {
    expect(keys('all')).toHaveLength(10);
  });

  it('メタ欠損はallで見せ、アニメ・ドラマには出さない', () => {
    for (const item of [items[4]!, items[5]!]) {
      expect(matchesFilter(item, 'all')).toBe(true);
      expect(matchesFilter(item, 'anime')).toBe(false);
      expect(matchesFilter(item, 'tv')).toBe(false);
    }
    expect(matchesFilter(items[5]!, 'movie')).toBe(true);
  });

  it('架空デモのジャンルIDはDEMO_GENRE_IDSと一致する', () => {
    expect(DRAMA_GENRE_IDS).toContain(DEMO_GENRE_IDS.drama);
    expect(ANIMATION_GENRE_IDS).toContain(DEMO_GENRE_IDS.animation);
  });

  it('デモカタログ: 探すの件数はフィルター間で整合し、ドラマは空でない', () => {
    const cat = makeDemoCatalog(Date.parse('2026-12-03T03:00:00+09:00'));
    const orderKeys = cat.items.map((w) => w.key);
    const q = (filter: Filter) => buildQueue({ orderKeys, works: cat.items, filter, decidedKeys: new Set() });
    const drama = q('tv');
    expect(drama.length).toBeGreaterThan(0);
    expect(drama.length).toBe(cat.items.filter((w) => isDramaMeta(w.mediaType, w.isJapaneseAnime, w.genreIds)).length);
    expect(drama.length).toBeLessThan(cat.items.filter((w) => w.mediaType === 'tv').length);
    expect(q('all')).toHaveLength(cat.items.length);
    for (const k of drama) expect(q('anime')).not.toContain(k);
  });
});

describe('freshness', () => {
  const t0 = Date.parse('2026-12-03T03:00:00+09:00');
  const cat = Object.freeze({
    sourceFetchedAt: '2026-12-03T03:00:00+09:00',
    freshUntil: new Date(t0 + 24 * HOUR_MS).toISOString(),
    expiresAt: new Date(t0 + 72 * HOUR_MS).toISOString(),
  });

  it.each([
    [0, 'fresh'],
    [24 * HOUR_MS - 1, 'fresh'],
    [24 * HOUR_MS, 'waiting'],
    [25 * HOUR_MS - 1, 'waiting'],
    [25 * HOUR_MS, 'stale'],
    [72 * HOUR_MS - 1, 'stale'],
    [72 * HOUR_MS, 'expired'],
    [100 * HOUR_MS, 'expired'],
    [-60 * 1000, 'fresh'],
    [-HOUR_MS, 'unverified'],
  ] as const)('経過%ims → %s', (age, status) => {
    expect(getFreshness(cat, t0 + age).status).toBe(status);
  });

  it('expiresAtが先に来れば72h未満でもexpired。読み出しで値を変えない', () => {
    const early = { ...cat, expiresAt: new Date(t0 + 30 * HOUR_MS).toISOString() };
    const snapshot = JSON.stringify(early);
    expect(getFreshness(early, t0 + 30 * HOUR_MS).status).toBe('expired');
    expect(JSON.stringify(early)).toBe(snapshot);
    expect(getFreshness(cat, new Date(t0 + HOUR_MS)).status).toBe('fresh');
  });
});

describe('ISO日時 / JST日付', () => {
  it('タイムゾーン付きの有効な日時のみ', () => {
    expect(parseIsoDateTime('2026-12-03T03:00:00+09:00')).toBe(Date.parse('2026-12-02T18:00:00Z'));
    expect(parseIsoDateTime('2026-12-03T03:00:00.123Z')).not.toBeNull();
    for (const bad of ['2026-12-03T03:00:00', '2026-02-30T00:00:00Z', '2026-12-03', 'yesterday', '2026-12-03T24:00:00Z', 1234]) {
      expect(parseIsoDateTime(bad)).toBeNull();
    }
  });

  it('JST日付の境界', () => {
    expect(toJstDate(Date.parse('2026-12-02T14:59:59Z'))).toBe('2026-12-02');
    expect(toJstDate(Date.parse('2026-12-02T15:00:00Z'))).toBe('2026-12-03');
  });
});

describe('版の比較', () => {
  const a = { jobDateJst: '2026-12-03', version: 'v-a' };
  it('jobDateJstで新旧、同日異versionは不整合', () => {
    expect(compareCatalogVersion(a, { jobDateJst: '2026-12-04', version: 'v-0' })).toBe('newer');
    expect(compareCatalogVersion(a, { jobDateJst: '2026-12-02', version: 'v-z' })).toBe('older');
    expect(compareCatalogVersion(a, { jobDateJst: '2026-12-03', version: 'v-a' })).toBe('same');
    expect(compareCatalogVersion(a, { jobDateJst: '2026-12-03', version: 'v-b' })).toBe('conflict');
  });
  it('旧版・同版・不整合では置き換えない', () => {
    expect(shouldReplaceCatalog(a, { jobDateJst: '2026-12-02', version: 'zzz' })).toBe(false);
    expect(shouldReplaceCatalog(a, { jobDateJst: '2026-12-03', version: 'v-b' })).toBe(false);
    expect(shouldReplaceCatalog(a, a)).toBe(false);
    expect(shouldReplaceCatalog(a, { jobDateJst: '2026-12-04', version: 'aaa' })).toBe(true);
    expect(shouldReplaceCatalog(null, a)).toBe(true);
  });
});

describe('固定順列と探索列', () => {
  const now = Date.parse('2026-12-03T03:00:00+09:00');
  const catalog = makeDemoCatalog(now);

  function seeded(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
  }

  it('乱数・時刻を注入でき、同じseedで同じ順列。入力は変更しない', () => {
    const o1 = createCatalogOrder(catalog, { random: seeded(1), now });
    const o2 = createCatalogOrder(catalog, { random: seeded(1), now });
    expect(o1).toEqual(o2);
    expect(o1.catalogVersion).toBe(catalog.version);
    expect(o1.createdAt).toBe(new Date(now).toISOString());
    expect(isOrderForCatalog(o1, catalog)).toBe(true);
    expect([...o1.keys].sort()).toEqual(catalog.items.map((w) => w.key).sort());
    expect(o1.keys).not.toEqual(catalog.items.map((w) => w.key));
    const input = ['movie:1', 'movie:2', 'movie:3'] as WorkKey[];
    shuffleKeys(input, seeded(3));
    expect(input).toEqual(['movie:1', 'movie:2', 'movie:3']);
    expect(() => shuffleKeys(input, () => 1)).toThrow();
  });

  it('別版・欠損・重複の順列は再利用不可', () => {
    const o = createCatalogOrder(catalog, { random: seeded(2), now });
    expect(isOrderForCatalog({ ...o, catalogVersion: 'other' }, catalog)).toBe(false);
    expect(isOrderForCatalog({ ...o, keys: o.keys.slice(1) }, catalog)).toBe(false);
    expect(isOrderForCatalog({ ...o, keys: [o.keys[0]!, ...o.keys.slice(0, -1)] }, catalog)).toBe(false);
  });

  it('フィルター・判断済み除外・再絞込みで残りの順序は不変', () => {
    const order = createCatalogOrder(catalog, { random: seeded(9), now });
    const all = buildQueue({ orderKeys: order.keys, works: catalog.items, filter: 'all', decidedKeys: new Set() });
    expect(all).toEqual(order.keys);

    const decided = new Set(all.filter((_, i) => i % 3 === 0));
    const anime = buildQueue({ orderKeys: order.keys, works: catalog.items, filter: 'anime', decidedKeys: decided });
    const isSubsequence = (sub: readonly WorkKey[], full: readonly WorkKey[]): boolean => {
      let j = 0;
      for (const k of full) if (k === sub[j]) j++;
      return j === sub.length;
    };
    expect(isSubsequence(anime, order.keys)).toBe(true);
    expect(anime.every((k) => !decided.has(k))).toBe(true);

    // 再計算しても同じ（再シャッフルしない）
    const again = buildQueue({ orderKeys: order.keys, works: new Map(catalog.items.map((w) => [w.key, w])), filter: 'anime', decidedKeys: decided });
    expect(again).toEqual(anime);

    // 既存の列からさらに絞っても順序不変
    const narrowed = narrowQueue(anime, (k) => k.startsWith('movie:'));
    expect(isSubsequence(narrowed, anime)).toBe(true);
    expect(narrowed).toEqual(anime.filter((k) => k.startsWith('movie:')));
  });

  it('現在keyが消えたら固定順列上の次へ、末尾なら先頭へ循環', () => {
    const order = ['movie:1', 'tv:1', 'movie:2', 'tv:2'] as WorkKey[];
    expect(resolveCurrentKey(order, ['movie:1', 'movie:2'], 'movie:2')).toBe('movie:2');
    expect(resolveCurrentKey(order, ['movie:1', 'movie:2'], 'tv:1')).toBe('movie:2');
    expect(resolveCurrentKey(order, ['movie:1', 'movie:2'], 'tv:2')).toBe('movie:1');
    expect(resolveCurrentKey(order, ['tv:2'], null)).toBe('tv:2');
    expect(resolveCurrentKey(order, [], 'movie:1')).toBeNull();
  });
});
