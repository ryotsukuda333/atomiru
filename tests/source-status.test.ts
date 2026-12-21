// T117: 案内「配信情報・クレジット」の「現在の候補一覧」。長期DB利用時は予備の短期一覧の日時で「更新遅延」と誤表示しない。
import { describe, expect, it } from 'vitest';
import { getFreshness, HOUR_MS } from '../src/domain/index';
import { formatJst } from '../src/ui/format';
import { LIBRARY_SOURCE_NOTE, sourceStatusLines, type SourceInfo } from '../src/ui/info';

const NOW = Date.parse('2026-12-21T03:00:00Z');
const iso = (ms: number): string => new Date(ms).toISOString();
const texts = (src: SourceInfo, now = NOW): string[] => sourceStatusLines(src, now).map((l) => l.text);
const warns = (src: SourceInfo, now = NOW): string[] => sourceStatusLines(src, now).filter((l) => l.warn).map((l) => l.text);

/** 予備の短期一覧（取得からageHours時間）。鮮度はアプリと同じgetFreshnessで求める。 */
function fallback(ageHours: number, now = NOW): Pick<SourceInfo, 'fetchedAt' | 'preparedAt' | 'freshness'> {
  const src = now - ageHours * HOUR_MS;
  const cat = { sourceFetchedAt: iso(src), freshUntil: iso(src + 24 * HOUR_MS), expiresAt: iso(src + 72 * HOUR_MS) };
  return { fetchedAt: cat.sourceFetchedAt, preparedAt: iso(src + 10 * 60_000), freshness: getFreshness(cat, now).status };
}

describe('長期DB利用時', () => {
  // 26時間前の予備の短期一覧（stale）＋正常な長期DB（2時間前にこの端末で読込成功）。
  const lib: SourceInfo = {
    kind: 'real',
    ...fallback(26),
    checkFailed: false,
    library: true,
    libraryLoadedAt: iso(NOW - 2 * HOUR_MS),
    libraryFailed: false,
  };

  it('前提: 予備の短期一覧は26時間前でstale', () => {
    expect(lib.freshness).toBe('stale');
  });

  it('予備の一覧の日時・鮮度で「更新が遅れています」等の警告を出さない', () => {
    const all = texts(lib).join('\n');
    expect(warns(lib)).toEqual([]);
    expect(all).not.toMatch(/遅れ|24時間以上|有効期限|予備の一覧/);
    expect(all).not.toContain(formatJst(lib.fetchedAt!));
  });

  it('この端末で候補を読み込んだ日時（ページ読込成功時刻）と経過を出す', () => {
    const lines = sourceStatusLines(lib, NOW);
    expect(lines[0]).toMatchObject({ kind: 'time', text: `この端末で候補を読み込んだ日時 ${formatJst(lib.libraryLoadedAt!)}`, warn: false });
    expect(lines[1]).toMatchObject({ kind: 'age', text: '読み込みから約2時間', warn: false });
  });

  it('作品ごとに取得日が異なり、読込日時は全作品の更新ではないこと、各社での確認を案内する', () => {
    const note = sourceStatusLines(lib, NOW).find((l) => l.fid === 'library-note');
    expect(note?.text).toBe(LIBRARY_SOURCE_NOTE);
    expect(LIBRARY_SOURCE_NOTE).toContain('作品ごとに取得日が異なります');
    expect(LIBRARY_SOURCE_NOTE).toContain('各作品の配信情報を更新した日時ではありません');
    expect(LIBRARY_SOURCE_NOTE).toContain('視聴前に各配信サービスで確認してください');
    expect(texts(lib).join()).not.toMatch(/更新しました|最新です|24時間以内です/);
  });

  it('1時間以内の読込は「読み込みから1時間以内」', () => {
    expect(texts({ ...lib, libraryLoadedAt: iso(NOW - 5 * 60_000) })).toContain('読み込みから1時間以内');
  });

  it('真の失敗（続きの読込失敗）は警告する', () => {
    expect(warns({ ...lib, libraryFailed: true })).toEqual(['続きの候補を読み込めませんでした。読み込み済みの候補を表示しています。']);
  });

  it('端末時計が読込時刻より大きく前（時計ずれ）なら経過時間を出さず警告する。5分以内のずれは許容', () => {
    const skew = { ...lib, libraryLoadedAt: iso(NOW + 2 * HOUR_MS) };
    expect(warns(skew)).toEqual(['端末の時刻がずれているため、読み込みからの経過時間を確認できません']);
    expect(texts(skew).join()).not.toMatch(/読み込みから(約|1時間)/);
    expect(warns({ ...lib, libraryLoadedAt: iso(NOW + 4 * 60_000) })).toEqual([]);
    // 予備の一覧の取得時刻より端末時計が前（unverified）も同じく警告。
    expect(warns({ ...lib, freshness: 'unverified' })).toHaveLength(1);
  });
});

describe('予備の短期一覧だけのとき', () => {
  const base = (ageHours: number, over: Partial<SourceInfo> = {}): SourceInfo => ({
    kind: 'real',
    ...fallback(ageHours),
    checkFailed: false,
    library: false,
    ...over,
  });

  it('「予備の一覧」の作成日時と配信情報の取得日時・取得からの経過を区別して出す', () => {
    const src = base(2);
    const t = texts(src);
    expect(t[0]).toBe(`予備の一覧の作成日時 ${formatJst(src.preparedAt!)}`);
    expect(t[1]).toBe(`予備の一覧の配信情報の取得日時 ${formatJst(src.fetchedAt!)}`);
    expect(t[2]).toBe('取得から約2時間 · 取得から24時間以内です');
    expect(warns(src)).toEqual([]);
    expect(t.join()).toContain('予備の一覧から候補を表示しています');
    expect(t.join()).not.toContain('この端末で候補を読み込んだ');
  });

  it('26時間前はstaleとして警告する', () => {
    expect(warns(base(26))).toEqual(['取得から約26時間 · 予備の一覧の更新が遅れています。配信状況は各配信サービスで確認してください']);
  });

  it('24〜25時間はwaiting、期限切れはexpiredとして警告する', () => {
    expect(warns(base(24.5))[0]).toContain('取得から24時間以上経過しています');
    expect(warns(base(80, { freshness: 'expired' }))[0]).toContain('有効期限が切れたため');
  });

  it('端末時計が取得時刻より前（unverified）は経過を出さず警告する', () => {
    const src = base(-3);
    expect(src.freshness).toBe('unverified');
    expect(warns(src)).toEqual(['端末の時刻が取得日時より前になっているため、鮮度を確認できません']);
  });

  it('最新版の確認に失敗（保存済みの候補を参照中）は警告する', () => {
    expect(warns(base(2, { checkFailed: true }))).toEqual(['最新の候補を確認できませんでした。保存済みの候補を表示しています。']);
  });
});

describe('その他', () => {
  it('有効な候補一覧が無いとき・架空デモ', () => {
    expect(texts({ kind: 'none', fetchedAt: null, freshness: null, checkFailed: false })).toEqual(['現在、表示できる有効な候補一覧はありません。']);
    const demo = texts({ kind: 'demo', fetchedAt: iso(NOW), freshness: 'fresh', checkFailed: false });
    expect(demo[0]).toContain('架空デモ');
    expect(demo.join()).not.toContain('予備の一覧');
  });
});
