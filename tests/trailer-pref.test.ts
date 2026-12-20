// YouTube予告編の自動再生設定（always/wifi/off）・メニューのセレクト・通知イベント・告知の回帰テスト。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import infoSource from '../src/ui/info.ts?raw';
import appSource from '../src/ui/app.ts?raw';
import settingsSource from '../src/ui/settings.ts?raw';
import {
  POSTER_ZOOM_KEY,
  TRAILER_MODE_EVENT,
  TRAILER_MODE_KEY,
  canAutoplayTrailer,
  readPosterZoom,
  readTrailerMode,
  writeTrailerMode,
} from '../src/ui/action-pref';

const stylesCss = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf8');
const readme = readFileSync(fileURLToPath(new URL('../README.md', import.meta.url)), 'utf8');

function memoryStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

function fnBody(name: string): string {
  const start = appSource.indexOf(`private ${name}(`);
  expect(start, name).toBeGreaterThan(-1);
  return appSource.slice(start, appSource.indexOf('\n  }\n', start));
}

describe('readTrailerMode / writeTrailerMode', () => {
  it('既定はalways。wifi/offだけ保存し、alwaysに戻すとキーを消す', () => {
    const s = memoryStorage();
    expect(readTrailerMode(s)).toBe('always');
    writeTrailerMode(s, 'wifi');
    expect(s.map.get(TRAILER_MODE_KEY)).toBe('wifi');
    expect(readTrailerMode(s)).toBe('wifi');
    writeTrailerMode(s, 'off');
    expect(readTrailerMode(s)).toBe('off');
    writeTrailerMode(s, 'always');
    expect(s.map.has(TRAILER_MODE_KEY)).toBe(false);
    expect(readTrailerMode(s)).toBe('always');
  });

  it('不正な保存値はalways', () => {
    const s = memoryStorage();
    for (const v of ['', 'on', 'WIFI', '1', 'null']) {
      s.map.set(TRAILER_MODE_KEY, v);
      expect(readTrailerMode(s)).toBe('always');
    }
  });

  it('読み書き不可・storageなしでも例外を出さずalways', () => {
    const broken = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    };
    expect(readTrailerMode(broken)).toBe('always');
    expect(() => writeTrailerMode(broken, 'off')).not.toThrow();
    expect(readTrailerMode(null)).toBe('always');
    expect(() => writeTrailerMode(null, 'wifi')).not.toThrow();
  });

  it('拡大設定と独立（別キーで互いに影響しない）', () => {
    const s = memoryStorage();
    expect(TRAILER_MODE_KEY).not.toBe(POSTER_ZOOM_KEY);
    writeTrailerMode(s, 'off');
    expect(readPosterZoom(s)).toBe(true);
    s.map.set(POSTER_ZOOM_KEY, '0');
    expect(readTrailerMode(s)).toBe('off');
  });
});

describe('canAutoplayTrailer', () => {
  it('alwaysは接続不明でも可、offは常に不可', () => {
    expect(canAutoplayTrailer('always')).toBe(true);
    expect(canAutoplayTrailer('always', null)).toBe(true);
    expect(canAutoplayTrailer('always', { type: 'cellular' })).toBe(true);
    expect(canAutoplayTrailer('off')).toBe(false);
    expect(canAutoplayTrailer('off', { type: 'wifi' })).toBe(false);
  });

  it("wifiはtype==='wifi'だけ可。不明・他種別・effectiveTypeだけでは不可", () => {
    expect(canAutoplayTrailer('wifi', { type: 'wifi' })).toBe(true);
    expect(canAutoplayTrailer('wifi')).toBe(false);
    expect(canAutoplayTrailer('wifi', null)).toBe(false);
    expect(canAutoplayTrailer('wifi', {})).toBe(false);
    for (const type of ['cellular', 'ethernet', 'unknown', 'none', 'other', 'WIFI']) {
      expect(canAutoplayTrailer('wifi', { type })).toBe(false);
    }
    expect(canAutoplayTrailer('wifi', { effectiveType: '4g' } as unknown as { type?: string })).toBe(false);
  });

  it('saveData=trueならどのモードでも不可', () => {
    expect(canAutoplayTrailer('always', { saveData: true })).toBe(false);
    expect(canAutoplayTrailer('wifi', { type: 'wifi', saveData: true })).toBe(false);
    expect(canAutoplayTrailer('always', { saveData: false })).toBe(true);
  });
});

describe('メニューとapp', () => {
  it('セレクトはオン(always)/Wi-Fi接続時のみ(wifi)/オフ(off)で、設定文に3秒・無音・YouTube通信・判定不可時の扱い', () => {
    expect(settingsSource).toContain("always: 'オン'");
    expect(settingsSource).toContain("wifi: 'Wi-Fi接続時のみ'");
    expect(settingsSource).toContain("off: 'オフ'");
    expect(settingsSource).toContain("'YouTube予告編の自動再生'");
    expect(settingsSource).toContain("id: 'trailer-mode'");
    expect(settingsSource).toMatch(/3秒後に音声なしで再生/);
    expect(settingsSource).toMatch(/YouTubeへ通信/);
    expect(settingsSource).toMatch(/判定できない時は再生しません/);
    expect(settingsSource).toMatch(/posterZoomPref\(ctx\),\n\s+trailerModePref\(ctx\),/);
  });

  it('appはtrailerModeを読み込み、変更時に保存してatomiru-trailer-modeをdocumentへ通知', () => {
    expect(TRAILER_MODE_EVENT).toBe('atomiru-trailer-mode');
    expect(appSource).toContain('private trailerMode: TrailerMode = readTrailerMode(defaultPrefStorage());');
    const body = fnBody('setTrailerMode');
    expect(body).toContain('this.trailerMode = mode;');
    expect(body).toContain('writeTrailerMode(defaultPrefStorage(), mode);');
    expect(body).toContain('document.dispatchEvent(new CustomEvent');
    expect(body).toContain('TRAILER_MODE_EVENT');
    expect(body).not.toMatch(/posterZoom|writePosterZoom/);
    expect(fnBody('setPosterZoom')).not.toMatch(/trailer/i);
  });

  it('セレクトは44px以上で、狭い幅では折り返す', () => {
    const m = stylesCss.match(/\n\.settings-select \{([^}]*)\}/);
    expect(m).not.toBeNull();
    expect(m![1]).toContain('min-height: 44px');
    expect(m![1]).toContain('max-width: 100%');
    expect(stylesCss).toMatch(/\.settings-pref-select \{[^}]*flex-wrap: wrap/);
  });
});

describe('規約・ポリシー・クレジット・README', () => {
  it('ポリシーにYouTube埋め込みの外部送信・プライバシー強化モード・広告の可能性・オフ方法', () => {
    const sec = infoSource.slice(infoSource.indexOf("'data-fid': 'privacy-youtube'"));
    expect(sec).toContain('プライバシー強化モード');
    for (const w of ['動画ID', 'オリジン', 'IPアドレス', '広告を表示', '「オフ」', 'Googleのプライバシーポリシー']) {
      expect(sec).toContain(w);
    }
    // 旧来の「広告はありません」の断定を残さない。
    expect(infoSource).not.toContain('ログイン、端末間の同期、広告はありません');
    expect(infoSource).toContain('本サービス自体は広告を表示しません');
  });

  it('YouTube利用規約・Googleプライバシーへのリンクと帰属', () => {
    expect(infoSource).toContain("youtubeTerms: 'https://www.youtube.com/t/terms'");
    expect(infoSource).toContain("googlePrivacy: 'https://policies.google.com/privacy'");
    expect(infoSource).toContain("'data-fid': 'youtube-attribution'");
    expect(infoSource).toContain("'data-fid': 'terms-youtube'");
    expect(infoSource.match(/youtubeLinks\(\)/g)!.length).toBeGreaterThanOrEqual(3);
  });

  it('READMEに自動再生の仕様とCronの合算照会', () => {
    for (const w of ['YouTube予告編の自動再生', '`always`', '`wifi`', '`off`', "connection.type === 'wifi'", '`saveData`', 'atomiru-trailer-mode', 'watch/providers,videos', '予告編のために回数は増えず']) {
      expect(readme).toContain(w);
    }
  });
});
