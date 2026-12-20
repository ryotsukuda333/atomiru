// 「見放題は◯◯のみ」：Work.soleJpServiceの検証・保存・表示条件・案内文。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { exportBackup } from '../src/backup/index';
import { makeDemoCatalog } from '../src/demo/catalog';
import { SOLE_JP_SERVICES, isSoleJpService, parseCatalogJson, validateCatalog, type Catalog } from '../src/domain/index';
import { openMiruStorage } from '../src/storage/index';
import { SOLE_SERVICE_LABELS, soleServiceTag } from '../src/ui/app';
import appSource from '../src/ui/app.ts?raw';
import infoSource from '../src/ui/info.ts?raw';

const T0 = Date.parse('2026-12-03T03:00:00+09:00');
const stylesCss = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf8');

function withSole(cat: Catalog, values: readonly unknown[]): Record<string, unknown> {
  const json = JSON.parse(JSON.stringify(cat)) as { items: Record<string, unknown>[] };
  values.forEach((v, i) => {
    if (v !== undefined) json.items[i]!['soleJpService'] = v;
  });
  return json as unknown as Record<string, unknown>;
}

describe('soleJpService: 検証', () => {
  it('5社の識別子だけを受理し、parse後も保持する', () => {
    expect(SOLE_JP_SERVICES).toEqual(['netflix', 'primeVideo', 'unext', 'hulu', 'abema']);
    const cat = makeDemoCatalog(T0);
    const input = withSole(cat, SOLE_JP_SERVICES);
    const r = validateCatalog(input);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.catalog.items.slice(0, 5).map((w) => w.soleJpService)).toEqual([...SOLE_JP_SERVICES]);
    const p = parseCatalogJson(JSON.stringify(input));
    expect(p.ok && p.catalog.items[0]!.soleJpService).toBe('netflix');
  });

  it('旧形式（欄なし）は従来どおり受理し、欄を作らない', () => {
    const r = validateCatalog(JSON.parse(JSON.stringify(makeDemoCatalog(T0))));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    for (const w of r.catalog.items) expect(Object.prototype.hasOwnProperty.call(w, 'soleJpService')).toBe(false);
  });

  it.each([['Netflix'], ['prime_video'], ['disney'], [''], [null], [1], [['netflix']], [{ id: 'netflix' }]])(
    '未知値・不正型 %j は全体を拒否する',
    (bad) => {
      const r = validateCatalog(withSole(makeDemoCatalog(T0), [bad]));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errors.join('\n')).toContain('items[0].soleJpService');
    },
  );

  it('isSoleJpServiceはprototype上の名前を受け付けない', () => {
    expect(isSoleJpService('toString')).toBe(false);
    expect(isSoleJpService('abema')).toBe(true);
  });
});

describe('soleJpService: IndexedDB・個人記録・バックアップ', () => {
  it('共通カタログの読込で保持し、保存metadata・バックアップには入れない', async () => {
    const r = validateCatalog(withSole(makeDemoCatalog(T0), ['hulu']));
    if (!r.ok) throw new Error(r.errors.join());
    const s = await openMiruStorage({ indexedDB: new IDBFactory(), dbName: 'sole', now: () => T0 });
    await s.adoptCatalog(r.catalog);
    const work = r.catalog.items[0]!;
    let snap = await s.readSnapshot();
    expect(snap.catalog?.items[0]?.soleJpService).toBe('hulu');
    await s.decide(work.key, 'saved', snap.mutationToken);
    snap = await s.readSnapshot();
    const meta = snap.savedMetadata.get(work.key);
    expect(meta).toBeDefined();
    expect(JSON.stringify(meta)).not.toContain('soleJpService');
    const text = await exportBackup(s, () => T0);
    expect(text).not.toContain('soleJpService');
    expect(text).not.toContain('hulu');
  });
});

describe('soleJpService: 探すカードのタグ', () => {
  it('有効な配信情報の本物カードだけ、各社名で表示する', () => {
    const ok = { isDemo: false, freshness: 'fresh' } as const;
    expect(soleServiceTag({ soleJpService: 'netflix' }, ok)).toEqual({ service: 'netflix', label: '見放題はNetflixのみ' });
    expect(soleServiceTag({ soleJpService: 'primeVideo' }, { isDemo: false, freshness: 'stale' })?.label).toBe('見放題はPrime Videoのみ');
    expect(soleServiceTag({ soleJpService: 'unext' }, { isDemo: false, freshness: 'waiting' })?.label).toBe('見放題はU-NEXTのみ');
    expect(Object.values(SOLE_SERVICE_LABELS)).toEqual(['Netflix', 'Prime Video', 'U-NEXT', 'Hulu', 'ABEMA']);
  });

  it('期限切れ・鮮度未確認・カタログなし・デモ・情報なし・未知値では出さない', () => {
    const w = { soleJpService: 'abema' } as const;
    expect(soleServiceTag(w, { isDemo: false, freshness: 'expired' })).toBeNull();
    expect(soleServiceTag(w, { isDemo: false, freshness: 'unverified' })).toBeNull();
    expect(soleServiceTag(w, { isDemo: false, freshness: null })).toBeNull();
    expect(soleServiceTag(w, { isDemo: true, freshness: 'fresh' })).toBeNull();
    expect(soleServiceTag({}, { isDemo: false, freshness: 'fresh' })).toBeNull();
    expect(soleServiceTag({ soleJpService: 'disney' as never }, { isDemo: false, freshness: 'fresh' })).toBeNull();
  });

  it('タグ列の一番左に置き、既存の種類・年タグはそのまま続く', () => {
    const start = appSource.indexOf('  private renderCard(');
    const body = appSource.slice(start, appSource.indexOf('\n  private ', start + 1));
    const sole = body.indexOf("class: 'tag tag-sole'");
    expect(sole).toBeGreaterThan(0);
    expect(sole).toBeLessThan(body.indexOf('...cardTags('));
    expect(body).toContain("'data-svc': sole.service");
    expect(appSource.match(/tag-sole/g)).toHaveLength(1); // 現在カードの1か所のみ
  });

  it('5社色は固定値どおりで不透明、狭い幅では折り返す', () => {
    const pairs: Array<[string, string, string]> = [
      ['netflix', 'Netflix', '#d9101b'],
      ['primeVideo', 'Prime Video', '#0a5fb4'],
      ['unext', 'U-NEXT', '#0b1f3f'],
      ['hulu', 'Hulu', '#14703a'],
      ['abema', 'ABEMA', '#111'],
    ];
    for (const [id, name, color] of pairs) {
      expect(SOLE_SERVICE_LABELS[id as keyof typeof SOLE_SERVICE_LABELS]).toBe(name);
      const m = stylesCss.match(new RegExp(`\\.ticket \\.tag-sole\\[data-svc='${id}'\\]\\s*\\{([^}]*)\\}`));
      expect(m?.[1]).toContain(`--svc: ${color};`);
    }
    const base = stylesCss.match(/\n\.ticket \.tag-sole\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(base).toContain('background: var(--svc);');
    expect(base).toContain('color: #fff;');
    expect(base).toContain('white-space: normal;');
    expect(base).toContain('max-width: 100%;');
    expect(base).not.toMatch(/opacity|transparent/);
    expect(stylesCss.match(/\n\.tags\s*\{([^}]*)\}/)?.[1]).toContain('flex-wrap: wrap;');
  });

  it('色ルールは対象5社ちょうど(資料ファイルに依存せず実CSSのみで判定)', () => {
    const ids = [...stylesCss.matchAll(/\.ticket \.tag-sole\[data-svc='([^']+)'\]/g)].map((m) => m[1]);
    expect(ids.sort()).toEqual([...SOLE_JP_SERVICES].sort());
  });
});

describe('soleJpService: 配信情報の案内', () => {
  it('根拠と保証しないことを短く記載する', () => {
    expect(infoSource).toContain('TMDB経由のJustWatch日本の見放題欄に対象5社のうち1社だけ記載されていることを確認できた一部の作品に表示');
    expect(infoSource).toContain('独占契約や現在の配信を保証するものではありません');
  });
});
