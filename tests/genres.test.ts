import { describe, expect, it } from 'vitest';
import { DEMO_GENRE_IDS } from '../src/demo/catalog';
import { makeWorkKey } from '../src/domain/index';
import {
  NO_GENRE,
  genreAllowedFor,
  genreKeptAfterKindChange,
  genreLabels,
  genreName,
  genreOptions,
  genreRefillId,
  matchesGenre,
} from '../src/ui/genres';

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
    const opts = genreOptions([w('movie', 1, [18, 16]), w('movie', 2, [DEMO_GENRE_IDS.drama, 35])]);
    expect(opts).toHaveLength(2);
    expect(new Set(opts)).toEqual(new Set(['ドラマ', 'コメディ']));
    expect(genreOptions([w('movie', 1, [18])], 'ホラー')).toContain('ホラー');
  });

  const catalog = [
    w('movie', 1, [27, 18]),
    w('tv', 2, [10764]),
    w('tv', 3, [18, 9648]),
    w('tv', 4, [16, 10765], true),
    w('movie', 5, [16, 14], true),
  ];

  it('limits options to works of the selected kind (movie never offers TV-only reality)', () => {
    expect(genreOptions(catalog, NO_GENRE, 'movie')).toEqual(expect.arrayContaining(['ホラー', 'ドラマ']));
    expect(genreOptions(catalog, NO_GENRE, 'movie')).not.toContain('リアリティ');
    expect(genreOptions(catalog, NO_GENRE, 'movie')).not.toContain('SF・ファンタジー');
    // ドラマ(tv)は18を含む非アニメTVだけ: リアリティのみの作品は対象外。
    expect(new Set(genreOptions(catalog, NO_GENRE, 'tv'))).toEqual(new Set(['ドラマ', 'ミステリー']));
    expect(new Set(genreOptions(catalog, NO_GENRE, 'anime'))).toEqual(new Set(['SF・ファンタジー', 'ファンタジー']));
    expect(genreOptions(catalog, NO_GENRE, 'all')).toContain('リアリティ');
    // 種類に合わない選択中の値は残さない。
    expect(genreOptions(catalog, 'リアリティ', 'movie')).not.toContain('リアリティ');
  });

  it('kind change keeps a compatible genre and drops an incompatible one', () => {
    expect(genreKeptAfterKindChange(catalog, 'リアリティ', 'movie')).toBe(false);
    expect(genreKeptAfterKindChange(catalog, 'ホラー', 'movie')).toBe(true);
    expect(genreKeptAfterKindChange(catalog, 'ホラー', 'tv')).toBe(false);
    expect(genreKeptAfterKindChange(catalog, NO_GENRE, 'tv')).toBe(true);
    // 判断済みかどうかは見ない（一覧にあれば残す）。
    expect(genreKeptAfterKindChange(catalog, 'ドラマ', 'tv')).toBe(true);
  });

  it('refill genre id is one real TMDB id fitting the kind; never 16/demo; none without a genre', () => {
    expect(genreRefillId(NO_GENRE, 'movie')).toBeNull();
    expect(genreRefillId('ホラー', 'movie')).toBe(27);
    expect(genreRefillId('ドラマ', 'all')).toBe(18);
    expect(genreRefillId('リアリティ', 'movie')).toBeNull();
    expect(genreRefillId('リアリティ', 'all')).toBe(10764);
    expect(genreRefillId('未知', 'all')).toBeNull();
    expect(genreAllowedFor('SF', 'tv')).toBe(false);
    expect(genreAllowedFor('SF・ファンタジー', 'tv')).toBe(true);
  });
});

function w(mediaType: 'movie' | 'tv', id: number, genreIds: number[], isJapaneseAnime = false) {
  return { key: makeWorkKey(mediaType, id), genreIds, isJapaneseAnime };
}
