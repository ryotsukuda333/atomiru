// ローカルpreviewの組立て（導入済みのvite/rolldownだけを使う。ダウンロードしない）。
//   dist-pc/site/   : VITE_CATALOG_MODE=shared の vite build
//   dist-pc/worker.mjs : tools/preview-worker.ts を単一ファイルに束ねたNode用ESM（実行時依存なし、node組込みのみ外部）
// 秘密は扱わない。使い方: node tools/build-preview.mjs
import { builtinModules } from 'node:module';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'dist-pc');
const siteDir = join(outDir, 'site');
const workerFile = join(outDir, 'worker.mjs');

rmSync(outDir, { recursive: true, force: true });

// 1) 共通キャッシュ版のアプリ
process.env.VITE_CATALOG_MODE = 'shared';
// PCプレビューだけ：dist-pc/site/local-notes.json（任意・平坦なkey→string）を起動時に1回読む。
process.env.VITE_LOCAL_NOTES = '1';
const { build: viteBuild } = await import('vite');
await viteBuild({
  root,
  configFile: join(root, 'vite.config.ts'),
  mode: 'production',
  logLevel: 'warn',
  build: { outDir: siteDir, emptyOutDir: true },
});

// 2) Worker（Node単体実行）
const builtins = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);
const { rolldown } = await import('rolldown');
const bundle = await rolldown({
  input: join(root, 'tools', 'preview-worker.ts'),
  platform: 'node',
  cwd: root,
  external: (id) => builtins.has(id) || id.startsWith('node:'),
  logLevel: 'warn',
});
await bundle.write({ file: workerFile, format: 'esm', sourcemap: false, codeSplitting: false });
await bundle.close();

// 3) 検査：外部importはnode組込みだけ、shared版であること
const code = readFileSync(workerFile, 'utf8');
const specs = [...code.matchAll(/(?:^|[\s;])(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/gm)].map(
  (m) => m[1] ?? m[2],
);
const bad = specs.filter((s) => !builtins.has(s));
if (bad.length > 0) throw new Error(`worker.mjs has non-builtin imports: ${bad.join(', ')}`);
const indexHtml = readFileSync(join(siteDir, 'index.html'), 'utf8');
if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml)) throw new Error('index.html contains an inline script (blocked by CSP)');

console.log(`built ${workerFile}`);
console.log(`built ${siteDir}`);
console.log('run: node dist-pc/worker.mjs  ->  http://127.0.0.1:45283/');
