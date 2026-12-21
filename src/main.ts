import './styles.css';
import { initAnalytics } from './analytics';
import { resolveCatalogMode } from './catalog-client/mode';
import { startApp } from './ui/app';

// 既定は架空デモ（端末内で生成・通信なし）。VITE_CATALOG_MODE=sharedを明示したビルドだけ
// 同一オリジンの/api/catalog（共通キャッシュ）を読む。UIにモード切替は置かない。
export const APP_NAME = 'アトミル';
export const DEV_NOTICE = '開発用・架空データ';

const mode = resolveCatalogMode(import.meta.env['VITE_CATALOG_MODE']);
// PCプレビュー専用（build-preview.mjsが設定）。起動時に/local-notes.jsonを1回だけ読む。
const localNotes = mode === 'shared' && import.meta.env['VITE_LOCAL_NOTES'] === '1';

const root = document.querySelector<HTMLElement>('#app');
if (root) {
  // 利用者数の計測（本番のトップだけ・許可制）。本体の起動は待たせない。
  initAnalytics(import.meta.env.PROD && mode === 'shared');
  void startApp(root, { mode, localNotes });
}
