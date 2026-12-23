// メニューdialog（項目一覧）と、その中で切り替える設定画面（作品数・表示設定）とデータ管理画面（書き出し・復元・見直し・消去）。
// 常設タブにはしない。戻る・閉じる・Escape・focus復帰・確認・処理中ロックを持つ。
import { analyticsAvailable, analyticsState, setAnalyticsConsent, watchAnalytics } from '../analytics';
import {
  applyRestore,
  checkBackupFileSize,
  exportBackup,
  previewRestore,
  readBackupFile,
  type BackupErrorCode,
  type RestorePreview,
} from '../backup/index';
import { MAX_DECISIONS, isStorageError, type MiruStorage, type Snapshot } from '../storage/index';
import { isTrailerMode, type TrailerMode } from './action-pref';
import { h } from './dom';
import { INFO_PAGE_TITLES, type InfoPage } from './info';
import { TIMELINE_PREF_NOTE } from './timeline';

export interface SettingsContext {
  readonly opener: HTMLElement;
  readonly storage: MiruStorage;
  readonly isDemo: boolean;
  readonly getSnapshot: () => Snapshot | null;
  readonly isBusy: () => boolean;
  readonly setBusy: (busy: boolean) => void;
  /** 記録が変わった後（Undo解除と再読込）。 */
  readonly onDataChanged: (message: string) => Promise<void>;
  /** 案内ページを設定の上に開く。opener=戻り先、closeSettings=「閉じる」で設定ごと閉じる。 */
  readonly openInfo: (page: InfoPage, opener: HTMLElement, closeSettings: () => void) => void;
  /** 最初に表示する画面（既定はメニューの項目一覧）。 */
  readonly initial?: 'menu' | 'settings' | 'data';
  /** 設定画面の作品数（設定画面を表示するたびに読む）。未指定なら作品数の欄を出さない。 */
  readonly getWorkCounts?: () => WorkCounts;
  /** スマホでも「スキップ」「あとで観る」ボタンを常に表示する設定（未指定なら項目を出さない）。 */
  readonly actionButtons?: { readonly get: () => boolean; readonly set: (on: boolean) => void };
  /** 探すのポスターをゆっくり拡大する（寄る）設定（未指定なら項目を出さない）。 */
  readonly posterZoom?: { readonly get: () => boolean; readonly set: (on: boolean) => void };
  /** YouTube予告編の自動再生モード（未指定なら項目を出さない）。拡大設定とは独立。 */
  readonly trailerMode?: { readonly get: () => TrailerMode; readonly set: (mode: TrailerMode) => void };
  /** みんなのタイムラインへの参加（sharedだけ。既定オフ）。setは端末に保存できたらtrue。 */
  readonly timeline?: { readonly get: () => boolean; readonly set: (on: boolean) => boolean } | undefined;
}

/** 設定画面に出す作品数。探すTOPから移した件数表示の元データ。 */
export type WorkCounts =
  | { readonly state: 'loading' | 'unavailable' }
  | {
      readonly state: 'ready';
      /** 長期DB（全体からランダムに少しずつ読み込む）ならtrue。従来モード（今回の候補一覧だけ）はfalse。 */
      readonly library: boolean;
      /** library: 候補データベース全体の作品数。従来: 今回の候補一覧の作品数（=読み込み済み）。 */
      readonly total: number;
      /** 読み込み済みの有効な候補数（種類を問わず1作品1件）。 */
      readonly loaded: number;
      /** 読み込み済みのうち未判断（全種類・全ジャンル。表示中の1枚を含む）。 */
      readonly remaining: number;
      /** 種類・ジャンルの絞り込み名（例「映画・ホラー」）。絞り込みなしはnull。 */
      readonly scope: string | null;
      /** 読み込み済みのうち選択中の条件で未判断（表示中の1枚を含む）。 */
      readonly remainingInScope: number;
    };

/**
 * 作品数の欄の各行（[項目, 値]）と注記。全体・読み込み済み・未判断の残りを区別し、
 * 絞り込み中だけその条件の残りを別行にする（絞り込みなしの残りと混同させない）。
 */
export function workCountRows(c: WorkCounts): { rows: [string, string][]; note: string } {
  if (c.state !== 'ready') {
    return { rows: [], note: c.state === 'loading' ? '候補を読み込み中です。読み込み後に表示します。' : '今は作品数を表示できません。' };
  }
  const rows: [string, string][] = [];
  if (c.library) {
    rows.push(['全体（候補データベース）', `${n(Math.max(c.total, c.loaded))}作品`]);
    rows.push(['読み込み済み', `${n(c.loaded)}作品`]);
    rows.push(['読み込み済みのうち未判断', `${n(c.remaining)}件`]);
  } else {
    rows.push(['今回の候補一覧（読み込み済み）', `${n(c.loaded)}作品`]);
    rows.push(['うち未判断', `${n(c.remaining)}件`]);
  }
  if (c.scope) rows.push([`うち選択中の条件（${c.scope}）で未判断`, `${n(c.remainingInScope)}件`]);
  const base = c.library
    ? '全体は候補データベースの作品数で、各配信サービスの全作品数ではありません。候補は全体からランダムな順に読み込み、未判断が少なくなると続きを読み込みます。'
    : '今回読み込んだ候補一覧の作品数で、各配信サービスの全作品数ではありません。';
  const tail = c.scope
    ? '未判断の件数は探すに表示中の1枚を含みます。'
    : '未判断の件数は探すに表示中の1枚を含みます。種類・ジャンルの絞り込みはしていません。';
  return { rows, note: base + tail };
}

export const TRAILER_MODE_LABELS: Record<TrailerMode, string> = {
  always: 'オン',
  wifi: 'Wi-Fi接続時のみ',
  off: 'オフ',
};

/** メニューの案内項目。「アトミルとは」は先頭（上部アイコンは増やさず、メニューからだけ開く）。 */
const INFO_PAGES: readonly InfoPage[] = ['about', 'notices', 'credits', 'terms', 'privacy'];

const BACKUP_ERRORS: Record<BackupErrorCode, string> = {
  'too-large': 'ファイルが大きすぎます（5MBまで）。読み込みませんでした',
  syntax: 'JSONとして読めないファイルです',
  shape: 'アトミルのバックアップ形式ではありません',
  'unknown-field': '想定外の項目を含むため読み込めません',
  format: 'アトミルのバックアップ形式ではありません',
  'unsupported-version': '対応していない版のバックアップです',
  'invalid-date': '日時が不正な記録を含みます',
  'invalid-key': '作品IDが不正な記録を含みます',
  'invalid-status': '状態が不正な記録を含みます',
  duplicate: '同じ作品の記録が重複しています',
  'too-many': `記録が上限（${MAX_DECISIONS.toLocaleString('ja-JP')}件）を越えています`,
};

function n(v: number): string {
  return v.toLocaleString('ja-JP');
}

/** スマホで通常は隠すボタンを再表示するチェックボックス（キーボード・読み上げ・タップだけで操作する人向け）。 */
function actionPref(ctx: SettingsContext): HTMLElement | null {
  const pref = ctx.actionButtons;
  if (!pref) return null;
  const input = h('input', { type: 'checkbox', id: 'show-actions', 'aria-describedby': 'show-actions-note' }) as HTMLInputElement;
  input.checked = pref.get();
  input.addEventListener('change', () => pref.set(input.checked));
  return h('div', { class: 'settings-pref' },
    h('label', { for: 'show-actions', class: 'settings-check' }, input, h('span', {}, 'スキップ・あとで観るボタンを常に表示')),
    h('p', { class: 'note', id: 'show-actions-note' }, 'スマホでは通常、カードを広く見せるためボタンを隠し、スワイプで選びます。'),
  );
}

/** 探すのポスターの「寄る」アニメをオフにするチェックボックス（標準オン）。 */
function posterZoomPref(ctx: SettingsContext): HTMLElement | null {
  const pref = ctx.posterZoom;
  if (!pref) return null;
  const input = h('input', { type: 'checkbox', id: 'poster-zoom', 'aria-describedby': 'poster-zoom-note' }) as HTMLInputElement;
  input.checked = pref.get();
  input.addEventListener('change', () => pref.set(input.checked));
  return h('div', { class: 'settings-pref' },
    h('label', { for: 'poster-zoom', class: 'settings-check' }, input, h('span', {}, 'ポスターをゆっくり拡大する')),
    h('p', { class: 'note', id: 'poster-zoom-note' }, '端末の「動きを減らす」設定がオンの時は、こちらに関わらず動きません。'),
  );
}

/** YouTube予告編の自動再生のセレクト（オン/Wi-Fi接続時のみ/オフ）。 */
function trailerModePref(ctx: SettingsContext): HTMLElement | null {
  const pref = ctx.trailerMode;
  if (!pref) return null;
  const current = pref.get();
  const select = h('select', { id: 'trailer-mode', class: 'settings-select', 'aria-describedby': 'trailer-mode-note' },
    ...(Object.keys(TRAILER_MODE_LABELS) as TrailerMode[]).map((m) =>
      h('option', { value: m, selected: m === current }, TRAILER_MODE_LABELS[m])),
  ) as HTMLSelectElement;
  select.value = current;
  select.addEventListener('change', () => {
    if (isTrailerMode(select.value)) pref.set(select.value);
  });
  return h('div', { class: 'settings-pref settings-pref-select' },
    h('label', { for: 'trailer-mode', class: 'settings-select-label' }, 'YouTube予告編の自動再生'),
    select,
    h('p', { class: 'note', id: 'trailer-mode-note' },
      '予告編がある作品は、表示から3秒後に音声なしで再生し、そのときYouTubeへ通信します。「Wi-Fi接続時のみ」は、接続の種類をブラウザーで判定できない時は再生しません。データセーバーがオンの時も自動再生しません。'),
  );
}

/** みんなのタイムラインへの参加（任意・既定オフ）。オンは端末に保存できた時だけ有効。 */
function timelinePref(ctx: SettingsContext): HTMLElement | null {
  const pref = ctx.timeline;
  if (!pref) return null;
  const input = h('input', { type: 'checkbox', id: 'timeline-optin', 'aria-describedby': 'timeline-optin-note' }) as HTMLInputElement;
  input.checked = pref.get();
  const result = h('p', { class: 'note', role: 'status', 'data-fid': 'timeline-optin-status' });
  input.addEventListener('change', () => {
    const on = input.checked;
    const saved = pref.set(on);
    if (on && !saved) {
      input.checked = false;
      result.textContent = 'この端末に設定を保存できなかったため、参加しませんでした。作品IDは送りません。';
    } else if (!on && !saved) {
      result.textContent = 'このページでは送るのを止めました。ただし端末に保存できなかったため、次回開いた時に参加中に戻る場合があります。';
    } else {
      result.textContent = on ? '参加しました。これから「あとで観る」に保存した作品だけを送ります。' : '参加をやめました。これからは送りません。';
    }
  });
  return h('div', { class: 'settings-pref', 'data-fid': 'timeline-pref' },
    h('label', { for: 'timeline-optin', class: 'settings-check' }, input, h('span', {}, 'みんなのタイムラインに参加する')),
    h('p', { class: 'note', id: 'timeline-optin-note' }, TIMELINE_PREF_NOTE),
    result,
  );
}

/** 未選択の間だけ先頭に出す状態の表示。選択肢ではないので、許可・許可しないのどちらもここから選べる。 */
const ANALYTICS_UNSET_LABELS = {
  auto: 'オン（日本の初期設定）',
  pending: '初期設定を確認中',
  off: 'オフ（許可していません）',
} as const;

/** Google Analyticsの設定（計測対象の本番トップだけに出す）。取り消しは即時に反映する。 */
function analyticsPref(): HTMLElement | null {
  if (!analyticsAvailable()) return null;
  const unset = h('option', { value: '' });
  const select = h('select', { id: 'analytics-consent', class: 'settings-select', 'aria-describedby': 'analytics-note' },
    h('option', { value: 'denied' }, '許可しない'),
    h('option', { value: 'granted' }, '許可する'),
  );
  // 国の判定が終わった時や別のタブで変更された時も、表示を実際の状態に合わせる。
  const refresh = (): void => {
    const state = analyticsState();
    if (state === 'granted' || state === 'denied') {
      unset.remove();
      select.value = state;
      return;
    }
    unset.textContent = ANALYTICS_UNSET_LABELS[state];
    if (!unset.parentNode) select.prepend(unset);
    select.value = '';
  };
  refresh();
  watchAnalytics(refresh);
  const result = h('p', { class: 'note', role: 'status' });
  select.addEventListener('change', () => {
    if (select.value !== 'granted' && select.value !== 'denied') return;
    const saved = setAnalyticsConsent(select.value);
    result.textContent = saved ? '変更しました。' : 'この端末に選択を保存できませんでした。このページではGoogle Analyticsを使いません。';
  });
  return h('div', { class: 'settings-pref settings-pref-select' },
    h('label', { for: 'analytics-consent', class: 'settings-select-label' }, 'アクセス解析（Google Analytics）'),
    select,
    h('p', { class: 'note', id: 'analytics-note' },
      '利用者数の推移を知るためだけに使います。日本からのアクセスでは初期設定でオンです。それ以外の地域や判定できない場合は、許可したときだけ使います。オンの間はGoogleのCookieを保存し、閲覧情報をGoogle LLCへ送ります。「許可しない」を選ぶとすぐに停止してCookieを消し、読み込み済みの場合はページを再読み込みします。あとから「許可する」に戻せます。詳しくは「プライバシーポリシー」をご覧ください。'),
    result,
  );
}

export function openSettings(ctx: SettingsContext): void {
  const status = h('p', { class: 'dialog-status', role: 'status', 'aria-live': 'polite' });
  const work = h('div', { class: 'dialog-work' });
  const closeBtn = h('button', { type: 'button', class: 'btn', 'data-dlock': true }, '閉じる');
  const dialog = h('dialog', { class: 'settings', 'aria-labelledby': 'settings-title' });

  const lock = (busy: boolean, text?: string): void => {
    ctx.setBusy(busy);
    for (const el of dialog.querySelectorAll<HTMLButtonElement | HTMLInputElement>('[data-dlock]')) el.disabled = busy;
    if (text !== undefined) status.textContent = text;
  };

  const counts = (): Snapshot['counts'] => ctx.getSnapshot()?.counts ?? { saved: 0, skipped: 0, total: 0 };
  const countsLine = h('p', {});
  const updateCounts = (): void => {
    const c = counts();
    countsLine.textContent = `現在の記録: あとで観る ${n(c.saved)}件・スキップ ${n(c.skipped)}件（合計 ${n(c.total)} / ${n(MAX_DECISIONS)}件）`;
  };
  updateCounts();

  /** 確認パネル。初期focusはキャンセル。 */
  const confirmPanel = (title: string, body: string, okLabel: string, onOk: () => Promise<void>, back: HTMLElement): void => {
    const cancel = h('button', { type: 'button', class: 'btn', 'data-dlock': true }, 'キャンセル');
    const ok = h('button', { type: 'button', class: 'btn danger', 'data-dlock': true }, okLabel);
    const panel = h('div', { class: 'confirm', role: 'group', 'aria-labelledby': 'confirm-title' },
      h('h3', { id: 'confirm-title' }, title), h('p', {}, body), h('div', { class: 'row' }, cancel, ok));
    cancel.addEventListener('click', () => {
      work.replaceChildren();
      back.focus();
    });
    ok.addEventListener('click', () => void onOk());
    work.replaceChildren(panel);
    cancel.focus();
  };

  const run = async (label: string, op: () => Promise<string>, focusBack: HTMLElement): Promise<void> => {
    if (ctx.isBusy()) return;
    lock(true, `${label}中…`);
    let message: string;
    try {
      message = await op();
      work.replaceChildren();
      // snapshot更新・描画が終わるまでロックを保つ（古いtokenで再操作させない）。
      await ctx.onDataChanged(message);
      lock(false, message);
    } catch (e) {
      message = isStorageError(e, 'conflict')
        ? '別の画面で記録が変わりました。最新の状態を読み込んだので、もう一度操作してください'
        : isStorageError(e, 'limit')
          ? '記録の上限を越えるため適用できません'
          : isStorageError(e, 'quota')
            ? 'この端末に保存できませんでした（空き容量不足）'
            : '処理できませんでした。記録は変更されていません';
      work.replaceChildren();
      if (isStorageError(e, 'conflict')) await ctx.onDataChanged(message);
      lock(false, message);
    }
    updateCounts();
    focusBack.focus();
  };

  // --- 書き出し ---
  const exportBtn = h('button', { type: 'button', class: 'btn', 'data-dlock': true }, 'JSONに書き出す');
  exportBtn.addEventListener('click', async () => {
    if (ctx.isBusy()) return;
    lock(true, '書き出し中…');
    try {
      const json = await exportBackup(ctx.storage);
      const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
      const a = h('a', { href: url, download: `miru-swipe-backup-${new Date().toISOString().slice(0, 10)}.json` });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      lock(false, 'バックアップファイルを書き出しました（端末内に保存されます）');
    } catch {
      lock(false, '書き出しできませんでした');
    }
  });

  // --- 復元 ---
  const fileInput = h('input', { type: 'file', accept: 'application/json,.json', id: 'restore-file', class: 'file', 'data-dlock': true });
  const showPreview = (p: RestorePreview): void => {
    const b = p.backup.decisions.length;
    const mergeBtn = h('button', { type: 'button', class: 'btn primary', 'data-dlock': true, disabled: !p.mergeWithinLimit }, 'マージする（端末側を優先）');
    const replaceBtn = h('button', { type: 'button', class: 'btn danger', 'data-dlock': true }, '全置換…');
    const cancelBtn = h('button', { type: 'button', class: 'btn', 'data-dlock': true }, 'やめる');
    const panel = h('div', { class: 'preview', role: 'group', 'aria-labelledby': 'preview-title' },
      h('h3', { id: 'preview-title', tabindex: -1 }, '復元の確認'),
      h('ul', {},
        h('li', {}, `ファイル内の記録: ${n(b)}件（書き出し ${p.backup.exportedAt.slice(0, 10)}）`),
        h('li', {}, `端末に追加される記録: ${n(p.added)}件`),
        h('li', {}, `端末と状態が異なる記録（競合）: ${n(p.conflicts)}件 — マージでは端末側を残します`),
        h('li', {}, `同じ記録: ${n(p.unchanged)}件`),
        h('li', {}, `マージ後: あとで観る ${n(p.afterMerge.saved)}・スキップ ${n(p.afterMerge.skipped)}（合計 ${n(p.afterMerge.total)}）`),
        h('li', {}, `全置換後: あとで観る ${n(p.afterReplace.saved)}・スキップ ${n(p.afterReplace.skipped)}（合計 ${n(p.afterReplace.total)}）`),
      ),
      p.mergeWithinLimit ? null : h('p', { class: 'warn' }, 'マージすると記録の上限を越えるため、マージできません'),
      h('div', { class: 'row' }, cancelBtn, mergeBtn, replaceBtn));
    cancelBtn.addEventListener('click', () => {
      work.replaceChildren();
      fileInput.focus();
    });
    mergeBtn.addEventListener('click', () =>
      void run('復元', async () => {
        const r = await applyRestore(ctx.storage, p, { mode: 'merge' });
        return `マージしました: ${n(r.added)}件を追加（合計 ${n(r.total)}件）`;
      }, fileInput));
    replaceBtn.addEventListener('click', () =>
      confirmPanel(
        '端末の記録を置き換えますか',
        `端末の記録${n(counts().total)}件をすべて消し、ファイルの${n(b)}件に置き換えます。元に戻せません。`,
        '置き換える',
        () => run('復元', async () => {
          const r = await applyRestore(ctx.storage, p, { mode: 'replace', confirmedReplace: true });
          return `置き換えました（合計 ${n(r.total)}件）`;
        }, fileInput),
        fileInput,
      ));
    work.replaceChildren(panel);
    (panel.querySelector('h3') as HTMLElement).focus();
  };
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    // File参照を取った直後に空へ戻す。以降の成功/失敗/確認キャンセルのどの経路でも
    // 同じファイルを再選択すればchangeが再発火する（previewは読み込んだ内容だけを保持）。
    fileInput.value = '';
    if (!file || ctx.isBusy()) return;
    work.replaceChildren();
    const tooLarge = checkBackupFileSize(file);
    if (tooLarge && !tooLarge.ok) {
      status.textContent = BACKUP_ERRORS[tooLarge.code];
      return;
    }
    lock(true, 'ファイルを確認中…');
    try {
      const parsed = await readBackupFile(file);
      if (!parsed.ok) {
        lock(false, `復元できません: ${BACKUP_ERRORS[parsed.code]}。記録は変更されていません`);
        return;
      }
      const preview = await previewRestore(ctx.storage, parsed.backup);
      lock(false, '内容を確認してください');
      showPreview(preview);
    } catch {
      lock(false, 'ファイルを読み込めませんでした');
    }
  });

  // --- スキップ見直し・全消去 ---
  const resetBtn = h('button', { type: 'button', class: 'btn', 'data-dlock': true }, 'スキップを見直す…');
  resetBtn.addEventListener('click', () => {
    const c = counts();
    if (c.skipped === 0) {
      status.textContent = 'スキップした記録はありません';
      return;
    }
    confirmPanel('スキップを見直しますか', `スキップした${n(c.skipped)}件（あとで観るから消した作品を含む）を未判断に戻し、再び候補に表示します。`, '見直す',
      () => run('見直し', async () => {
        const snap = ctx.getSnapshot();
        if (!snap) throw new Error('no snapshot');
        const r = await ctx.storage.resetSkipped(snap.mutationToken);
        return `スキップ${n(r.removed)}件を未判断に戻しました`;
      }, resetBtn),
      resetBtn);
  });
  const clearBtn = h('button', { type: 'button', class: 'btn danger', 'data-dlock': true }, 'すべての記録を消去…');
  clearBtn.addEventListener('click', () => {
    const c = counts();
    confirmPanel('すべての記録を消去しますか', `あとで観る・スキップの記録${n(c.total)}件をこの端末から消去します。元に戻せません。必要なら先に書き出してください。`, '消去する',
      () => run('消去', async () => {
        const snap = ctx.getSnapshot();
        if (!snap) throw new Error('no snapshot');
        await ctx.storage.clearDecisions(snap.mutationToken);
        return 'すべての記録を消去しました';
      }, clearBtn),
      clearBtn);
  });

  // --- 画面: メニュー（項目一覧） / データ管理（独立した1画面）。同じdialog内でhiddenを切り替える。 ---
  const prefsBtn = h('button', { type: 'button', class: 'btn settings-link', 'data-dlock': true, 'data-menu-item': 'settings' }, '設定');
  const dataBtn = h('button', { type: 'button', class: 'btn settings-link', 'data-dlock': true, 'data-menu-item': 'data' }, 'データ管理');
  const menuScreen = h('section', { class: 'menu-screen', 'data-screen': 'menu', 'aria-labelledby': 'about-title' },
    h('h3', { id: 'about-title' }, 'このアプリについて'),
    h('p', {}, '非公式・非商用のアプリです。Netflix・Prime Video・U-NEXT・Hulu・ABEMAの各配信サービスやTMDB・JustWatchとは関係がなく、各サービスのアカウントやマイリストとも連携しません。'),
    ctx.isDemo ? h('p', { class: 'warn' }, '現在は架空デモデータだけを表示しています。作品名・あらすじ・画像は実在の作品や配信情報ではありません。') : null,
    h('ul', { class: 'settings-links' },
      h('li', {}, prefsBtn),
      h('li', {}, dataBtn),
      ...INFO_PAGES.map((p) => {
        const btn = h('button', { type: 'button', class: 'btn settings-link', 'data-info-page': p }, INFO_PAGE_TITLES[p]);
        btn.addEventListener('click', () => {
          if (ctx.isBusy()) return;
          ctx.openInfo(p, btn, () => dialog.close());
        });
        return h('li', {}, btn);
      }),
    ),
  );
  // --- 設定（独立した1画面）: 作品数と表示設定（ボタン常時表示・ポスター拡大・予告編の自動再生）。 ---
  const prefsBackBtn = h('button', { type: 'button', class: 'btn data-back', 'data-dlock': true }, '← メニューに戻る');
  const prefsTitle = h('h3', { id: 'prefs-title', tabindex: -1 }, '設定');
  const workCounts = h('div', { class: 'work-counts', 'data-fid': 'work-counts', role: 'group', 'aria-labelledby': 'work-counts-title' });
  const updateWorkCounts = (): void => {
    if (!ctx.getWorkCounts) return;
    const { rows, note } = workCountRows(ctx.getWorkCounts());
    workCounts.replaceChildren(
      h('h4', { id: 'work-counts-title' }, '作品数'),
      ...(rows.length
        ? [h('dl', { class: 'work-counts-list' }, ...rows.map(([k, v]) => h('div', {}, h('dt', {}, k), h('dd', {}, v))))]
        : []),
      h('p', { class: 'note' }, note),
    );
  };
  const prefsScreen = h('section', { class: 'prefs-screen', 'data-screen': 'settings', 'aria-labelledby': 'prefs-title', hidden: true },
    prefsBackBtn,
    prefsTitle,
    ctx.getWorkCounts ? workCounts : null,
    h('h4', { class: 'prefs-sub' }, '表示'),
    actionPref(ctx),
    posterZoomPref(ctx),
    trailerModePref(ctx),
    h('p', { class: 'note prefs-saved' }, '表示の設定はこの端末のブラウザーに保存します。'),
    timelinePref(ctx),
    analyticsPref(),
  );
  const backBtn = h('button', { type: 'button', class: 'btn data-back', 'data-dlock': true }, '← メニューに戻る');
  const dataTitle = h('h3', { id: 'data-title', tabindex: -1 }, 'データ管理');
  const dataScreen = h('section', { class: 'data-screen', 'data-screen': 'data', 'aria-labelledby': 'data-title', hidden: true },
    backBtn,
    dataTitle,
    h('p', {}, 'ここで管理する記録（あなたのリスト）はこのブラウザー内だけに保存されます。ログイン・同期はありません。ブラウザーのデータを消すとこの記録も消えます。「みんなのタイムライン」に公開した匿名の記録はこれとは別に保存され、ブラウザーのデータを消しても消えません。'),
    countsLine,
    h('div', { class: 'stack' },
      exportBtn,
      h('label', { for: 'restore-file', class: 'file-label' }, 'バックアップから復元（JSON・5MBまで）'),
      fileInput,
      resetBtn,
      clearBtn,
    ),
    work,
  );
  const onData = (): boolean => !dataScreen.hidden;
  const onSub = (): boolean => !dataScreen.hidden || !prefsScreen.hidden;
  /** 戻った時にfocusする入口ボタン（最後に開いた子画面の入口）。 */
  let lastEntry: HTMLElement = dataBtn;
  const showSub = (name: 'settings' | 'data'): void => {
    if (ctx.isBusy()) return;
    const data = name === 'data';
    if (data) updateCounts();
    else updateWorkCounts();
    menuScreen.hidden = true;
    dataScreen.hidden = !data;
    prefsScreen.hidden = data;
    dialog.dataset['screen'] = name;
    dialog.scrollTop = 0;
    lastEntry = data ? dataBtn : prefsBtn;
    (data ? dataTitle : prefsTitle).focus();
  };
  const showData = (): void => showSub('data');
  const showPrefs = (): void => showSub('settings');
  const showMenu = (): void => {
    if (ctx.isBusy()) return;
    work.replaceChildren();
    dataScreen.hidden = true;
    prefsScreen.hidden = true;
    menuScreen.hidden = false;
    dialog.dataset['screen'] = 'menu';
    dialog.scrollTop = 0;
    lastEntry.focus();
  };
  dataBtn.addEventListener('click', showData);
  prefsBtn.addEventListener('click', showPrefs);
  backBtn.addEventListener('click', showMenu);
  prefsBackBtn.addEventListener('click', showMenu);

  dialog.dataset['screen'] = 'menu';
  dialog.append(
    h('div', { class: 'dialog-head' }, h('h2', { id: 'settings-title' }, 'メニュー'), closeBtn),
    status,
    menuScreen,
    prefsScreen,
    dataScreen,
  );

  const close = (): void => {
    if (ctx.isBusy()) return;
    dialog.close();
  };
  closeBtn.addEventListener('click', close);
  dialog.addEventListener('cancel', (e) => {
    // Escape。処理中は閉じない。確認・復元の確認表示中は先にそれを閉じ、設定画面とデータ管理画面ではメニューへ戻る。
    if (ctx.isBusy()) {
      e.preventDefault();
      return;
    }
    if (onData() && work.firstChild) {
      e.preventDefault();
      work.replaceChildren();
      dataTitle.focus();
      return;
    }
    if (onSub()) {
      e.preventDefault();
      showMenu();
    }
  });
  dialog.addEventListener('close', () => {
    dialog.remove();
    ctx.opener.focus();
  });
  document.body.append(dialog);
  dialog.showModal();
  if (ctx.initial === 'data') showData();
  else if (ctx.initial === 'settings') showPrefs();
  else closeBtn.focus();
}
