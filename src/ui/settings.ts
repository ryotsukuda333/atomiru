// メニューdialog（項目一覧）と、その中で切り替えるデータ管理画面（書き出し・復元・見直し・消去）。
// 常設タブにはしない。戻る・閉じる・Escape・focus復帰・確認・処理中ロックを持つ。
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
  readonly initial?: 'menu' | 'data';
  /** スマホでも「スキップ」「あとで観る」ボタンを常に表示する設定（未指定なら項目を出さない）。 */
  readonly actionButtons?: { readonly get: () => boolean; readonly set: (on: boolean) => void };
  /** 探すのポスターをゆっくり拡大する（寄る）設定（未指定なら項目を出さない）。 */
  readonly posterZoom?: { readonly get: () => boolean; readonly set: (on: boolean) => void };
  /** YouTube予告編の自動再生モード（未指定なら項目を出さない）。拡大設定とは独立。 */
  readonly trailerMode?: { readonly get: () => TrailerMode; readonly set: (mode: TrailerMode) => void };
}

export const TRAILER_MODE_LABELS: Record<TrailerMode, string> = {
  always: 'オン',
  wifi: 'Wi-Fi接続時のみ',
  off: 'オフ',
};

const INFO_PAGES: readonly InfoPage[] = ['notices', 'credits', 'terms', 'privacy'];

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
    confirmPanel('スキップを見直しますか', `スキップした${n(c.skipped)}件を未判断に戻し、再び候補に表示します。`, '見直す',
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
  const dataBtn = h('button', { type: 'button', class: 'btn settings-link', 'data-dlock': true, 'data-menu-item': 'data' }, 'データ管理');
  const menuScreen = h('section', { class: 'menu-screen', 'data-screen': 'menu', 'aria-labelledby': 'about-title' },
    h('h3', { id: 'about-title' }, 'このアプリについて'),
    h('p', {}, '非公式・非商用のアプリです。Netflix・Prime Video・U-NEXT・Hulu・ABEMAの各配信サービスやTMDB・JustWatchとは関係がなく、各サービスのアカウントやマイリストとも連携しません。'),
    ctx.isDemo ? h('p', { class: 'warn' }, '現在は架空デモデータだけを表示しています。作品名・あらすじ・画像は実在の作品や配信情報ではありません。') : null,
    h('ul', { class: 'settings-links' },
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
    actionPref(ctx),
    posterZoomPref(ctx),
    trailerModePref(ctx),
  );
  const backBtn = h('button', { type: 'button', class: 'btn data-back', 'data-dlock': true }, '← メニューに戻る');
  const dataTitle = h('h3', { id: 'data-title', tabindex: -1 }, 'データ管理');
  const dataScreen = h('section', { class: 'data-screen', 'data-screen': 'data', 'aria-labelledby': 'data-title', hidden: true },
    backBtn,
    dataTitle,
    h('p', {}, '記録はこのブラウザー内だけに保存されます。ログイン・同期はありません。ブラウザーのデータを消すと記録も消えます。'),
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
  const showData = (): void => {
    if (ctx.isBusy()) return;
    updateCounts();
    menuScreen.hidden = true;
    dataScreen.hidden = false;
    dialog.dataset['screen'] = 'data';
    dialog.scrollTop = 0;
    dataTitle.focus();
  };
  const showMenu = (): void => {
    if (ctx.isBusy()) return;
    work.replaceChildren();
    dataScreen.hidden = true;
    menuScreen.hidden = false;
    dialog.dataset['screen'] = 'menu';
    dialog.scrollTop = 0;
    dataBtn.focus();
  };
  dataBtn.addEventListener('click', showData);
  backBtn.addEventListener('click', showMenu);

  dialog.dataset['screen'] = 'menu';
  dialog.append(
    h('div', { class: 'dialog-head' }, h('h2', { id: 'settings-title' }, 'メニュー'), closeBtn),
    status,
    menuScreen,
    dataScreen,
  );

  const close = (): void => {
    if (ctx.isBusy()) return;
    dialog.close();
  };
  closeBtn.addEventListener('click', close);
  dialog.addEventListener('cancel', (e) => {
    // Escape。処理中は閉じない。確認・復元の確認表示中は先にそれを閉じ、データ管理ではメニューへ戻る。
    if (ctx.isBusy()) {
      e.preventDefault();
      return;
    }
    if (work.firstChild) {
      e.preventDefault();
      work.replaceChildren();
      dataTitle.focus();
      return;
    }
    if (onData()) {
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
  else closeBtn.focus();
}
