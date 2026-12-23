import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import * as timeline from '../src/ui/timeline';
import {
  TIMELINE_API,
  TIMELINE_NOTE,
  TIMELINE_NOTICE,
  postTimelineEvent,
  shouldPostTimeline,
  timelineLink,
} from '../src/ui/timeline';

const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

describe('参加設定はない（全員自動・匿名）', () => {
  it('参加設定の読み書き・保存キーを持たない', () => {
    const names = Object.keys(timeline);
    for (const gone of ['TIMELINE_PREF_KEY', 'readTimelinePref', 'writeTimelinePref', 'TIMELINE_PREF_NOTE']) {
      expect(names).not.toContain(gone);
    }
    for (const p of ['src/ui/timeline.ts', 'src/ui/app.ts', 'src/ui/settings.ts']) {
      const src = read(p);
      expect(src).not.toContain('atomiru-timeline-v1');
      expect(src).not.toMatch(/TimelinePref|timelineOn|timeline-optin|参加する'/);
    }
  });

  it('設定画面は切替ではなく説明だけ（チェックボックスなし）', () => {
    const src = read('src/ui/settings.ts');
    expect(src).toContain('readonly timeline?: boolean;');
    const fn = src.slice(src.indexOf('function timelineInfo('), src.indexOf('\n}\n', src.indexOf('function timelineInfo(')));
    expect(fn).toContain('TIMELINE_NOTE');
    expect(fn).not.toMatch(/input|checkbox|addEventListener/);
    expect(read('src/ui/app.ts')).toContain("timeline: this.mode === 'shared',");
  });

  it('説明文は自動・匿名・公開・リスト削除で消えない・送らない物を明記する（7日の期限は書かない）', () => {
    expect(TIMELINE_NOTE).not.toMatch(/7日/);
    for (const w of ['自動', '匿名', '作品ID', '受信時刻', '公開', '設定はありません', 'スキップ', '履歴', '取り込み', '同期', 'リストから外し', '消えません']) {
      expect(TIMELINE_NOTE).toContain(w);
    }
  });
});

describe('探す画面の告知', () => {
  it('短い1行で匿名の公開を伝える（期限は書かない）', () => {
    for (const w of ['保存した作品', '匿名', 'タイムライン', '公開']) expect(TIMELINE_NOTICE).toContain(w);
    expect(TIMELINE_NOTICE).not.toMatch(/7日/);
    // 幅320pxの画面でも「詳しく」と並んで1行に収まる長さ。
    expect([...TIMELINE_NOTICE].length).toBeLessThanOrEqual(25);
  });

  it('sharedだけ、フィルターの直後・カードより前に毎回描く（初回だけ・閉じるボタンなし）', () => {
    const src = read('src/ui/app.ts');
    const start = src.indexOf('private renderDiscover(');
    const end = src.indexOf('\n  }\n', start);
    const fn = src.slice(start, end);
    const filter = fn.indexOf("sec.append(this.filterGroup('discover-filter'));");
    const notice = fn.indexOf("if (this.mode === 'shared') sec.append(timelineNotice(");
    const card = fn.indexOf('sec.append(this.renderCard(work));');
    const actions = fn.indexOf('sec.append(this.actions);');
    expect(filter).toBeGreaterThan(-1);
    expect(notice).toBeGreaterThan(filter);
    expect(card).toBeGreaterThan(notice);
    // 操作ボタン（スマホで隠れることがある）の中には置かない。
    expect(actions).toBeGreaterThan(card);
    const tl = read('src/ui/timeline.ts');
    expect(tl).not.toMatch(/dismiss|閉じる|localStorage/);
  });

  it('CSSは小さな1行で、操作を遮らずカード高さの計算に含める', () => {
    const css = read('src/styles.css');
    expect(css).toMatch(/\.timeline-notice \{[^}]*font-size: 0\.6875rem;/s);
    // 省略（…）で肝心の「公開」が隠れないようにする（極端に狭い時は折り返す）。
    expect(css).not.toMatch(/\.timeline-notice[^{]*\{[^}]*text-overflow/);
    expect(css).toMatch(/\.discover:has\(\.timeline-notice\) \{\s*--chrome-extra: 1rem;/);
    expect(css).toMatch(/\.discover:has\(\.timeline-notice\):has\(\.refill-status:not\(:empty\)\) \{\s*--chrome-extra: 2\.25rem;/);
    // 告知の行そのものは通常フロー（カードに重ねない）。
    expect(css).not.toMatch(/\.timeline-notice \{[^}]*position:/);
  });
});

describe('送信の条件', () => {
  it('sharedの新しい「あとで観る」だけ（スキップ・デモは送らない。設定に依存しない）', () => {
    expect(shouldPostTimeline({ mode: 'shared', status: 'saved' })).toBe(true);
    expect(shouldPostTimeline({ mode: 'shared', status: 'skipped' })).toBe(false);
    expect(shouldPostTimeline({ mode: 'demo', status: 'saved' })).toBe(false);
  });

  it('appは探すの保存成功後にだけ送る（取り込み・削除・取消・設定からは送らない）', () => {
    const src = read('src/ui/app.ts');
    const calls = [...src.matchAll(/postTimelineEvent\(/g)];
    expect(calls).toHaveLength(1);
    const at = calls[0]!.index!;
    const decideStart = src.indexOf('private async decide(');
    const okBranch = src.indexOf('if (result.ok) {', decideStart);
    const failBranch = src.indexOf('} else {', okBranch);
    expect(at).toBeGreaterThan(okBranch);
    expect(at).toBeLessThan(failBranch);
    expect(src.slice(okBranch, at)).toContain('shouldPostTimeline({ mode: this.mode, status })');
    // 復元・取り込みの処理は送信関数を参照しない。
    expect(read('src/backup/restore.ts')).not.toContain('timeline');
  });
});

describe('postTimelineEvent', () => {
  it('同一オリジンへ作品IDだけを、Cookie・参照元なしのkeepaliveで1回送る', () => {
    const fetchPort = vi.fn(() => Promise.resolve({ ok: true, status: 204 } as Response));
    postTimelineEvent(fetchPort, 'movie:603');
    expect(fetchPort).toHaveBeenCalledTimes(1);
    const [url, init] = fetchPort.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(TIMELINE_API);
    expect(url.startsWith('/')).toBe(true);
    expect(init).toMatchObject({ method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer', keepalive: true });
    expect(JSON.parse(init.body as string)).toEqual({ key: 'movie:603' });
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
  });

  it('失敗しても例外を出さず再送しない', async () => {
    const rejecting = vi.fn(() => Promise.reject(new TypeError('offline')));
    expect(() => postTimelineEvent(rejecting, 'tv:1')).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    expect(rejecting).toHaveBeenCalledTimes(1);
    const throwing = vi.fn(() => { throw new Error('no fetch'); });
    expect(() => postTimelineEvent(throwing, 'tv:1')).not.toThrow();
    expect(throwing).toHaveBeenCalledTimes(1);
  });
});

describe('案内・規約・ポリシー・メタ情報の文言', () => {
  it('任意参加・初期設定オフの記述が残っていない', () => {
    for (const p of ['src/ui/info.ts', 'src/ui/settings.ts', 'src/ui/share.ts', 'index.html', 'pages/lib/timeline.js']) {
      const src = read(p);
      expect(src, p).not.toMatch(/タイムラインに参加した場合|タイムライン（任意）|初期設定はオフ|参加はトップのメニュー|初期設定では端末内/);
    }
  });

  it('ポリシー3-4・規約は自動・匿名・決まった期限なし・リストから外しても消えないことを明記する', () => {
    const info = read('src/ui/info.ts');
    const privacy = info.slice(info.indexOf("'data-fid': 'privacy-timeline'"), info.indexOf("'4. 本ポリシーの変更'"));
    expect(privacy).not.toMatch(/7日/);
    for (const w of ['自動', '匿名', '公開期間に決まった期限はありません', '設定や同意の手続きはありません', '「あとで観る」から外し', '削除されません', 'タイムラインには送りません', '架空デモ', 'バックアップの復元']) {
      expect(privacy).toContain(w);
    }
    const terms = info.slice(info.indexOf("'data-fid': 'terms-timeline'"));
    expect(terms.slice(0, 300)).toMatch(/自動で名前を付けずに「みんなのタイムライン」に公開されます。公開期間に決まった期限はありません。参加・不参加を選ぶ設定はありません。リストから外し/);
  });

  it('7日間の公開期限をどこにも書かない', () => {
    for (const p of ['src/ui/info.ts', 'src/ui/settings.ts', 'src/ui/share.ts', 'src/ui/timeline.ts', 'index.html', 'pages/lib/timeline.js', 'public/timeline.js']) {
      expect(read(p), p).not.toMatch(/7日/);
    }
  });

  it('共有用の説明文も自動の匿名公開を伝える', () => {
    const share = read('src/ui/share.ts');
    expect(share).toMatch(/SITE_DESCRIPTION =\s*'[^']*匿名[^']*公開/);
  });
});

describe('ヘッダーのリンク', () => {
  it('/timelineへの名前付き44pxアイコンリンク', () => {
    expect(typeof timelineLink).toBe('function');
    const src = read('src/ui/timeline.ts');
    expect(src).toMatch(/h\(\s*'a',\s*\{ href: TIMELINE_PATH, class: 'header-button'.*'aria-label': 'みんなのタイムライン'/s);
    expect(src).toContain("icon('timeline')");
    expect(src).toContain("TIMELINE_PATH = '/timeline'");
  });

  it('sharedだけ、ベルの左に置く', () => {
    const src = read('src/ui/app.ts');
    expect(src).toContain("this.mode === 'shared' ? timelineLink() : null, this.noticesButton, this.settingsButton");
  });
});
