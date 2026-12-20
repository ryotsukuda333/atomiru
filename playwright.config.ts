import { defineConfig, devices } from '@playwright/test';

// ブラウザーE2E設定。localhostのみ・worker 1・retry最大1・各テスト有限timeout。
// ブラウザー本体のダウンロードはここでは行わない。
//
// 環境変数（すべて任意）:
// - PLAYWRIGHT_EXECUTABLE_PATH: 明示した場合だけ既存ブラウザーの実行ファイルを使う（独立した一時プロファイル・headless）。
// - MIRU_E2E_BASE_URL: http://127.0.0.1:* または http://localhost:* の架空デモ。指定時はwebServerを起動しない。
// - MIRU_SHARED_E2E_BASE_URL: 同じくlocalhost限定。VITE_CATALOG_MODE=sharedでビルドした別サーバー（shared専用テスト1件だけが使う）。

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost']);

/** 未指定ならundefined。指定時はlocalhostのhttpだけ許し、originへ正規化する。 */
function localhostOrigin(name: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`${name} は URL として解釈できません`);
  }
  if (url.protocol !== 'http:' || !LOCAL_HOSTS.has(url.hostname) || url.username !== '' || url.password !== '') {
    throw new Error(`${name} は http://127.0.0.1:PORT または http://localhost:PORT だけ指定できます`);
  }
  return url.origin;
}

const externalBase = localhostOrigin('MIRU_E2E_BASE_URL');
const sharedBase = localhostOrigin('MIRU_SHARED_E2E_BASE_URL');
const baseURL = externalBase ?? 'http://127.0.0.1:4173';
const executablePath = process.env['PLAYWRIGHT_EXECUTABLE_PATH']?.trim() || undefined;

export default defineConfig({
  testDir: 'tests/e2e',
  testMatch: '*.spec.ts',
  outputDir: 'test-results',
  fullyParallel: false,
  workers: 1,
  retries: 1,
  forbidOnly: true,
  timeout: 90_000,
  globalTimeout: 20 * 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  // テストからは testInfo.config.metadata で読む（検証済みの値だけを渡す）。
  metadata: { sharedBaseURL: sharedBase ?? '' },
  use: {
    baseURL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    serviceWorkers: 'block',
    actionTimeout: 10_000,
    navigationTimeout: 30_000,
    ...(executablePath ? { launchOptions: { executablePath } } : {}),
  },
  projects: [
    {
      name: 'chromium',
      // 基本はスマホ相当の360x800（pointerスワイプはmouseで行うためisMobile/hasTouchは付けない）。
      // レイアウト試験は個別にsetViewportSizeで360x640/360x800/390x844を確認する。
      use: { ...devices['Desktop Chrome'], viewport: { width: 360, height: 800 }, headless: true },
    },
  ],
  ...(externalBase
    ? {}
    : {
        webServer: {
          command: 'npm run build && npx vite preview --host 127.0.0.1 --port 4173 --strictPort',
          url: baseURL,
          reuseExistingServer: false,
          timeout: 120_000,
        },
      }),
});
