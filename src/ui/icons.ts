// 自作の線画アイコン（インラインSVG・外部画像なし）。色はcurrentColor、装飾なのでaria-hidden。
const NS = 'http://www.w3.org/2000/svg';

export type IconName = 'bell' | 'gear' | 'cross' | 'heart' | 'film' | 'bookmark' | 'chevron' | 'dice' | 'arrow';

type Shape = readonly [tag: 'path' | 'circle' | 'rect', attrs: Readonly<Record<string, string | number>>];

/** 歯車の外形（8枚歯）。中心(12,12)、歯先r=9.6、歯元r=7.2。 */
function gearPath(): string {
  const pt = (r: number, deg: number): string => {
    const a = (deg * Math.PI) / 180;
    return `${(12 + r * Math.cos(a)).toFixed(2)} ${(12 + r * Math.sin(a)).toFixed(2)}`;
  };
  const parts: string[] = [];
  for (let i = 0; i < 8; i++) {
    const c = i * 45;
    parts.push(`${i === 0 ? 'M' : 'L'}${pt(7.2, c - 13)}`, `L${pt(9.6, c - 7.5)}`, `L${pt(9.6, c + 7.5)}`, `L${pt(7.2, c + 13)}`);
  }
  return `${parts.join(' ')} Z`;
}

const SHAPES: Record<IconName, readonly Shape[]> = {
  bell: [
    ['path', { d: 'M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 1.75H5z' }],
    ['path', { d: 'M10.2 20.6a1.9 1.9 0 0 0 3.6 0' }],
    ['path', { d: 'M12 3.6v1.9' }],
  ],
  gear: [
    ['path', { d: gearPath() }],
    ['circle', { cx: 12, cy: 12, r: 3 }],
  ],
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
  dice: [
    ['rect', { x: 4, y: 4, width: 16, height: 16, rx: 3 }],
    ['circle', { cx: 8.6, cy: 8.6, r: 1.1, fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: 12, cy: 12, r: 1.1, fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: 15.4, cy: 15.4, r: 1.1, fill: 'currentColor', stroke: 'none' }],
  ],
};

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
