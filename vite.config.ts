import { defineConfig, loadEnv, type Plugin } from 'vite';
import { applyPublicUrlToHtml, parsePublicSiteUrl } from './src/ui/share';

/**
 * 公開URL（VITE_PUBLIC_SITE_URL）を唯一の設定としてHTMLのheadへ反映する。
 * 設定時は共有画像を絶対URLにし canonical / og:url を加える。未設定時は何もしない（公開URLを偽装しない）。
 * 不正な値は設定の読み込み時に例外を投げ、ビルド・開発サーバーを止める。
 */
function publicSiteHead(publicUrl: string | null): Plugin {
  return {
    name: 'atomiru-public-site-head',
    transformIndexHtml: {
      order: 'pre',
      handler: (html) => applyPublicUrlToHtml(html, publicUrl),
    },
  };
}

// 開発サーバー・プレビューともに 127.0.0.1 のみで待ち受ける。
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_PUBLIC_SITE_URL');
  const publicUrl = parsePublicSiteUrl(env['VITE_PUBLIC_SITE_URL']);
  return {
    plugins: [publicSiteHead(publicUrl)],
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
    },
  };
});
