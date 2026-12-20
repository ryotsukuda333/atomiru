import { describe, expect, it } from 'vitest';
import indexHtml from '../index.html?raw';
import infoSource from '../src/ui/info.ts?raw';
import {
  PublicSiteUrlError,
  SHARE_INTENT_BASE,
  SHARE_TITLE_MAX,
  TITLE_HASHTAG_MAX,
  applyPublicUrlToHtml,
  parsePublicSiteUrl,
  parseSharePagePath,
  runtimePublicUrl,
  shareWorkUrl,
  shareIntentUrl,
  shareText,
  shareTitle,
  titleHashtag,
} from '../src/ui/share';

// 実際の投稿・外部通信はしない（URL文字列を組み立てて検査するだけ）。

describe('VITE_PUBLIC_SITE_URL の検証', () => {
  it('未設定・空はnull', () => {
    expect(parsePublicSiteUrl(undefined)).toBeNull();
    expect(parsePublicSiteUrl('')).toBeNull();
    expect(parsePublicSiteUrl('  ')).toBeNull();
  });

  it('https の公開originだけを正規化して受け付ける', () => {
    expect(parsePublicSiteUrl('https://atomiru.example.com')).toBe('https://atomiru.example.com/');
    expect(parsePublicSiteUrl('https://Atomiru.Example.com/')).toBe('https://atomiru.example.com/');
    expect(parsePublicSiteUrl('https://atomiru.example.com:443/')).toBe('https://atomiru.example.com/');
  });

  it.each([
    ['http://atomiru.example.com', 'https'],
    ['https://user:pass@atomiru.example.com', '認証情報'],
    ['https://user@atomiru.example.com', '認証情報'],
    ['https://localhost', 'ドメイン名'],
    ['https://app.localhost', 'ループバック'],
    ['https://127.0.0.1', 'IPアドレス'],
    ['https://2130706433', 'IPアドレス'],
    ['https://10.0.0.5', 'IPアドレス'],
    ['https://192.168.1.2', 'IPアドレス'],
    ['https://[::1]', 'IPアドレス'],
    ['https://nas.local', 'ループバック'],
    ['https://atomiru.example.com/?ref=x', 'クエリ'],
    ['https://atomiru.example.com/?', 'クエリ'],
    ['https://atomiru.example.com/#top', 'フラグメント'],
    ['https://atomiru.example.com/app', 'パス'],
    ['https://atomiru.example.com:8443', 'ポート'],
    ['https://atomiru.example .com', '空白'],
    ['javascript:alert(1)', 'https'],
    ['not a url', '空白'],
    ['atomiru.example.com', 'URL'],
  ])('%s は明確なエラー', (raw, reason) => {
    expect(() => parsePublicSiteUrl(raw)).toThrow(PublicSiteUrlError);
    expect(() => parsePublicSiteUrl(raw)).toThrow(reason);
    expect(() => parsePublicSiteUrl(raw)).toThrow('VITE_PUBLIC_SITE_URL');
  });

  it('アプリ実行時は不正値でも例外にせずnull（送らない）', () => {
    expect(runtimePublicUrl('http://localhost:5173')).toBeNull();
    expect(runtimePublicUrl(undefined)).toBeNull();
    expect(runtimePublicUrl('https://atomiru.example.com')).toBe('https://atomiru.example.com/');
  });
});

function params(href: string): URLSearchParams {
  expect(href.startsWith(`${SHARE_INTENT_BASE}?`)).toBe(true);
  return new URL(href).searchParams;
}

describe('Xでシェアのintent URL', () => {
  it('作品名と定型文をtextに、設定済みの公開URLから作った作品別共有ページだけをurlに渡す', () => {
    const href = shareIntentUrl({ title: '夜明けの&?#=作品', isReal: true, publicUrl: 'https://atomiru.example.com/', key: 'movie:123' })!;
    const p = params(href);
    expect([...p.keys()].sort()).toEqual(['text', 'url']);
    expect(p.get('text')).toBe('アトミルで『夜明けの&?#=作品』を選びました。 #アトミル #夜明けの作品');
    expect(p.get('url')).toBe('https://atomiru.example.com/share/movie/123');
    // 生の記号がクエリを壊さない（URLSearchParamsでエンコード済み）。
    expect(href).not.toContain('&?#=');
  });

  it('作品名由来のハッシュタグ: 空白・記号・絵文字を除き、全角英数字は正規化', () => {
    expect(titleHashtag('ハリー・ポッターと 賢者の石')).toBe('#ハリーポッターと賢者の石');
    expect(titleHashtag('ＳＰＹ×ＦＡＭＩＬＹ')).toBe('#SPYFAMILY');
    expect(titleHashtag('Mr. & Mrs. Smith!? 🎬')).toBe('#MrMrsSmith');
    expect(titleHashtag('ジョジョの奇妙な冒険 第2部')).toBe('#ジョジョの奇妙な冒険第2部');
    expect(titleHashtag('東京リベンジャーズ\u202e')).toBe('#東京リベンジャーズ');
    expect(titleHashtag('Café')).toBe('#Café');
  });

  it('ハッシュタグにしない: 空・記号だけ・数字だけ・長大・#アトミルと重複', () => {
    for (const t of [null, '', '  ', '!?・…', '🎬🍿', '1917', '２０４６', '24 / 7', '_', 'アトミル', '#アトミル', 'あ'.repeat(TITLE_HASHTAG_MAX + 1)]) {
      expect(titleHashtag(t)).toBeNull();
    }
    expect(titleHashtag('あ'.repeat(TITLE_HASHTAG_MAX))).toBe(`#${'あ'.repeat(TITLE_HASHTAG_MAX)}`);
    // 数字で始まっても文字を含めば使う。
    expect(titleHashtag('2001年宇宙の旅')).toBe('#2001年宇宙の旅');
  });

  it('本文は「#アトミル」の後に作品タグ。作れない時は#アトミルだけ、重複しない', () => {
    const text = (title: string): string => params(shareIntentUrl({ title, isReal: true, publicUrl: null })!).get('text')!;
    expect(text('1917')).toBe('アトミルで『1917』を選びました。 #アトミル');
    expect(text('アトミル')).toBe('アトミルで『アトミル』を選びました。 #アトミル');
    expect(text('君の名は。')).toBe('アトミルで『君の名は。』を選びました。 #アトミル #君の名は');
    expect(text('君の名は。').match(/#アトミル/g)).toHaveLength(1);
    expect(shareText('作品', '#アトミル')).toBe('アトミルで『作品』を選びました。 #アトミル');
  });

  it('本番（公開URL設定時）は作品タグ付きの本文と作品別共有ページURLを渡す。映画とTVの同IDは別URL', () => {
    const p = params(shareIntentUrl({ title: 'インセプション', isReal: true, publicUrl: 'https://atomiru.example.com/', key: 'movie:27205' })!);
    expect(p.get('text')).toBe('アトミルで『インセプション』を選びました。 #アトミル #インセプション');
    expect(p.get('url')).toBe('https://atomiru.example.com/share/movie/27205');
    expect([...p.keys()].sort()).toEqual(['text', 'url']);
    const tv = params(shareIntentUrl({ title: '作品', isReal: true, publicUrl: 'https://atomiru.example.com', key: 'tv:27205' })!);
    expect(tv.get('url')).toBe('https://atomiru.example.com/share/tv/27205');
  });

  it('公開URL未設定・不正時は本文のみ（localhost等は送らない）', () => {
    for (const publicUrl of [null, 'http://localhost:5173/', 'https://127.0.0.1/']) {
      const p = params(shareIntentUrl({ title: '作品', isReal: true, publicUrl, key: 'movie:1' })!);
      expect([...p.keys()]).toEqual(['text']);
    }
  });

  it('作品キーが無い・不正なら url を付けない（任意文字列・ID以外を渡さない）', () => {
    for (const key of [undefined, null, '', 'movie:0', 'movie:01', 'movie:-1', 'movie:1.5', 'tv:9007199254740992', 'person:1', 'movie:1?x=1', 'movie:1/../x', ' movie:1', 'movie:1#a', 'https://evil.example.com/']) {
      const p = params(shareIntentUrl({ title: '作品', isReal: true, publicUrl: 'https://atomiru.example.com/', key })!);
      expect([...p.keys()], String(key)).toEqual(['text']);
    }
  });

  it('shareWorkUrl: 検証済み公開originと作品キーからだけ組み、クエリ・記録・現在のURLを含めない', () => {
    expect(shareWorkUrl('https://atomiru.example.com/', 'tv:9007199254740991')).toBe('https://atomiru.example.com/share/tv/9007199254740991');
    expect(shareWorkUrl(null, 'movie:1')).toBeNull();
    expect(shareWorkUrl('https://atomiru.example.com/?q=1', 'movie:1')).toBeNull();
    expect(shareWorkUrl('http://localhost:5173', 'movie:1')).toBeNull();
    const href = shareIntentUrl({ title: '作品', isReal: true, publicUrl: 'https://atomiru.example.com/', key: 'movie:5' })!;
    const url = new URL(params(href).get('url')!);
    expect(url.search).toBe('');
    expect(url.hash).toBe('');
    expect(href).not.toMatch(/localhost|127\.0|movie%3A|tv%3A/);
  });

  it('parseSharePagePath: 固定形式の正の安全整数だけ', () => {
    expect(parseSharePagePath('/share/movie/123')).toEqual({ mediaType: 'movie', id: 123 });
    expect(parseSharePagePath('/share/tv/123')).toEqual({ mediaType: 'tv', id: 123 });
    for (const p of ['/share/movie/0', '/share/movie/01', '/share/movie/123/', '/share/movie/-1', '/share/person/1', '/share/movie/9007199254740992', '/share/movie/1e3', '/share/Movie/1', '/share/movie/%31', '/share/movie']) {
      expect(parseSharePagePath(p), p).toBeNull();
    }
  });

  it('架空デモ・作品名なし（未取得・期限切れ）・空白のみは出さない', () => {
    expect(shareIntentUrl({ title: '作品', isReal: false, publicUrl: null })).toBeNull();
    expect(shareIntentUrl({ title: null, isReal: true, publicUrl: null })).toBeNull();
    expect(shareIntentUrl({ title: '', isReal: true, publicUrl: null })).toBeNull();
    expect(shareIntentUrl({ title: ' \u200b\n ', isReal: true, publicUrl: null })).toBeNull();
  });

  it('長い作品名は書記素単位で安全に短縮し、制御文字は除く', () => {
    const long = '👨‍👩‍👧'.repeat(SHARE_TITLE_MAX + 10);
    const t = shareTitle(long)!;
    expect(t.endsWith('…')).toBe(true);
    expect(t).toBe(`${'👨‍👩‍👧'.repeat(SHARE_TITLE_MAX - 1)}…`);
    expect(shareTitle('あ'.repeat(SHARE_TITLE_MAX))).toBe('あ'.repeat(SHARE_TITLE_MAX));
    expect(shareTitle('  題\u202e名\n\t続き ')).toBe('題名 続き');
    const text = params(shareIntentUrl({ title: 'あ'.repeat(500), isReal: true, publicUrl: null })!).get('text')!;
    expect(text.length).toBeLessThan(100);
  });
});

describe('index.html のhead', () => {
  it('日本語title・description・OGP・twitter:cardを静的に持ち、未設定時は相対画像でcanonical等なし', () => {
    expect(indexHtml).toContain('<title>アトミル｜Netflixの映画・ドラマ・アニメをスワイプで探す</title>');
    for (const needle of [
      '<meta name="description"',
      '<meta property="og:title"',
      '<meta property="og:description"',
      '<meta property="og:image" content="/brand/atomiru-share.png"',
      '<meta property="og:image:alt"',
      '<meta name="twitter:card" content="summary_large_image"',
      '<meta name="twitter:title"',
      '<meta name="twitter:description"',
      '<meta name="twitter:image" content="/brand/atomiru-share.png"',
      '<meta name="twitter:image:alt"',
    ]) {
      expect(indexHtml).toContain(needle);
    }
    expect(applyPublicUrlToHtml(indexHtml, null)).toBe(indexHtml);
    expect(indexHtml).not.toMatch(/rel="canonical"|og:url|https?:\/\//);
    expect(indexHtml).not.toMatch(/<script[^>]+src="https?:/);
  });

  it('公開URL設定時は画像を絶対URLにし、canonicalとog:urlを加える', () => {
    const out = applyPublicUrlToHtml(indexHtml, 'https://atomiru.example.com/');
    expect(out).toContain('<link rel="canonical" href="https://atomiru.example.com/" />');
    expect(out).toContain('<meta property="og:url" content="https://atomiru.example.com/" />');
    expect(out).toContain('<meta property="og:image" content="https://atomiru.example.com/brand/atomiru-share.png"');
    expect(out).toContain('<meta name="twitter:image" content="https://atomiru.example.com/brand/atomiru-share.png"');
    expect(out).not.toContain('content="/brand/atomiru-share.png"');
    expect(() => applyPublicUrlToHtml(indexHtml, 'https://localhost/')).toThrow(PublicSiteUrlError);
  });
});

describe('プライバシーポリシー', () => {
  it('Xへ渡す範囲を記載している', () => {
    expect(infoSource).toContain('Xでシェア');
    expect(infoSource).toContain('記録や履歴、端末の情報、表示中のページのURLやクエリは渡しません');
    expect(infoSource).toContain('/share/movie/番号 または /share/tv/番号');
    expect(infoSource).toContain('番号はTMDBが公開している作品番号だけ');
    expect(infoSource).not.toContain('作品の識別番号、記録や履歴');
    expect(infoSource).toContain('ハッシュタグ（#アトミルと、作れる場合は作品名から作ったタグ）');
  });
});
