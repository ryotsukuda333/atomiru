import { describe, expect, it } from 'vitest';
import { normalizeMovieInfo } from '../src/domain/types';
import { formatRuntime, movieInfoText } from '../src/ui/format';
import { metadataFromWork } from '../src/storage/store';
import type { Work } from '../src/domain/types';

describe('映画の上映時間・監督', () => {
  it('normalizeMovieInfo: 正の整数の分・重複なしの監督名だけ。何も無ければnull', () => {
    expect(normalizeMovieInfo({ runtimeMinutes: 106, directors: ['新海誠', ' 新海誠 '] })).toEqual({ runtimeMinutes: 106, directors: ['新海誠'] });
    expect(normalizeMovieInfo({ runtimeMinutes: 0, directors: [] })).toBeNull();
    expect(normalizeMovieInfo({ runtimeMinutes: 1.5 })).toBeNull();
    expect(normalizeMovieInfo({ directors: Array.from({ length: 9 }, (_, i) => `D${i}`) })?.directors).toHaveLength(5);
    expect(normalizeMovieInfo(null)).toBeNull();
    expect(normalizeMovieInfo([1])).toBeNull();
  });

  it('表示: 「1時間46分 · 監督 新海誠」、映画以外はnull', () => {
    expect(formatRuntime(106)).toBe('1時間46分');
    expect(formatRuntime(45)).toBe('45分');
    expect(formatRuntime(120)).toBe('2時間');
    expect(movieInfoText('movie', { runtimeMinutes: 106, directors: ['新海誠'] })).toBe('1時間46分 · 監督 新海誠');
    expect(movieInfoText('movie', { directors: ['A', 'B'] })).toBe('監督 A、B');
    expect(movieInfoText('tv', { runtimeMinutes: 30 })).toBeNull();
    expect(movieInfoText('movie', undefined)).toBeNull();
  });

  it('保存棚metadataへ映画だけ載せる', () => {
    const base: Work = {
      key: 'movie:1', id: 1, mediaType: 'movie', title: 'x', overview: '', posterPath: null, year: 2020, genreIds: [], isJapaneseAnime: false,
    };
    const at = { sourceFetchedAt: '2026-12-20T00:00:00Z' };
    const now = Date.parse('2026-12-20T01:00:00Z');
    expect(metadataFromWork({ ...base, movieInfo: { runtimeMinutes: 90 } }, at, now)?.movieInfo).toEqual({ runtimeMinutes: 90 });
    expect(metadataFromWork(base, at, now)).not.toHaveProperty('movieInfo');
    const tv: Work = { ...base, key: 'tv:1', mediaType: 'tv', movieInfo: { runtimeMinutes: 90 } };
    expect(metadataFromWork(tv, at, now)).not.toHaveProperty('movieInfo');
  });
});
