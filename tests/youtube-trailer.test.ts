// Work.youtubeTrailerId（任意）：検証・保存互換・個人バックアップ除外。
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { exportBackup } from '../src/backup/index';
import { makeDemoCatalog } from '../src/demo/catalog';
import { isYoutubeTrailerId, parseCatalogJson, validateCatalog, type Catalog } from '../src/domain/index';
import { openMiruStorage } from '../src/storage/index';

const T0 = Date.parse('2026-12-03T03:00:00+09:00');

function withTrailer(cat: Catalog, values: readonly unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  const json = JSON.parse(JSON.stringify(cat)) as { items: Record<string, unknown>[] };
  values.forEach((v, i) => {
    if (v !== undefined) Object.assign(json.items[i]!, { youtubeTrailerId: v }, extra);
  });
  return json as unknown as Record<string, unknown>;
}

describe('youtubeTrailerId: 検証', () => {
  it('厳密なASCII 11文字キーを受理し、soleJpServiceと共存・parse後も保持', () => {
    const input = withTrailer(makeDemoCatalog(T0), ['dQw4w9WgXcQ', 'a_B-c9D0e1F'], { soleJpService: 'hulu' });
    const r = validateCatalog(input);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.catalog.items[0]).toMatchObject({ youtubeTrailerId: 'dQw4w9WgXcQ', soleJpService: 'hulu' });
    expect(r.catalog.items[1]!.youtubeTrailerId).toBe('a_B-c9D0e1F');
    const p = parseCatalogJson(JSON.stringify(input));
    expect(p.ok && p.catalog.items[0]!.youtubeTrailerId).toBe('dQw4w9WgXcQ');
  });

  it('旧形式（欄なし）は受理し、欄を作らない', () => {
    const r = validateCatalog(JSON.parse(JSON.stringify(makeDemoCatalog(T0))));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    for (const w of r.catalog.items) expect(Object.prototype.hasOwnProperty.call(w, 'youtubeTrailerId')).toBe(false);
  });

  it.each([
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQ'], ['youtu.be/dQw4w9WgXcQ'], ['dQw4w9WgXc'], ['dQw4w9WgXcQQ'], [' dQw4w9WgXc'],
    ['dQw4w9WgXc\n'], ['dQw4w9WgXcＱ'], ['dQw4w9WgXc.'], [''], [null], [11], [['dQw4w9WgXcQ']],
  ])('不正値 %j は全体を拒否する', (bad) => {
    const r = validateCatalog(withTrailer(makeDemoCatalog(T0), [bad]));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join('\n')).toContain('items[0].youtubeTrailerId');
    expect(isYoutubeTrailerId(bad)).toBe(false);
  });
});

describe('youtubeTrailerId: IndexedDB・個人記録・バックアップ', () => {
  it('共通カタログの読込で保持し、保存metadata・バックアップには入れない', async () => {
    const r = validateCatalog(withTrailer(makeDemoCatalog(T0), ['dQw4w9WgXcQ']));
    if (!r.ok) throw new Error(r.errors.join());
    const s = await openMiruStorage({ indexedDB: new IDBFactory(), dbName: 'trailer', now: () => T0 });
    await s.adoptCatalog(r.catalog);
    const work = r.catalog.items[0]!;
    let snap = await s.readSnapshot();
    expect(snap.catalog?.items[0]?.youtubeTrailerId).toBe('dQw4w9WgXcQ');
    await s.decide(work.key, 'saved', snap.mutationToken);
    snap = await s.readSnapshot();
    expect(JSON.stringify(snap.savedMetadata.get(work.key))).not.toContain('youtubeTrailerId');
    const text = await exportBackup(s, () => T0);
    expect(text).not.toContain('youtubeTrailerId');
    expect(text).not.toContain('dQw4w9WgXcQ');
  });
});
