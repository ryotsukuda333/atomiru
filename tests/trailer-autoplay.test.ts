// T90 「探す」現在カードの予告編自動再生：条件・配置・3秒待機・破棄・通信ゼロの回帰テスト（実通信なし・模擬）。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import appSource from '../src/ui/app.ts?raw';
import trailerSource from '../src/ui/trailer.ts?raw';
import {
  TRAILER_CLOSE_INSET,
  TRAILER_CLOSE_SIZE,
  TRAILER_GAP,
  TRAILER_UPPER_BIAS,
  TRAILER_DELAY_MS,
  TRAILER_LOAD_TIMEOUT_MS,
  TrailerController,
  YT_STATE,
  lockCardHeight,
  unlockCardHeight,
  trailerAllowed,
  trailerEmbedUrl,
  trailerLayout,
  type TrailerConditions,
  type TrailerEnv,
  type TrailerTarget,
  type YTApi,
  type YTPlayerEvents,
} from '../src/ui/trailer';

const stylesCss = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf8');
const ID = 'dQw4w9WgXcQ';

const base: TrailerConditions = {
  mode: 'always',
  connectionAllows: true,
  videoId: ID,
  realWork: true,
  isDemo: false,
  expired: false,
  firstHintActive: false,
  expanded: false,
  dialogOpen: false,
  hidden: false,
  busy: false,
};

describe('trailerEmbedUrl', () => {
  it('nocookieホスト・必要パラメータ・IDとoriginの厳密検証', () => {
    const u = new URL(trailerEmbedUrl(ID, 'https://atomiru.example')!);
    expect(u.origin).toBe('https://www.youtube-nocookie.com');
    expect(u.pathname).toBe(`/embed/${ID}`);
    for (const [k, v] of <[string, string][]>[['enablejsapi', '1'], ['origin', 'https://atomiru.example'], ['playsinline', '1'], ['controls', '0'], ['mute', '1']]) {
      expect(u.searchParams.get(k)).toBe(v);
    }
    expect(u.searchParams.get('autoplay')).not.toBe('1');
    for (const bad of ['dQw4w9WgXc', 'dQw4w9WgXcQQ', ' dQw4w9WgXcQ', 'dQw4w9WgXc/', '../../evil', 'https://youtu.be/dQw4w9WgXcQ', 'dQw4w9WgXc?', null, 1]) {
      expect(trailerEmbedUrl(bad, 'https://atomiru.example')).toBeNull();
    }
    for (const o of ['null', 'javascript:alert(1)', 'https://a.example/path', 'file:///x', '']) {
      expect(trailerEmbedUrl(ID, o)).toBeNull();
    }
  });
});

describe('trailerAllowed', () => {
  it('全条件を満たす時だけ可', () => {
    expect(trailerAllowed(base)).toBe(true);
    const off: Partial<TrailerConditions>[] = [
      { mode: 'off' },
      { connectionAllows: false },
      { videoId: undefined },
      { videoId: 'bad' },
      { realWork: false },
      { isDemo: true },
      { expired: true },
      { firstHintActive: true },
      { expanded: true },
      { dialogOpen: true },
      { hidden: true },
      { busy: true },
    ];
    for (const o of off) expect(trailerAllowed({ ...base, ...o }), JSON.stringify(o)).toBe(false);
  });
});

describe('trailerLayout', () => {
  const vp = { width: 400, height: 800 };
  const card = { left: 10, top: 60, width: 380, height: 720 };
  const poster = { left: 10, top: 60, width: 380, height: 570 };

  const closeBottom = TRAILER_CLOSE_INSET + TRAILER_CLOSE_SIZE;

  it('T94: 幅いっぱい（左右余白なし）・16:9・右上の×より下で少し上寄せ', () => {
    const l = trailerLayout({ poster, card, radius: 16, viewport: vp })!;
    expect(l).not.toBeNull();
    expect(l.left).toBe(0);
    expect(l.width).toBe(380);
    expect(l.height).toBe(Math.round((380 * 9) / 16));
    // ×のタップ域（4〜48px）と1pxも重ならない。
    expect(l.top).toBeGreaterThanOrEqual(closeBottom + TRAILER_GAP);
    const regionTop = closeBottom + TRAILER_GAP;
    const free = 570 - 16 - regionTop - l.height;
    expect(Math.abs(l.top - (regionTop + free * TRAILER_UPPER_BIAS))).toBeLessThanOrEqual(1);
    // 上の余白 < 下の余白（上寄り）。下には元のポスターが残る。
    expect(l.top - regionTop).toBeLessThan(570 - 16 - (l.top + l.height));
  });

  it('下側に作品名・タグ（bottomReserve）の位置を確保し、動画と重ねない', () => {
    for (const reserve of [70, 110, 160]) {
      const l = trailerLayout({ poster, card, radius: 16, viewport: vp, bottomReserve: reserve })!;
      expect(l, String(reserve)).not.toBeNull();
      expect(l.top + l.height + TRAILER_GAP).toBeLessThanOrEqual(570 - reserve);
      expect(l.top).toBeGreaterThanOrEqual(closeBottom + TRAILER_GAP);
    }
    // 作品名が高すぎて200px確保できなければ再生しない。
    expect(trailerLayout({ poster, card, radius: 16, viewport: vp, bottomReserve: 320 })).toBeNull();
  });

  it('360×640（カード278px幅・2:3）でも200px以上で再生でき、作品名2行＋タグを残せる', () => {
    const p = { left: 41, top: 150, width: 278, height: 417 };
    const l = trailerLayout({ poster: p, card: p, radius: 16, viewport: { width: 360, height: 640 }, bottomReserve: 110 })!;
    expect(l).not.toBeNull();
    expect(l.width).toBe(278);
    expect(l.height).toBeGreaterThanOrEqual(200);
    expect(l.top).toBeGreaterThanOrEqual(closeBottom + TRAILER_GAP);
    expect(l.top + l.height + TRAILER_GAP).toBeLessThanOrEqual(417 - 110);
  });

  it('T94: 412×782・PCでも幅いっぱい、16:9優先で最小200×200', () => {
    const m = { left: 24, top: 120, width: 364, height: 546 };
    const lm = trailerLayout({ poster: m, card: { ...m, height: 680 }, radius: 16, viewport: { width: 412, height: 782 }, bottomReserve: 110 })!;
    expect(lm).toMatchObject({ left: 0, width: 364, height: 205 });
    const pc = { left: 500, top: 120, width: 420, height: 630 };
    const lp = trailerLayout({ poster: pc, card: { ...pc, height: 780 }, radius: 16, viewport: { width: 1440, height: 900 }, bottomReserve: 110 })!;
    expect(lp).toMatchObject({ left: 0, width: 420, height: Math.round((420 * 9) / 16) });
  });

  it('追従ヘッダー・下部帯と1pxでも重なれば再生しない（重ならなければ可）', () => {
    const l = trailerLayout({ poster, card, radius: 16, viewport: vp })!;
    const videoTop = 60 + l.top;
    const videoBottom = videoTop + l.height;
    const dockAt = (top: number) => ({ left: 0, top, width: 400, height: 70 });
    expect(trailerLayout({ poster, card, radius: 16, viewport: vp, obstacles: [dockAt(videoBottom - 1)] })).toBeNull();
    expect(trailerLayout({ poster, card, radius: 16, viewport: vp, obstacles: [{ left: 0, top: videoTop - 56 + 1, width: 400, height: 56 }] })).toBeNull();
    expect(trailerLayout({ poster, card, radius: 16, viewport: vp, obstacles: [dockAt(videoBottom), { left: 0, top: 0, width: 400, height: 0 }] })).not.toBeNull();
  });

  it('空間不足は再生しない', () => {
    expect(trailerLayout({ poster: { ...poster, width: 199 }, card, radius: 16, viewport: vp })).toBeNull();
    expect(trailerLayout({ poster: { ...poster, height: 260 }, card, radius: 16, viewport: vp })).toBeNull();
  });

  it('画面に半分超見えない・カード外にはみ出す時は再生しない', () => {
    expect(trailerLayout({ poster: { ...poster, top: 600 }, card: { ...card, top: 600 }, radius: 16, viewport: vp })).toBeNull();
    expect(trailerLayout({ poster: { ...poster, top: -400 }, card: { ...card, top: -400 }, radius: 16, viewport: vp })).toBeNull();
    expect(trailerLayout({ poster, card: { ...card, width: 300 }, radius: 16, viewport: vp })).toBeNull();
  });
});

// ---------- 模擬環境 ----------

function fakeEnv() {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const log: string[] = [];
  const state = { allowed: true, layout: true, apiFails: false };
  let resolveApi: ((api: YTApi) => void) | null = null;
  let rejectApi: ((e: unknown) => void) | null = null;
  const players: { events: YTPlayerEvents; muted: boolean; destroyed: boolean; calls: string[] }[] = [];
  const mounts: { removed: boolean; onBack: () => void; relayouts: number }[] = [];
  let card: { down: () => void; up: () => void; swipe: () => void } | null = null;
  let global: { recheck: () => void; connection: () => void; hide: () => void } | null = null;
  const api: YTApi = {
    Player: class {
      private readonly p: (typeof players)[number];
      constructor(_el: HTMLIFrameElement, opts: { events: YTPlayerEvents }) {
        this.p = { events: opts.events, muted: false, destroyed: false, calls: [] };
        players.push(this.p);
      }
      mute(): void {
        this.p.calls.push('mute');
        this.p.muted = true;
      }
      playVideo(): void {
        this.p.calls.push('play');
      }
      isMuted(): boolean {
        return this.p.muted;
      }
      destroy(): void {
        this.p.destroyed = true;
      }
    } as unknown as YTApi['Player'],
  };
  const env: TrailerEnv = {
    allowed: () => state.allowed,
    layout: () => (state.layout ? { left: 16, top: 100, width: 348, height: 200 } : null),
    loadApi: () => {
      log.push('loadApi');
      return new Promise<YTApi>((res, rej) => {
        resolveApi = res;
        rejectApi = rej;
      });
    },
    mount: (_t, _l, onBack) => {
      log.push('mount');
      const m = { removed: false, onBack, relayouts: 0 };
      mounts.push(m);
      return { iframe: {} as HTMLIFrameElement, relayout: () => void m.relayouts++, remove: () => void (m.removed = true) };
    },
    watchCard: (_t, h) => {
      card = h;
      return () => {
        if (card === h) card = null;
      };
    },
    watchGlobal: (h) => {
      global = h;
      return () => void (global = null);
    },
    setTimer: (fn, ms) => {
      const id = ++seq;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimer: (id) => void timers.delete(id as number),
  };
  const advance = (ms: number): void => {
    const end = now + ms;
    for (;;) {
      const next = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]);
      now = next[1].at;
      next[1].fn();
    }
    now = end;
  };
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
  return {
    env,
    state,
    log,
    players,
    mounts,
    advance,
    flush,
    timers,
    card: () => card!,
    global: () => global!,
    resolve: () => resolveApi!(api),
    reject: () => rejectApi!(new Error('x')),
  };
}

const target = (key = 'movie:1'): TrailerTarget => ({ key, videoId: ID, card: {} as HTMLElement, poster: {} as HTMLElement });

async function startPlaying(f: ReturnType<typeof fakeEnv>, c: TrailerController, key = 'movie:1') {
  c.attach(target(key));
  f.advance(TRAILER_DELAY_MS);
  f.resolve();
  await f.flush();
  const p = f.players.at(-1)!;
  p.events.onReady!();
  p.events.onStateChange!({ data: YT_STATE.PLAYING });
  return p;
}

describe('TrailerController', () => {
  it('3秒未満は一切読み込まない（通信ゼロ）。3秒後にAPIを遅延ロード', () => {
    const f = fakeEnv();
    const c = new TrailerController(f.env);
    c.attach(target());
    f.advance(TRAILER_DELAY_MS - 1);
    expect(f.log).toEqual([]);
    f.advance(1);
    expect(f.log).toEqual(['loadApi']);
  });

  it('対象外・空間不足では3秒経っても読み込まない', () => {
    for (const k of ['allowed', 'layout'] as const) {
      const f = fakeEnv();
      f.state[k] = false;
      const c = new TrailerController(f.env);
      c.attach(target());
      f.advance(60_000);
      expect(f.log, k).toEqual([]);
    }
  });

  it('不正な動画IDは登録しない', () => {
    const f = fakeEnv();
    const c = new TrailerController(f.env);
    c.attach({ ...target(), videoId: 'https://youtu.be/x' });
    f.advance(60_000);
    expect(f.log).toEqual([]);
  });

  it('onReadyでmute()してからplayVideo()。音声つきPLAYINGは破棄', async () => {
    const f = fakeEnv();
    const c = new TrailerController(f.env);
    const p = await startPlaying(f, c);
    expect(p.calls).toEqual(['mute', 'play']);
    expect(c.playing).toBe(true);

    const f2 = fakeEnv();
    const c2 = new TrailerController(f2.env);
    c2.attach(target());
    f2.advance(TRAILER_DELAY_MS);
    f2.resolve();
    await f2.flush();
    f2.players[0]!.events.onStateChange!({ data: YT_STATE.PLAYING }); // mute前に再生された
    expect(f2.players[0]!.destroyed).toBe(true);
    expect(f2.mounts[0]!.removed).toBe(true);
  });

  it('3秒未満の切替・操作中は開始しない', () => {
    const f = fakeEnv();
    const c = new TrailerController(f.env);
    c.attach(target('movie:1'));
    f.advance(2000);
    c.attach(target('movie:2'));
    f.advance(2000);
    expect(f.log).toEqual([]);
    f.card().down();
    f.advance(10_000);
    expect(f.log).toEqual([]);
    f.card().up();
    f.advance(TRAILER_DELAY_MS);
    expect(f.log).toEqual(['loadApi']);
  });

  it('切替・ポスターに戻す・スワイプ開始・終了・エラー・非表示・接続変化・設定オフで破棄して戻す', async () => {
    const cases: [string, (f: ReturnType<typeof fakeEnv>, c: TrailerController, p: ReturnType<typeof fakeEnv>['players'][number]) => void][] = [
      ['detach', (_f, c) => c.detach()],
      ['back', (f) => f.mounts[0]!.onBack()],
      ['swipe', (f) => f.card().swipe()],
      ['ended', (_f, _c, p) => p.events.onStateChange!({ data: YT_STATE.ENDED })],
      ['error', (_f, _c, p) => p.events.onError!()],
      ['hide', (f) => f.global().hide()],
      ['connection-disallowed', (f) => {
        f.state.allowed = false; // Wi-Fi限定で圏外・不明、saveData=true 等
        f.global().connection();
      }],
      ['mode-off', (f) => {
        f.state.allowed = false;
        f.global().recheck();
      }],
      ['no-space', (f) => {
        f.state.layout = false;
        f.global().recheck();
      }],
    ];
    for (const [name, act] of cases) {
      const f = fakeEnv();
      const c = new TrailerController(f.env);
      const p = await startPlaying(f, c);
      act(f, c, p);
      expect(p.destroyed, name).toBe(true);
      expect(f.mounts[0]!.removed, name).toBe(true);
      expect(c.playing, name).toBe(false);
    }
  });

  it('T96回帰: 許可が続く接続変化（速度/rtt変動）では待機・ロード中・再生中を維持', async () => {
    // 待機タイマー中
    const f = fakeEnv();
    const c = new TrailerController(f.env);
    c.attach(target());
    f.advance(2000);
    f.global().connection();
    f.advance(TRAILER_DELAY_MS - 2000);
    expect(f.log).toEqual(['loadApi']);
    // ロード中（API応答前）
    f.global().connection();
    expect(c.playing).toBe(true);
    f.resolve();
    await f.flush();
    expect(f.log).toEqual(['loadApi', 'mount']);
    const p = f.players[0]!;
    p.events.onReady!();
    p.events.onStateChange!({ data: YT_STATE.PLAYING });
    // 再生中
    f.global().connection();
    f.global().connection();
    expect(p.destroyed).toBe(false);
    expect(f.mounts[0]!.removed).toBe(false);
    expect(c.playing).toBe(true);
    expect(f.log.filter((x) => x === 'loadApi')).toHaveLength(1);
  });

  it('T96回帰: 接続変化で不許可になればロード中も即停止、再生前は通信ゼロのまま', async () => {
    // 再生前（待機中）に不許可 → 読み込まない
    const f = fakeEnv();
    const c = new TrailerController(f.env);
    c.attach(target());
    f.advance(1000);
    f.state.allowed = false;
    f.global().connection();
    f.advance(60_000);
    expect(f.log).toEqual([]);
    expect(f.timers.size).toBe(0);

    // ロード中に不許可 → 即停止し、遅れたAPI応答でもマウントしない
    const g = fakeEnv();
    const c2 = new TrailerController(g.env);
    c2.attach(target());
    g.advance(TRAILER_DELAY_MS);
    g.state.allowed = false;
    g.global().connection();
    expect(c2.playing).toBe(false);
    g.resolve();
    await g.flush();
    expect(g.log).toEqual(['loadApi']);
    expect(g.players).toEqual([]);
  });

  it('読込タイムアウト（自動再生ブロック等）で破棄', async () => {
    const f = fakeEnv();
    const c = new TrailerController(f.env);
    c.attach(target());
    f.advance(TRAILER_DELAY_MS);
    f.resolve();
    await f.flush();
    f.players[0]!.events.onReady!();
    f.advance(TRAILER_LOAD_TIMEOUT_MS);
    expect(f.players[0]!.destroyed).toBe(true);
    expect(f.mounts[0]!.removed).toBe(true);
  });

  it('API読込失敗・破棄後の遅れた応答ではマウントしない', async () => {
    const f = fakeEnv();
    const c = new TrailerController(f.env);
    c.attach(target());
    f.advance(TRAILER_DELAY_MS);
    f.reject();
    await f.flush();
    expect(f.log).toEqual(['loadApi']);

    const g = fakeEnv();
    const c2 = new TrailerController(g.env);
    c2.attach(target());
    g.advance(TRAILER_DELAY_MS);
    c2.detach();
    g.resolve();
    await g.flush();
    expect(g.log).toEqual(['loadApi']);
    expect(g.players).toEqual([]);
  });

  it('同じカードで勝手に繰り返さない（再描画・終了後も）。常に1つ', async () => {
    const f = fakeEnv();
    const c = new TrailerController(f.env);
    const p = await startPlaying(f, c, 'movie:1');
    p.events.onStateChange!({ data: YT_STATE.ENDED });
    c.attach(target('movie:1'));
    f.advance(60_000);
    expect(f.log.filter((x) => x === 'loadApi')).toHaveLength(1);
    // 別カードは再生可、前のプレイヤーは残らない。
    const p2 = await startPlaying(f, c, 'movie:2');
    c.attach(target('movie:3'));
    expect(p2.destroyed).toBe(true);
    expect(f.mounts.filter((m) => !m.removed)).toHaveLength(0);
  });

  it('T94回帰: ×で閉じた後は同じカードで再生し直さない（再評価・再登録・スクロールでも）', async () => {
    const f = fakeEnv();
    const c = new TrailerController(f.env);
    const p = await startPlaying(f, c, 'movie:1');
    f.mounts[0]!.onBack();
    expect(p.destroyed).toBe(true);
    expect(f.mounts[0]!.removed).toBe(true);
    expect(c.playing).toBe(false);
    f.global().recheck();
    c.evaluate();
    c.attach(target('movie:1'));
    f.advance(60_000);
    expect(f.log.filter((x) => x === 'loadApi')).toHaveLength(1);
    expect(f.mounts).toHaveLength(1);
  });

  it('T92回帰: busy中にattachした次カードも、解除後の再評価から3秒で再生を始める（古い待機は残さない）', () => {
    const f = fakeEnv();
    const c = new TrailerController(f.env);
    // 判断中（busy）に次カードを描画・登録 → 条件不成立で待機しない。
    f.state.allowed = false;
    c.attach(target('movie:2'));
    f.advance(4300);
    expect(f.log).toEqual([]);
    // setBusy(false) 直後の再評価で待機開始。
    f.state.allowed = true;
    c.evaluate();
    c.evaluate(); // 重複呼び出しでもタイマーは1つ
    expect(f.timers.size).toBe(1);
    f.advance(TRAILER_DELAY_MS - 1);
    expect(f.log).toEqual([]);
    f.advance(1);
    expect(f.log).toEqual(['loadApi']);
  });

  it('T92回帰: 初回案内中は待たず、案内終了の再評価で自動的に待機を始める', () => {
    const f = fakeEnv();
    const c = new TrailerController(f.env);
    f.state.allowed = false; // firstHintActive
    c.attach(target());
    f.advance(4200);
    f.state.allowed = true;
    c.evaluate(); // onDone
    f.advance(TRAILER_DELAY_MS);
    expect(f.log).toEqual(['loadApi']);
  });

  it('onAutoplayBlockedはタイムアウトを待たずすぐポスターへ戻す', async () => {
    const f = fakeEnv();
    const c = new TrailerController(f.env);
    c.attach(target());
    f.advance(TRAILER_DELAY_MS);
    f.resolve();
    await f.flush();
    f.players[0]!.events.onAutoplayBlocked!();
    expect(f.players[0]!.destroyed).toBe(true);
    expect(f.mounts[0]!.removed).toBe(true);
    expect(c.playing).toBe(false);
    expect(f.timers.size).toBe(0);
  });

  it('再生中のリサイズ等は配置を見直し、配置不可なら破棄', async () => {
    const f = fakeEnv();
    const c = new TrailerController(f.env);
    const p = await startPlaying(f, c);
    f.global().recheck();
    expect(f.mounts[0]!.relayouts).toBe(1);
    expect(p.destroyed).toBe(false);
    f.state.layout = false;
    f.global().recheck();
    expect(p.destroyed).toBe(true);
    expect(f.mounts[0]!.removed).toBe(true);
  });

  it('古いカードの監視イベントは無効', () => {
    const f = fakeEnv();
    const c = new TrailerController(f.env);
    c.attach(target('movie:1'));
    const old = f.card();
    c.attach(target('movie:2'));
    old.down();
    f.advance(TRAILER_DELAY_MS);
    expect(f.log).toEqual(['loadApi']);
  });
});

describe('DOM実装・app・CSS（ソース検証）', () => {
  it('iframe属性・公式API・依存なし', () => {
    expect(trailerSource).toContain("YT_API_SRC = 'https://www.youtube.com/iframe_api'");
    expect(trailerSource).toContain("YT_EMBED_HOST = 'https://www.youtube-nocookie.com'");
    expect(trailerSource).toContain("TRAILER_ALLOW = 'autoplay; fullscreen'");
    expect(trailerSource).toContain("TRAILER_REFERRER_POLICY = 'strict-origin-when-cross-origin'");
    expect(trailerSource).toContain('iframe.referrerPolicy = TRAILER_REFERRER_POLICY');
    expect(trailerSource).toContain('iframe.allow = TRAILER_ALLOW');
    expect(trailerSource).not.toMatch(/['"`]ポスターに戻す['"`]/);
    expect(trailerSource).not.toContain('textContent =');
    expect(trailerSource).toContain("close.setAttribute('aria-label', '予告編を閉じる')");
    expect(trailerSource).toMatch(/close\.innerHTML =\s*'<svg /);
    expect(trailerSource).not.toMatch(/key=|apiKey|api_key/i);
    expect(trailerSource.match(/^import .*$/gm)!.every((l) => /from '\.\.?\//.test(l))).toBe(true);
  });

  it('appは再描画・判断で破棄し、ダイアログ前に停止、wifi/saveData判定を使う', () => {
    expect(appSource).toMatch(/private render\(\): void \{[\s\S]{0,300}this\.trailer\.detach\(\);/);
    expect(appSource).toMatch(/private async decide[\s\S]{0,800}this\.trailer\.detach\(\);/);
    expect(appSource).toMatch(/private openSettings[\s\S]{0,400}this\.trailer\.stop\(\);/);
    expect(appSource).toMatch(/private openInfo[\s\S]{0,120}this\.trailer\.stop\(\);/);
    expect(appSource).toContain('canAutoplayTrailer(this.trailerMode, navigatorConnection())');
    expect(appSource).toContain("expired: this.snap?.freshness?.status === 'expired'");
    expect(appSource).toContain('this.trailer.attach({ key: work.key, videoId: work.youtubeTrailerId, card, poster })');
  });

  it('動画の上に何も重ねない（リボン・ジャンル・バッジ・あらすじ・TMDBを隠し、作品名・タグは残す）', () => {
    const hide = stylesCss.match(/\.ticket\.trailer-on \.card-poster \.poster-genres,[^{]*\{\s*display: none;\s*\}/)?.[0] ?? '';
    for (const sel of ['> .rating-ribbon', '> .swipe-badge', '.ticket-body .card-tmdb-row', '.ticket-body .overview', '.ticket-body .expand-toggle']) {
      expect(hide, sel).toContain(`.ticket.trailer-on ${sel}`);
    }
    expect(stylesCss).not.toMatch(/\.ticket\.trailer-on[^{,]*\.(card-title|tags)[^{,]*[,{][^}]*display: none/);
    expect(stylesCss).not.toContain('trailer-back');
    const close = stylesCss.match(/\.card-poster \.trailer-close \{[^}]*\}/)?.[0] ?? '';
    expect(close).toContain('top: 4px');
    expect(close).toContain('right: 4px');
    expect(close).toContain('width: 44px');
    expect(close).toContain('height: 44px');
    expect(close).toContain('pointer-events: auto');
  });

  it('T94回帰: 公式プレイヤーを透明化・切り抜き・覆わない。ポスターはゆっくり暗くし、reduced motionでは即時', () => {
    const frame = stylesCss.match(/\.card-poster \.trailer-frame \{[^}]*\}/)?.[0] ?? '';
    expect(frame).not.toMatch(/opacity|clip|overflow|visibility|transform|filter/);
    expect(stylesCss).not.toMatch(/\.trailer-(layer|frame)[^{]*::(before|after)/);
    expect(stylesCss).toMatch(/\.ticket \.card-poster img \{\s*transition: filter 0\.7s ease;\s*\}/);
    expect(stylesCss).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.ticket \.card-poster img \{\s*transition: none;\s*\}\s*\}/);
    // 再生中は星（右上の評価）を隠し、×と重ねない。
    expect(stylesCss).toMatch(/\.ticket\.trailer-on > \.rating-ribbon,/);
  });

  it('T98回帰: 縦flexのカード画面では直下の自動追加状態が余白を食わず、カード上端が予告前後で跳ねない', () => {
    const fit = stylesCss.match(/#app\.discover-fit \.discover > \.refill-status \{[^}]*\}/)?.[0] ?? '';
    expect(fit).toContain('flex: 0 0 auto');
    expect(fit).not.toMatch(/flex-grow|min-height|margin/);
    // 縦flexの.discoverより後に置き、伸長を確実に打ち消す。
    expect(stylesCss.indexOf(fit)).toBeGreaterThan(stylesCss.search(/#app\.discover-fit \.discover \{/));
    // 空のときは場所を取らない／横並び用の既定は変えない。
    expect(stylesCss).toMatch(/\.refill-status:empty \{\s*display: none;\s*\}/);
    expect(stylesCss).toMatch(/\.refill-status \{[^}]*flex: 1 0 100%;/);
  });

  it('T92回帰: 層はポスター全面を黒で覆わず（透明・pointer-eventsなし）、動画の隅を角丸で切らない', () => {
    const layer = stylesCss.match(/\.card-poster \.trailer-layer \{[^}]*\}/)?.[0] ?? '';
    expect(layer).toContain('background: transparent');
    expect(layer).toContain('pointer-events: none');
    const frameRule = stylesCss.match(/\.card-poster \.trailer-frame \{[^}]*\}/)?.[0] ?? '';
    expect(frameRule).toContain('left: var(--trailer-left, 0px)');
    expect(frameRule).toContain('top: var(--trailer-top, 0px)');
    expect(layer).not.toContain('#14110e');
    const frame = stylesCss.match(/\.card-poster \.trailer-frame \{[^}]*\}/)?.[0] ?? '';
    expect(frame).toContain('border-radius: 0');
    expect(frame).toContain('pointer-events: auto');
    // ポスターは消さず暗く沈める（黒一色の広い余白を作らない）。
    expect(stylesCss).toMatch(/\.ticket\.trailer-on \.card-poster img \{\s*filter: brightness/);
    expect(stylesCss).not.toMatch(/\.ticket\.trailer-on \.card-poster img,/);
  });

  it('T92回帰: 配置は作品名・タグの高さと追従ヘッダー/下部帯を考慮し、再生中はカード高を維持・幅変化で破棄', () => {
    expect(trailerSource).toContain('bottomReserve: trailerBottomReserve(t.card)');
    expect(trailerSource).toMatch(/querySelectorAll<HTMLElement>\('\.top, \.dock, \.shelf-sticky'\)/);
    expect(trailerSource).toContain('lockCardHeight(t.card, t.card.offsetHeight || cb.height)');
    expect(trailerSource).toMatch(/unlockCardHeight\(t\.card\);/);
    expect(trailerSource).not.toMatch(/t\.card\.style\.minHeight = /);
    expect(trailerSource).toMatch(/Math\.abs\(mountedW - card\.width\) > 1\) return null/);
    expect(trailerSource).toContain('relayout: place');
  });

  it('T97回帰: 再生中はカード高を実寸で厳密に固定（flex伸長しない）し、解除で全て戻す', () => {
    const props = new Map<string, { v: string; p: string }>();
    const classes = new Set<string>();
    const card = {
      style: {
        setProperty: (k: string, v: string, p = '') => props.set(k, { v, p }),
        removeProperty: (k: string) => props.delete(k),
      },
      classList: { add: (c: string) => classes.add(c), remove: (c: string) => classes.delete(c) },
    } as unknown as HTMLElement;
    lockCardHeight(card, 410);
    for (const k of ['height', 'min-height', 'max-height']) expect(props.get(k)).toEqual({ v: '410px', p: 'important' });
    expect(props.get('flex')).toEqual({ v: '0 0 auto', p: 'important' });
    expect(props.get('box-sizing')?.v).toBe('border-box');
    expect(classes.has('trailer-lock')).toBe(true);
    unlockCardHeight(card);
    expect(props.size).toBe(0);
    expect(classes.has('trailer-lock')).toBe(false);
    // 実寸が取れない時は固定しない（0pxで潰さない）。
    lockCardHeight(card, 0);
    expect(props.size).toBe(0);
    // 停止経路（×・失敗・終了・スワイプ・幅変化）は全てmounted.remove()を通り、そこで解除する。
    expect(trailerSource).toMatch(/remove: \(\) => \{[\s\S]*?unlockCardHeight\(t\.card\);[\s\S]*?\}/);
  });

  it('T92回帰: setBusy(false)の直後に予告編を再評価する', () => {
    expect(appSource).toMatch(/private setBusy\([\s\S]*?if \(!busy\) \{[\s\S]*?this\.trailer\.evaluate\(\);\s*\}\s*\}/);
  });
});
