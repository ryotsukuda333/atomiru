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
    expect(cardTags('movie', true, 2020, [16]).map((t) => t.label)).toEqual(['映画', 'アニメ', '2020']);
  });

  it('アニメタグは日本アニメだけに付き、見た目（kind）は映画などの媒体タグと同じ', () => {
    const tags = cardTags('tv', true, 2022, [16]);
    expect(tags).toEqual([
      { kind: 'media', label: 'シリーズ' },
      { kind: 'media', label: 'アニメ' },
      { kind: 'year', label: '2022' },
    ]);
    expect(cardTags('tv', false, null, [16]).map((t) => t.label)).not.toContain('アニメ');
    expect(cardTags('movie', null, null, [16]).map((t) => t.label)).not.toContain('アニメ');
    for (const t of [...cardTags('movie', true, 2020), ...cardTags('tv', true, 2020)]) expect(t.label).not.toBe('日本アニメ');
  });

  it('カードタグとmeta文字列もドラマ該当ならドラマ', () => {
    expect(cardTags('tv', false, 2021, [18]).map((t) => t.label)).toEqual(['ドラマ', '2021']);
    expect(cardTags('tv', false, null, [35]).map((t) => t.label)).toEqual(['シリーズ']);
    expect(cardMetaText('tv', false, 2021, [18])).toBe('ドラマ · 2021');
  });
});
