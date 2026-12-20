// 架空デモカタログ。実在作品・取得JSONは使わず、通信もしない。
// IDはすべて架空例の900000000台。imageConfig=null（画像未取得）なのでポスターURLは作られない。
import {
  SCHEMA_VERSION,
  classifyJapaneseAnime,
  makeWorkKey,
  toJstDate,
  FRESH_MS,
  MAX_CATALOG_AGE_MS,
  type Catalog,
  type MediaType,
  type Work,
} from '../domain/index';

export const DEMO_ID_MIN = 900_000_000;
export const DEMO_ID_MAX = 999_999_999;
export const DEMO_VERSION_PREFIX = 'demo-';
export const DEMO_ITEM_COUNT = 120;

/** 架空のジャンルID（TMDBの実ジャンルIDを検証済みとして使わない）。 */
export const DEMO_GENRE_IDS = {
  animation: 900_000_016,
  drama: 900_000_018,
  comedy: 900_000_035,
  mystery: 900_000_096,
  family: 900_000_107,
} as const;

/** 架空のprovider ID（実際のNetflix JPのIDではない）。 */
export const DEMO_PROVIDER_ID = 900_000_008;

export interface DemoCatalogOptions {
  /** 架空デモと識別するためのversion。既定は`demo-YYYY-MM-DD`。 */
  readonly version?: string;
}

export function isDemoWorkId(id: number): boolean {
  return Number.isSafeInteger(id) && id >= DEMO_ID_MIN && id <= DEMO_ID_MAX;
}

/** 全作品IDが架空範囲にあるカタログか。 */
export function isDemoCatalog(catalog: Pick<Catalog, 'items'>): boolean {
  return catalog.items.length > 0 && catalog.items.every((w) => isDemoWorkId(w.id));
}

const PLACES = ['灯台町', '雨音坂', '硝子の港', '北風通り', '月見台', '紙ひこうき島', '藍染の谷', '朝凪市', '星屑書店', '白砂の駅'];
const THINGS = ['の約束', 'の記録', 'のゆくえ', 'の晩餐', 'の手紙', 'の地図', 'の合唱', 'の夏', 'の秘密', 'の帰り道'];

const LONG_TITLE =
  '架空デモ：とても長いタイトルの検証用作品「遠い海辺の町で、名前のない郵便配達人が百年前の手紙を一通ずつ届けながら、' +
  '忘れられた約束と失われた季節を探しにいく、少し不思議でやさしい物語」' +
  '——第一章から最終章まで、すべての登場人物が架空であることをここに記します（表示の折り返し・省略の確認用）' +
  'さらに続く副題として、灯台守と猫と古いラジオと雨の日の図書館をめぐる短い逸話を添えています';

function makeLongOverview(): string {
  const unit =
    'これは架空デモ用の長いあらすじです。実在の作品・人物・団体とは関係ありません。' +
    '主人公は小さな町の古い時計店で働きながら、止まった時計の持ち主を一人ずつ訪ねていきます。';
  let s = '';
  while (s.length + unit.length <= 3900) s += unit;
  return s;
}

interface Spec {
  readonly mediaType: MediaType;
  readonly kind: 'general' | 'jpAnime' | 'foreignAnime' | 'jpCoproAnime';
}

function specFor(i: number): Spec {
  // 0-39 映画 / 40-79 シリーズ / 80-99 日本アニメ映画 / 100-119 日本アニメシリーズ
  if (i < 40) return { mediaType: 'movie', kind: i === 7 ? 'foreignAnime' : 'general' };
  if (i < 80) return { mediaType: 'tv', kind: i === 47 ? 'foreignAnime' : 'general' };
  if (i < 100) return { mediaType: 'movie', kind: i === 81 ? 'jpCoproAnime' : 'jpAnime' };
  return { mediaType: 'tv', kind: i === 101 ? 'jpCoproAnime' : 'jpAnime' };
}

function buildWork(i: number, longOverview: string): Work {
  const spec = specFor(i);
  const id = DEMO_ID_MIN + 1 + i;
  const isAnime = spec.kind !== 'general';
  const genreIds = isAnime
    ? [DEMO_GENRE_IDS.animation, i % 2 === 0 ? DEMO_GENRE_IDS.family : DEMO_GENRE_IDS.drama]
    : [[DEMO_GENRE_IDS.drama], [DEMO_GENRE_IDS.comedy], [DEMO_GENRE_IDS.mystery, DEMO_GENRE_IDS.drama]][i % 3]!;
  const originCountries =
    spec.kind === 'foreignAnime' ? ['FR'] : spec.kind === 'jpCoproAnime' ? ['JP', 'FR'] : spec.kind === 'jpAnime' ? ['JP'] : ['JP'];
  const isJapaneseAnime = classifyJapaneseAnime(
    { genreIds, originCountries, fromJapaneseAnimeSlot: spec.kind === 'jpAnime' || spec.kind === 'jpCoproAnime' },
    { animationGenreId: DEMO_GENRE_IDS.animation },
  );
  if (isJapaneseAnime === null) throw new Error('demo classification must be decided');

  const label =
    spec.kind === 'foreignAnime' ? '（海外アニメ）' : spec.kind === 'jpCoproAnime' ? '（日仏共同制作アニメ）' : '';
  let title = `${PLACES[i % PLACES.length]}${THINGS[Math.floor(i / PLACES.length) % THINGS.length]}${label}`;
  if (i === 3) title = LONG_TITLE;
  if (i === 55) title = ''; // 作品名未登録の表示確認用

  let overview = `架空デモ作品${i + 1}。${spec.mediaType === 'movie' ? '一本の映画' : '全十話のシリーズ'}として、${title || '名前のない町'}の人々を描きます。`;
  if (i === 4 || i === 90) overview = longOverview;
  if (i === 5 || i === 60 || i === 110) overview = '';

  return {
    key: makeWorkKey(spec.mediaType, id),
    id,
    mediaType: spec.mediaType,
    title,
    overview,
    posterPath: i % 6 === 2 ? null : `/demo-poster-${String(i + 1).padStart(3, '0')}.jpg`,
    year: i % 11 === 0 ? null : 1990 + (i % 36),
    genreIds,
    isJapaneseAnime,
  };
}

/** 架空作品120件のデモカタログを作る。nowを起点に24h fresh/72h期限。通信しない。 */
export function makeDemoCatalog(now: Date | number, options: DemoCatalogOptions = {}): Catalog {
  const nowMs = typeof now === 'number' ? now : now.getTime();
  if (!Number.isFinite(nowMs)) throw new RangeError('invalid now');
  const jobDateJst = toJstDate(nowMs);
  const iso = (ms: number): string => new Date(ms).toISOString();
  const longOverview = makeLongOverview();
  const items: Work[] = [];
  for (let i = 0; i < DEMO_ITEM_COUNT; i++) items.push(buildWork(i, longOverview));
  return {
    schemaVersion: SCHEMA_VERSION,
    version: options.version ?? `${DEMO_VERSION_PREFIX}${jobDateJst}`,
    jobDateJst,
    region: 'JP',
    language: 'ja-JP',
    providerIds: { movie: [DEMO_PROVIDER_ID], tv: [DEMO_PROVIDER_ID] },
    sourceFetchedAt: iso(nowMs),
    publishPreparedAt: iso(nowMs),
    freshUntil: iso(nowMs + FRESH_MS),
    expiresAt: iso(nowMs + MAX_CATALOG_AGE_MS),
    imageConfig: null,
    items,
  };
}
