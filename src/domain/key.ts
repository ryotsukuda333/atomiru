import type { MediaType, WorkKey } from './types';

const KEY_PATTERN = /^(movie|tv):([1-9][0-9]{0,15})$/;

export function isMediaType(value: unknown): value is MediaType {
  return value === 'movie' || value === 'tv';
}

/** 正の安全整数か（0・負数・小数・NaN・2^53以上は不可）。 */
export function isWorkId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** `movie:123`/`tv:123`を分解する。先頭ゼロ・空白・符号・非安全整数はnull。 */
export function parseWorkKey(value: unknown): { mediaType: MediaType; id: number } | null {
  if (typeof value !== 'string') return null;
  const m = KEY_PATTERN.exec(value);
  if (!m) return null;
  const mediaType = m[1];
  const id = Number(m[2]);
  if (!isMediaType(mediaType) || !isWorkId(id)) return null;
  return { mediaType, id };
}

export function isWorkKey(value: unknown): value is WorkKey {
  return parseWorkKey(value) !== null;
}

/** 型付きkeyを作る。不正なmediaType/idは例外。 */
export function makeWorkKey(mediaType: MediaType, id: number): WorkKey {
  if (!isMediaType(mediaType)) throw new TypeError(`invalid mediaType: ${String(mediaType)}`);
  if (!isWorkId(id)) throw new RangeError(`invalid work id: ${String(id)}`);
  return `${mediaType}:${id}` as WorkKey;
}

export function mediaTypeOfKey(key: WorkKey): MediaType {
  return key.startsWith('movie:') ? 'movie' : 'tv';
}
