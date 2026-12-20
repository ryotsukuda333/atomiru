// カタログの取得モード。ビルド時のVITE_CATALOG_MODE=sharedだけ共通キャッシュを読む。それ以外は架空デモ。
import { DEFAULT_DB_NAME } from '../storage/index';

export type CatalogMode = 'demo' | 'shared';

/** 架空デモ用DB名（従来どおり）。 */
export const DEMO_DB_NAME = DEFAULT_DB_NAME;
/** 共通キャッシュ用DB名。架空IDが実運用の保存へ混ざらないよう別DBにする。 */
export const SHARED_DB_NAME = 'miru-swipe-shared';

/** 厳密一致の'shared'だけをsharedとし、未設定・誤記・大小文字違いは架空デモ。 */
export function resolveCatalogMode(value: unknown): CatalogMode {
  return value === 'shared' ? 'shared' : 'demo';
}

export function dbNameForMode(mode: CatalogMode): string {
  return mode === 'shared' ? SHARED_DB_NAME : DEMO_DB_NAME;
}
