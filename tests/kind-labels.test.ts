import { describe, expect, it } from 'vitest';
import { FILTERS } from '../src/domain/index';
import { FILTER_LABELS, FILTER_ORDER, cardMetaText, cardTags, mediaLabel } from '../src/ui/format';

describe('種類の表示名', () => {
  it('並びはすべて、映画、ドラマ、アニメ（内部filterはtvのまま）', () => {
    expect(FILTER_ORDER.map((f) => FILTER_LABELS[f])).toEqual(['すべて', '映画', 'ドラマ', 'アニメ']);
    expect(FILTER_ORDER).toContain('tv');
    expect([...FILTER_ORDER].sort()).toEqual([...FILTERS].sort());
  });

  it('ドラマ該当のtvだけを「ドラマ」と呼び、他のtvは「シリーズ」', () => {
    expect(mediaLabel('tv', false, [18])).toBe('ドラマ');
    expect(mediaLabel('tv', false, [18, 35])).toBe('ドラマ');
    expect(mediaLabel('tv', false, [35])).toBe('シリーズ');
    expect(mediaLabel('tv', false, [16, 18])).toBe('シリーズ');
    expect(mediaLabel('tv', false)).toBe('シリーズ');
    expect(mediaLabel('tv', null, [18])).toBe('シリーズ');
    expect(mediaLabel('tv', true, [16, 18])).toBe('シリーズ・アニメ');
  });

  it('映画はジャンルにドラマがあっても「映画」。日本アニメ映画は映画とアニメの両方', () => {
    expect(mediaLabel('movie', false, [18])).toBe('映画');
    expect(mediaLabel('movie', true, [16])).toBe('映画・アニメ');
    expect(cardTags('movie', true, 2020, [16]).map((t) => t.label)).toEqual(['映画', '日本アニメ', '2020']);
  });

  it('カードタグとmeta文字列もドラマ該当ならドラマ', () => {
    expect(cardTags('tv', false, 2021, [18]).map((t) => t.label)).toEqual(['ドラマ', '2021']);
    expect(cardTags('tv', false, null, [35]).map((t) => t.label)).toEqual(['シリーズ']);
    expect(cardMetaText('tv', false, 2021, [18])).toBe('ドラマ · 2021');
  });
});
