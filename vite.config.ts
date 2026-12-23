import { defineConfig, loadEnv, type Plugin } from 'vite';

// src/catalog-client/mode.ts と同じ判定（厳密一致の'shared'だけが本番）。設定からストレージ層を読み込まないよう複製する。
type CatalogMode = 'demo' | 'shared';
const resolveCatalogMode = (v: unknown): CatalogMode => (v === 'shared' ? 'shared' : 'demo');
import { applyPublicUrlToHtml, parsePublicSiteUrl } from './src/ui/share';

/** 検索向けの簡潔なWebSite構造化データ（本番＝shared＋公開URL設定時だけ）。`<`は\u003cにして</script>を作らせない。 */
export function websiteJsonLd(origin: string): string {
  const data = { '@context': 'https://schema.org', '@type': 'WebSite', name: 'アトミル', alternateName: 'Atomiru', url: origin, inLanguage: 'ja' };
  return `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`;
}

export const DEMO_ROBOTS_META = '<meta name="robots" content="noindex, nofollow" />';

/**
 * ビルド時HTMLのhead調整。
 * - 本番（shared）: 公開URL設定時は共有画像の絶対URL化・canonical・og:url（applyPublicUrlToHtml）とWebSite JSON-LDを加える。
 * - 架空デモ: 公開先と混同してインデックスされないよう noindex を付け、canonical・JSON-LDは出さない。
 * 公開URLの検証（不正値で例外）はモードにかかわらず行う。
 */
export function applySiteHead(html: string, mode: CatalogMode, publicUrl: string | null): string {
  const origin = parsePublicSiteUrl(publicUrl);
  if (mode !== 'shared') return html.replace('</head>', `  ${DEMO_ROBOTS_META}\n  </head>`);
  if (!origin) return html;
  return applyPublicUrlToHtml(html, origin).replace('</head>', `  ${websiteJsonLd(origin)}\n  </head>`);
}

/**
 * 公開URL（VITE_PUBLIC_SITE_URL）を唯一の設定としてHTMLのheadへ反映する。
 * 設定時は共有画像を絶対URLにし canonical / og:url を加える。未設定時は何もしない（公開URLを偽装しない）。
 * 不正な値は設定の読み込み時に例外を投げ、ビルド・開発サーバーを止める。
 */
function publicSiteHead(mode: CatalogMode, publicUrl: string | null): Plugin {
  return {
    name: 'atomiru-public-site-head',
    transformIndexHtml: {
      order: 'pre',
      handler: (html) => applySiteHead(html, mode, publicUrl),
    },
  };
}

// 開発サーバー・プレビューともに 127.0.0.1 のみで待ち受ける。
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), ['VITE_PUBLIC_SITE_URL', 'VITE_CATALOG_MODE']);
  const publicUrl = parsePublicSiteUrl(env['VITE_PUBLIC_SITE_URL']);
  const catalogMode = resolveCatalogMode(env['VITE_CATALOG_MODE']);
  return {
    plugins: [publicSiteHead(catalogMode, publicUrl)],
    server: {
      host: '127.0.0.1',
      port: 5173,
      strictPort: true,
    },
    preview: {
      host: '127.0.0.1',
      port: 4173,
      strictPort: true,
    },
    build: {
      outDir: 'dist',
      sourcemap: false,
      rollupOptions: {
        // /timeline/<at> 詳細（Pages Functions SSR）が固定パス /timeline-save.js で読み込む追加エントリ。
        input: { index: 'index.html', 'timeline-save': 'src/timeline-save.ts' },
        output: {
          entryFileNames: (chunk) => (chunk.name === 'timeline-save' ? 'timeline-save.js' : 'assets/[name]-[hash].js'),
        },
      },
    },
  };
});
