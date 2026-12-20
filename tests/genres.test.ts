import { describe, expect, it } from 'vitest';
import { DEMO_GENRE_IDS } from '../src/demo/catalog';
import { NO_GENRE, genreLabels, genreName, genreOptions, matchesGenre } from '../src/ui/genres';

describe('genres', () => {
  it('uses familiar Japanese names for standard movie/TV genres', () => {
    expect(genreName(18)).toBe('ドラマ');
    expect(genreName(35)).toBe('コメディ');
    expect(genreName(53)).toBe('スリラー');
    expect(genreName(28)).toBe('アクション');
    expect(genreName(9648)).toBe('ミステリー');
    expect(genreName(878)).toBe('SF');
  });

  it('never offers Animation(16) so it does not duplicate the anime media filter', () => {
    expect(genreName(16)).toBeNull();
    expect(genreName(DEMO_GENRE_IDS.animation)).toBeNull();
    expect(genreLabels([16, 18])).toEqual(['ドラマ']);
  });

  it('dedupes labels across ids (real and demo) and ignores unknown ids', () => {
    expect(genreLabels([18, DEMO_GENRE_IDS.drama, 123456])).toEqual(['ドラマ']);
  });

  it('matches a single genre; no genre matches everything; missing ids never match', () => {
    expect(matchesGenre([18, 35], 'コメディ')).toBe(true);
    expect(matchesGenre([18], 'コメディ')).toBe(false);
    expect(matchesGenre(undefined, 'ドラマ')).toBe(false);
    expect(matchesGenre(undefined, NO_GENRE)).toBe(true);
  });

  it('options come only from the current catalog, unique, and keep the current selection', () => {
    const opts = genreOptions([{ genreIds: [18, 16] }, { genreIds: [DEMO_GENRE_IDS.drama, 35] }]);
    expect(opts).toHaveLength(2);
    expect(new Set(opts)).toEqual(new Set(['ドラマ', 'コメディ']));
    expect(genreOptions([{ genreIds: [18] }], 'ホラー')).toContain('ホラー');
  });
});
