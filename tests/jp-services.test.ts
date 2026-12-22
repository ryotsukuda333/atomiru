import { describe, expect, it } from 'vitest';
import { decodeSoleColumn, encodeSoleColumn, SOLE_MULTI_PREFIX } from '../worker/library';
import { jpServicesFromWatchProviders, soleJpServiceFromWatchProviders } from '../worker/tmdb-adapter';
import { parseJpServices } from '../src/catalog-client/library';
import { SOLE_JP_SERVICES, type Work } from '../src/domain/types';
import { metadataFromWork } from '../src/storage/store';

describe('metadataFromWork: 保存metadataの配信先', () => {
  const src = '2026-12-20T00:00:00.000Z';
  const now = Date.parse(src) + 1000;
  const base: Work = {
    key: 'movie:1' as Work['key'], id: 1, mediaType: 'movie', title: 'T', overview: 'o', posterPath: null,
    year: 2020, genreIds: [18], isJapaneseAnime: false,
  };
  it('jpServices優先（空配列も保つ）・無ければ単社・どちらも無ければ省略', () => {
    expect(metadataFromWork({ ...base, jpServices: ['unext', 'hulu'], soleJpService: 'netflix' }, { sourceFetchedAt: src }, now)?.jpServices).toEqual(['unext', 'hulu']);
    expect(metadataFromWork({ ...base, jpServices: [], soleJpService: 'netflix' }, { sourceFetchedAt: src }, now)?.jpServices).toEqual([]);
    expect(metadataFromWork({ ...base, soleJpService: 'abema' }, { sourceFetchedAt: src }, now)?.jpServices).toEqual(['abema']);
    const none = metadataFromWork(base, { sourceFetchedAt: src }, now)!;
    expect('jpServices' in none).toBe(false);
    expect(none.sourceFetchedAt).toBe(src);
  });
});

const [A, B] = SOLE_JP_SERVICES;

describe('sole column encoding', () => {
  it('keeps the old single-key format for a sole service', () => {
    expect(encodeSoleColumn({ soleJpService: A, jpServices: [A] })).toBe(A);
    expect(decodeSoleColumn(A as string)).toEqual({ sole: A, services: [A] });
  });

  it('encodes multiple and empty confirmed lists as marker strings', () => {
    const multi = encodeSoleColumn({ soleJpService: null, jpServices: [A as string, B as string, A as string] });
    expect(multi).toBe(`${SOLE_MULTI_PREFIX}${A},${B}`);
    expect(decodeSoleColumn(multi)).toEqual({ sole: null, services: [A, B] });
    expect(encodeSoleColumn({ jpServices: [] })).toBe(SOLE_MULTI_PREFIX);
    expect(decodeSoleColumn(SOLE_MULTI_PREFIX)).toEqual({ sole: null, services: [] });
  });

  it('returns null (keep stored value) when unconfirmed and rejects malformed markers', () => {
    expect(encodeSoleColumn({ soleJpService: null })).toBeNull();
    expect(encodeSoleColumn({ jpServices: null })).toBeNull();
    expect(decodeSoleColumn(null)).toBeNull();
    expect(decodeSoleColumn('bogus')).toBeNull();
    expect(decodeSoleColumn(`${SOLE_MULTI_PREFIX}bogus`)).toBeNull();
    expect(decodeSoleColumn(`${SOLE_MULTI_PREFIX}${A},${A}`)).toBeNull();
  });
});

describe('jpServicesFromWatchProviders', () => {
  it('returns null when the flatrate list is not an array', () => {
    expect(jpServicesFromWatchProviders(null)).toBeNull();
  });

  it('returns [] for an empty flatrate list', () => {
    const wp = { id: 1, mediaType: 'movie', jpFlatrateProviders: [], jpFlatrateProviderIds: [] } as never;
    expect(jpServicesFromWatchProviders(wp)).toEqual([]);
  });

  it('ignores unknown providers individually while sole stays null', () => {
    const wp = {
      id: 1,
      mediaType: 'movie',
      jpFlatrateProviders: [
        { id: 999999, name: 'Unknown Service' },
        { id: 999998, name: 'Another Unknown' },
      ],
      jpFlatrateProviderIds: [999999, 999998],
    } as never;
    expect(jpServicesFromWatchProviders(wp)).toEqual([]);
    expect(soleJpServiceFromWatchProviders(wp)).toBeNull();
  });
});

describe('parseJpServices (client)', () => {
  it('accepts unique known keys and rejects invalid input', () => {
    expect(parseJpServices([A, B])).toEqual([A, B]);
    expect(parseJpServices([])).toEqual([]);
    expect(parseJpServices([A, A])).toBeNull();
    expect(parseJpServices(['bogus'])).toBeNull();
    expect(parseJpServices('x')).toBeNull();
    expect(parseJpServices(undefined)).toBeNull();
  });
});
