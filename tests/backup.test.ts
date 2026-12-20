import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import {
  applyRestore,
  checkBackupFileSize,
  exportBackup,
  MAX_BACKUP_BYTES,
  parseBackupJson,
  previewRestore,
  readBackupFile,
  serializeBackup,
  type Backup,
} from '../src/backup/index';
import { makeDemoCatalog } from '../src/demo/catalog';
import type { Decision, WorkKey } from '../src/domain/index';
import { MAX_DECISIONS, openMiruStorage, StorageError, type MiruStorage } from '../src/storage/index';

const T0 = Date.parse('2026-12-03T03:00:00+09:00');

async function fresh(): Promise<MiruStorage> {
  return openMiruStorage({ indexedDB: new IDBFactory(), dbName: 'b', now: () => T0 });
}

function backupOf(decisions: Decision[]): Backup {
  const r = parseBackupJson(serializeBackup(decisions, T0));
  if (!r.ok) throw new Error(r.message);
  return r.backup;
}

async function expectCode(p: Promise<unknown>, code: StorageError['code']): Promise<void> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(StorageError);
  expect((err as StorageError).code).toBe(code);
}

const D = (key: string, status: Decision['status'], updatedAt = '2026-12-01T00:00:00.000Z'): Decision => ({
  key: key as WorkKey,
  status,
  updatedAt,
});

function bulk(n: number, offset = 0): Decision[] {
  return Array.from({ length: n }, (_, i) => D(`tv:${900_000_000 + offset + i}`, 'skipped'));
}

describe('backup: 書き出しと検証', () => {
  it('JSON往復: key/status/updatedAtだけを含み、別DBで同じ判断に戻る', async () => {
    const a = await fresh();
    const cat = makeDemoCatalog(T0);
    await a.adoptCatalog(cat);
    const movie = cat.items.find((w) => w.mediaType === 'movie')!.key;
    let tok = (await a.readSnapshot()).mutationToken;
    tok = (await a.decide(movie, 'saved', tok)).mutationToken;
    tok = (await a.decide('tv:900000001', 'skipped', tok)).mutationToken;

    const text = await exportBackup(a, () => T0);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(['decisions', 'exportedAt', 'format', 'schemaVersion']);
    for (const d of parsed['decisions'] as Record<string, unknown>[]) {
      expect(Object.keys(d).sort()).toEqual(['key', 'status', 'updatedAt']);
    }
    expect(text).not.toContain(tok);
    expect(text).not.toContain(cat.items.find((w) => w.key === movie)!.title);

    const b = await fresh();
    const r = parseBackupJson(text);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const p = await previewRestore(b, r.backup);
    await applyRestore(b, p, { mode: 'merge' });
    const sa = await a.readSnapshot();
    const sb = await b.readSnapshot();
    const sort = (x: readonly Decision[]) => [...x].sort((m, n) => m.key.localeCompare(n.key));
    expect(sort(sb.decisions)).toEqual(sort(sa.decisions));
    // Bにはcatalogが無いのでmetadataはIDのみ
    expect(sb.savedMetadata.size).toBe(0);
  });

  it('日時はUTCへ正規化する', () => {
    const r = parseBackupJson(
      JSON.stringify({
        format: 'miru-swipe-backup',
        schemaVersion: 1,
        exportedAt: '2026-12-03T03:00:00+09:00',
        decisions: [{ key: 'movie:1', status: 'saved', updatedAt: '2026-12-03T02:59:00+09:00' }],
      }),
    );
    expect(r.ok && r.backup.decisions[0]?.updatedAt).toBe('2026-12-02T17:59:00.000Z');
    expect(r.ok && r.backup.exportedAt).toBe('2026-12-02T18:00:00.000Z');
  });

  it('不正入力を分類して全体拒否する', () => {
    const base = {
      format: 'miru-swipe-backup',
      schemaVersion: 1,
      exportedAt: '2026-12-03T00:00:00Z',
      decisions: [{ key: 'movie:1', status: 'saved', updatedAt: '2026-12-03T00:00:00Z' }],
    };
    const dec = (patch: Record<string, unknown>) => ({ ...base, decisions: [{ ...base.decisions[0], ...patch }] });
    const cases: [unknown, string][] = [
      ['{', 'syntax'],
      [[], 'shape'],
      [{ ...base, format: 'other' }, 'format'],
      [{ ...base, schemaVersion: 2 }, 'unsupported-version'],
      [{ ...base, schemaVersion: '1' }, 'unsupported-version'],
      [{ ...base, extra: 1 }, 'unknown-field'],
      [{ ...base, exportedAt: '2026-13-01T00:00:00Z' }, 'invalid-date'],
      [dec({ key: 'movie:01' }), 'invalid-key'],
      [dec({ key: 'movie:9007199254740992' }), 'invalid-key'],
      [dec({ key: 'person:1' }), 'invalid-key'],
      [dec({ status: 'watched' }), 'invalid-status'],
      [dec({ updatedAt: '2026-12-03' }), 'invalid-date'],
      [dec({ title: 'x' }), 'unknown-field'],
      [{ ...base, decisions: [base.decisions[0], base.decisions[0]] }, 'duplicate'],
      [{ ...base, decisions: bulk(MAX_DECISIONS + 1) }, 'too-many'],
    ];
    for (const [input, code] of cases) {
      const text = typeof input === 'string' ? input : JSON.stringify(input);
      const r = parseBackupJson(text);
      expect(r.ok, text.slice(0, 80)).toBe(false);
      if (!r.ok) expect(r.code, text.slice(0, 80)).toBe(code);
    }
    // __proto__ は許可フィールド外
    const proto = '{"format":"miru-swipe-backup","schemaVersion":1,"exportedAt":"2026-12-03T00:00:00Z","decisions":[{"key":"movie:1","status":"saved","updatedAt":"2026-12-03T00:00:00Z","__proto__":{"x":1}}]}';
    const rp = parseBackupJson(proto);
    expect(rp.ok === false && rp.code).toBe('unknown-field');
  });

  it('5MiB超は読む前に拒否する', async () => {
    expect(checkBackupFileSize({ size: MAX_BACKUP_BYTES })).toBeNull();
    expect(checkBackupFileSize({ size: MAX_BACKUP_BYTES + 1 })?.ok).toBe(false);
    let read = false;
    const fake = { size: MAX_BACKUP_BYTES + 1, text: async () => ((read = true), '') } as unknown as Blob;
    const r = await readBackupFile(fake);
    expect(r.ok === false && r.code).toBe('too-large');
    expect(read).toBe(false);
    expect(parseBackupJson(' '.repeat(MAX_BACKUP_BYTES + 1)).ok).toBe(false);
  });
});

describe('backup: プレビューと適用', () => {
  it('mergeは同一keyで端末側を優先し、件数をプレビューする', async () => {
    const s = await fresh();
    let tok = (await s.readSnapshot()).mutationToken;
    tok = (await s.decide('movie:1', 'saved', tok)).mutationToken;
    tok = (await s.decide('movie:2', 'skipped', tok)).mutationToken;
    const backup = backupOf([D('movie:1', 'skipped', '2030-01-01T00:00:00.000Z'), D('movie:2', 'skipped'), D('tv:1', 'saved')]);
    const p = await previewRestore(s, backup);
    expect(p).toMatchObject({
      mutationToken: tok,
      added: 1,
      conflicts: 1,
      unchanged: 1,
      afterMerge: { saved: 2, skipped: 1, total: 3 },
      afterReplace: { saved: 1, skipped: 2, total: 3 },
      mergeWithinLimit: true,
    });
    const r = await applyRestore(s, p, { mode: 'merge' });
    expect(r).toMatchObject({ added: 1, total: 3 });
    const snap = await s.readSnapshot();
    const m1 = snap.decisions.find((d) => d.key === 'movie:1')!;
    expect(m1.status).toBe('saved'); // 新しい日時でも端末側優先
    expect(m1.updatedAt).not.toBe('2030-01-01T00:00:00.000Z');
  });

  it('replaceは確認必須で、旧判断と旧metadataを消し有効catalogのsavedだけ再構成する', async () => {
    const s = await fresh();
    const cat = makeDemoCatalog(T0);
    await s.adoptCatalog(cat);
    const [w1, w2] = cat.items;
    let tok = (await s.readSnapshot()).mutationToken;
    tok = (await s.decide(w1!.key, 'saved', tok)).mutationToken;
    expect((await s.readSnapshot()).savedMetadata.has(w1!.key)).toBe(true);

    const backup = backupOf([D(w2!.key, 'saved'), D('movie:900000999', 'saved'), D('tv:3', 'skipped')]);
    const p = await previewRestore(s, backup);
    await expectCode(applyRestore(s, p, { mode: 'replace' }), 'confirmation-required');
    expect((await s.readSnapshot()).mutationToken).toBe(tok);

    await applyRestore(s, p, { mode: 'replace', confirmedReplace: true });
    const snap = await s.readSnapshot();
    expect(snap.decisions.map((d) => d.key).sort()).toEqual([w2!.key, 'movie:900000999', 'tv:3'].sort());
    expect(snap.savedMetadata.has(w1!.key)).toBe(false); // 孤立を残さない
    expect(snap.savedMetadata.get(w2!.key)?.title).toBe(w2!.title); // catalogから補完
    expect(snap.savedMetadata.has('movie:900000999')).toBe(false); // IDのみ
    expect(await s.cleanupExpired()).toMatchObject({ removedMetadata: 0 });
  });

  it('プレビュー後にtokenが変われば適用を拒否し変更しない', async () => {
    const s = await fresh();
    const p = await previewRestore(s, backupOf([D('movie:5', 'saved')]));
    await s.decide('tv:5', 'skipped', p.mutationToken);
    const before = await s.readSnapshot();
    await expectCode(applyRestore(s, p, { mode: 'merge' }), 'conflict');
    await expectCode(applyRestore(s, p, { mode: 'replace', confirmedReplace: true }), 'conflict');
    const after = await s.readSnapshot();
    expect(after.decisions).toEqual(before.decisions);
    expect(after.mutationToken).toBe(before.mutationToken);
  });

  it('マージ後の和集合が20,000件を越えるなら拒否し変更しない', async () => {
    const s = await fresh();
    let tok = (await s.readSnapshot()).mutationToken;
    tok = (await s.importDecisions({ expectedToken: tok, mode: 'replace', decisions: bulk(MAX_DECISIONS - 1) }))
      .mutationToken;
    const p = await previewRestore(s, backupOf([D('movie:1', 'saved'), D('movie:2', 'saved')]));
    expect(p.mergeWithinLimit).toBe(false);
    expect(p.afterMerge.total).toBe(MAX_DECISIONS + 1);
    await expectCode(applyRestore(s, p, { mode: 'merge' }), 'limit');
    // プレビューを迂回してもtransaction内で拒否
    await expectCode(
      s.importDecisions({ expectedToken: tok, mode: 'merge', decisions: p.backup.decisions }),
      'limit',
    );
    const snap = await s.readSnapshot();
    expect(snap.counts.total).toBe(MAX_DECISIONS - 1);
    expect(snap.mutationToken).toBe(tok);
    // 上限でも書き出しは可能
    const out = parseBackupJson(await exportBackup(s));
    expect(out.ok && out.backup.decisions.length).toBe(MAX_DECISIONS - 1);
  }, 60_000);

  it('不正ファイルではストレージを一切変更しない', async () => {
    const s = await fresh();
    const tok = (await s.decide('movie:1', 'saved', (await s.readSnapshot()).mutationToken)).mutationToken;
    const bad = parseBackupJson('{"format":"miru-swipe-backup","schemaVersion":1,"exportedAt":"x","decisions":[]}');
    expect(bad.ok).toBe(false);
    await expectCode(
      s.importDecisions({
        expectedToken: tok,
        mode: 'replace',
        decisions: [D('movie:1', 'saved'), D('movie:1', 'skipped')],
      }),
      'invalid',
    );
    const snap = await s.readSnapshot();
    expect(snap.mutationToken).toBe(tok);
    expect(snap.decisions.map((d) => d.key)).toEqual(['movie:1']);
  });
});
