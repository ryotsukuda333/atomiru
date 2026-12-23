// 自作の線画アイコン（インラインSVG・外部画像なし）。色はcurrentColor、装飾なのでaria-hidden。
const NS = 'http://www.w3.org/2000/svg';

export type IconName = 'bell' | 'menu' | 'cross' | 'heart' | 'film' | 'bookmark' | 'chevron' | 'dice' | 'arrow' | 'timeline';

type Shape = readonly [tag: 'path' | 'circle' | 'rect', attrs: Readonly<Record<string, string | number>>];

const SHAPES: Record<IconName, readonly Shape[]> = {
  bell: [
    ['path', { d: 'M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 1.75H5z' }],
    ['path', { d: 'M10.2 20.6a1.9 1.9 0 0 0 3.6 0' }],
    ['path', { d: 'M12 3.6v1.9' }],
  ],
  // メニュー（3本線のハンバーガー）。横4〜20、縦6・12・18。
  menu: [['path', { d: 'M4 6h16M4 12h16M4 18h16' }]],
  // ×は3〜21の18×18。線幅2でも2〜22に収まる。
  cross: [['path', { d: 'M3 3l18 18M21 3L3 21' }]],
  // ハートは横1.86〜22.14（約20.3）、縦3.93〜21.64。線幅2でも24枠内に収まる。
  heart: [['path', { d: 'M12 21.64S2.64 16.05 2.64 9.03A5.07 5.07 0 0 1 12 6.3a5.07 5.07 0 0 1 9.36 2.73c0 7.02-9.36 12.61-9.36 12.61z' }]],
  film: [
    ['rect', { x: 4, y: 3.5, width: 16, height: 17, rx: 1.5 }],
    ['path', { d: 'M8 3.5v17M16 3.5v17M8 12h8' }],
    ['path', { d: 'M4 7.5h4M4 12h4M4 16.5h4M16 7.5h4M16 12h4M16 16.5h4' }],
  ],
  bookmark: [['path', { d: 'M7 3.5h10v17l-5-3.6-5 3.6z' }]],
  chevron: [['path', { d: 'M7 10l5 5 5-5' }]],
  // 右向き矢印（初回案内）。横3〜21で×・ハートと同じ24枠。
  arrow: [['path', { d: 'M3 12h17M14 5.5l6.5 6.5-6.5 6.5' }]],
  // タイムライン（左に点・右に線の3行リスト）。横4〜20。
  timeline: [
    ['circle', { cx: 5, cy: 6, r: 1.2, fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: 5, cy: 12, r: 1.2, fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: 5, cy: 18, r: 1.2, fill: 'currentColor', stroke: 'none' }],
    ['path', { d: 'M9 6h11M9 12h11M9 18h11' }],
  ],
  dice: [
    ['rect', { x: 4, y: 4, width: 16, height: 16, rx: 3 }],
    ['circle', { cx: 8.6, cy: 8.6, r: 1.1, fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: 12, cy: 12, r: 1.1, fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: 15.4, cy: 15.4, r: 1.1, fill: 'currentColor', stroke: 'none' }],
  ],
};

export type ServiceBadgeId = 'netflix' | 'prime' | 'unext' | 'hulu' | 'abema';

/** 作品名検索ボタン用の自作バッジ（色付き角丸＋頭文字）。各社の公式ロゴではない。色はCSSクラスで付ける。 */
const SERVICE_GLYPH: Record<ServiceBadgeId, string> = { netflix: 'N', prime: 'P', unext: 'U', hulu: 'H', abema: 'A' };

export function serviceBadge(id: ServiceBadgeId): SVGSVGElement {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', `service-badge service-badge-${id}`);
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const rect = document.createElementNS(NS, 'rect');
  const rectAttrs: Record<string, string> = { x: '1', y: '1', width: '18', height: '18', rx: '4', fill: 'currentColor' };
  for (const [k, v] of Object.entries(rectAttrs)) rect.setAttribute(k, v);
  const text = document.createElementNS(NS, 'text');
  const textAttrs: Record<string, string> = { x: '10', y: '14.2', 'text-anchor': 'middle', 'font-size': '11', fill: '#fff' };
  for (const [k, v] of Object.entries(textAttrs)) text.setAttribute(k, v);
  text.textContent = SERVICE_GLYPH[id];
  svg.append(rect, text);
  return svg;
}

/** 探すカードのTMDB作品情報リンク用の白いフィルム（自作SVG・見本D）。TMDBの公式ロゴではない。 */
export function tmdbFilmIcon(): SVGSVGElement {
  const svg = document.createElementNS(NS, 'svg');
  const svgAttrs: Record<string, string> = {
    class: 'card-tmdb-icon',
    viewBox: '0 0 24 24',
    width: '24',
    height: '24',
    fill: 'none',
    stroke: '#fff',
    'stroke-width': '1.5',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  };
  for (const [k, v] of Object.entries(svgAttrs)) svg.setAttribute(k, v);
  const shapes: readonly Shape[] = [
    ['rect', { x: 3.5, y: 4, width: 17, height: 16, rx: 2 }],
    ['path', { d: 'M7.5 4 V20 M16.5 4 V20 M7.5 12 H16.5' }],
    ['path', { d: 'M3.5 8 H7.5 M3.5 12 H7.5 M3.5 16 H7.5 M16.5 8 H20.5 M16.5 12 H20.5 M16.5 16 H20.5' }],
  ];
  for (const [tag, attrs] of shapes) {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    svg.append(el);
  }
  return svg;
}

export function icon(name: IconName): SVGSVGElement {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', `icon icon-${name}`);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const [tag, attrs] of SHAPES[name]) {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    svg.append(el);
  }
  return svg;
}
