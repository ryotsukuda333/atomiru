import { describe, expect, it, vi } from 'vitest';
import type { WorkKey } from '../src/domain/types';
import { loadNetflixIds, NETFLIX_IDS_PATH, netflixLink, parseNetflixIds } from '../src/ui/netflix';

const K = 'movie:123' as WorkKey;

function jsonResponse(body: string, init: { status?: number; type?: string } = {}): Response {
  return new Response(body, { status: init.status ?? 200, headers: { 'content-type': init.type ?? 'application/json' } });
}

describe('netflix-ids 解析', () => {
  it('平坦なkey→6〜9桁の数字文字列だけを受け付ける', () => {
    const m = parseNetflixIds({
      'movie:123': '81234567',
      'tv:9': '1234567',
      'tv:10': '123456789',
      'tv:11': '123456', // 6桁（古い作品ID）
      'tv:16': '12345', // 5桁
      'tv:12': '1234567890', // 10桁
      'tv:13': 81234567, // 数値
      'tv:14': 'https://evil.example/81234567',
      'tv:15': ' 81234567',
      'bad:1': '81234567',
      'movie:0': '81234567',
    });
    expect([...m.entries()]).toEqual([
      ['movie:123', '81234567'],
      ['tv:9', '1234567'],
      ['tv:10', '123456789'],
      ['tv:11', '123456'],
    ]);
  });

  it('6桁IDから作品ページURLを組み立てる', () => {
    const link = netflixLink(K, 'x', new Map([[K, '700123']]), false);
    expect(link).toMatchObject({ href: 'https://www.netflix.com/jp/title/700123', kind: 'title' });
    expect(netflixLink(K, null, new Map([[K, '70012']]), false)).toBeNull();
  });

  it('配列・null・非素オブジェクトは空', () => {
    expect(parseNetflixIds([]).size).toBe(0);
    expect(parseNetflixIds(null).size).toBe(0);
    expect(parseNetflixIds('x').size).toBe(0);
    expect(parseNetflixIds(new Map()).size).toBe(0);
  });
});

describe('netflixLink', () => {
  const ids = new Map([[K, '81234567']]);
  it('検証済みIDは作品ページ', () => {
    expect(netflixLink(K, 'タイトル', ids, false)).toEqual({
      href: 'https://www.netflix.com/jp/title/81234567',
      label: 'Netflixで開く ↗',
      kind: 'title',
    });
  });
  it('IDが無ければ題名（trim）で検索URL', () => {
    expect(netflixLink('tv:5' as WorkKey, '  進撃 & 巨人?  ', ids, false)).toEqual({
      href: `https://www.netflix.com/search?q=${encodeURIComponent('進撃 & 巨人?')}`,
      label: 'Netflixで検索 ↗',
      kind: 'search',
    });
  });
  it('題名不明・架空デモはリンク無し', () => {
    expect(netflixLink('tv:5' as WorkKey, null, ids, false)).toBeNull();
    expect(netflixLink('tv:5' as WorkKey, '   ', ids, false)).toBeNull();
    expect(netflixLink(K, 'タイトル', ids, true)).toBeNull();
  });
});

describe('netflix-ids 読込', () => {
  it('同一オリジンの固定パスを1回だけGETし、成功時は解析結果', async () => {
    const f = vi.fn(async () => jsonResponse(JSON.stringify({ 'movie:123': '81234567' })));
    const m = await loadNetflixIds(f);
    expect(f).toHaveBeenCalledTimes(1);
    const [path, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(path).toBe(NETFLIX_IDS_PATH);
    expect(init).toMatchObject({ method: 'GET', credentials: 'same-origin', redirect: 'error' });
    expect(m.get(K)).toBe('81234567');
  });

  it('404・非JSON・壊れたJSON・例外は空（検索へフォールバック）', async () => {
    expect((await loadNetflixIds(async () => jsonResponse('{}', { status: 404 }))).size).toBe(0);
    expect((await loadNetflixIds(async () => jsonResponse('{"movie:123":"81234567"}', { type: 'text/html' }))).size).toBe(0);
    expect((await loadNetflixIds(async () => jsonResponse('{'))).size).toBe(0);
    expect((await loadNetflixIds(async () => Promise.reject(new Error('x')))).size).toBe(0);
  });

  it('時間切れで中断して空', async () => {
    const f = (_: string, init: RequestInit): Promise<Response> =>
      new Promise((_r, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    expect((await loadNetflixIds(f, 10)).size).toBe(0);
  });
});
