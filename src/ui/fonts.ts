// サイトの書体は固定（選択・切替・端末への保存はしない。過去に保存された選択も読まない）。
// 本文・UIはすべてNoto Sans JP 500、「探す」カードの作品名だけNoto Serif JP 700。
// どちらもstyles.cssの静的な@font-faceで自サイトから読む（外部通信なし・動的なstyleタグなし）。
// 猫＋アトミルのロゴはSVG画像なので書体の影響を受けない。

export interface FixedFont {
  readonly family: string;
  /** 同梱のwoff2（styles.cssの@font-faceと一致させる）。 */
  readonly url: string;
  readonly weight: number;
}

/** 本文・UI全体の書体。 */
export const BASE_FONT: FixedFont = { family: 'Noto Sans JP', url: '/fonts/noto-sans-jp/500.woff2', weight: 500 };

/** 「探す」カードの作品名（.ticket .card-title）だけに使う書体。 */
export const CARD_TITLE_FONT: FixedFont = { family: 'Noto Serif JP', url: '/fonts/noto-serif-jp/700.woff2', weight: 700 };

/**
 * 書体の読み込み完了（font-display: swapの差し替え）後に計測をやり直す。
 * loadingdoneと初回のreadyの両方で呼ぶ。document.fontsが無い環境では何もしない。
 */
export function onFontsLoaded(fn: () => void, doc: Document | undefined = typeof document !== 'undefined' ? document : undefined): void {
  const fontSet = doc?.fonts;
  if (!fontSet) return;
  fontSet.addEventListener?.('loadingdone', fn);
  void fontSet.ready?.then(fn, () => undefined);
}
