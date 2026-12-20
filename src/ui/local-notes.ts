// PCプレビュー専用：/local-notes.json（作品キー→独自の補足説明。平坦なJSON）を起動時に1回だけ読む。
// 任意機能。404・通信失敗・時間切れ・不正形式はすべて「無し」として無視する。
// カタログ・端末保存には一切書かない。表示時に日本語あらすじが空の作品だけで使う。
import { isMediaType, isWorkId } from '../domain/key';
import type { WorkKey } from '../domain/types';

export const LOCAL_NOTES_PATH = '/local-notes.json';
export const LOCAL_NOTES_TIMEOUT_MS = 2000;
export const MAX_LOCAL_NOTES = 1000;
export const MAX_LOCAL_NOTE_CHARS = 1200;
export const MAX_LOCAL_NOTES_BYTES = 512 * 1024;

export type LocalNotes = ReadonlyMap<WorkKey, string>;
type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

const KEY_PATTERN = /^(movie|tv):([1-9][0-9]{0,15})$/;
// eslint-disable-next-line no-control-regex
const NOTE_FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uD800-\uDFFF]/u;

/** 平坦なkey→stringだけを受け付ける。不正な項目は個別に捨てる。全体が不正なら空。 */
export function parseLocalNotes(input: unknown): LocalNotes {
  const out = new Map<WorkKey, string>();
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return out;
  if (Object.getPrototypeOf(input) !== Object.prototype) return out;
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (out.size >= MAX_LOCAL_NOTES) break;
    const m = KEY_PATTERN.exec(k);
    if (!m || !isMediaType(m[1]) || !isWorkId(Number(m[2]))) continue;
    if (typeof v !== 'string') continue;
    const text = v.trim();
    if (text.length === 0 || [...text].length > MAX_LOCAL_NOTE_CHARS || NOTE_FORBIDDEN.test(text)) continue;
    out.set(k as WorkKey, text);
  }
  return out;
}

/** 起動時に1回だけ呼ぶ。失敗しても例外を投げず空を返す。 */
export async function loadLocalNotes(fetchPort: FetchLike, timeoutMs = LOCAL_NOTES_TIMEOUT_MS): Promise<LocalNotes> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchPort(LOCAL_NOTES_PATH, {
      method: 'GET',
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: ctrl.signal,
    });
    if (!res.ok) return new Map();
    const type = res.headers.get('content-type') ?? '';
    if (!/^application\/json\b/i.test(type)) return new Map();
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_LOCAL_NOTES_BYTES) return new Map();
    const text = await res.text();
    if (text.length > MAX_LOCAL_NOTES_BYTES) return new Map();
    return parseLocalNotes(JSON.parse(text));
  } catch {
    return new Map();
  } finally {
    clearTimeout(timer);
  }
}
