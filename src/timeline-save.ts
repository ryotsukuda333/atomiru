// /timeline/<at> 詳細ページ専用: 「あとで観るに追加」。本体（shared）と同じ端末DBへ保存する。
// 保存は端末内だけ（タイムラインへのPOSTはしない）。ページ表示時は読むだけで書き込まない。
// 棚metadataの期限は長期作品DBの元取得時刻（data-source-fetched-at）から数え、延長しない。
import { SHARED_DB_NAME } from './catalog-client/mode';
import { isStorageError } from './storage/errors';
import { openMiruStorage, type MiruStorage } from './storage/store';
import type { Work, WorkKey } from './domain/types';

const KEY_RE = /^(movie|tv):([1-9][0-9]{0,9})$/;
const POSTER_RE = /^\/[A-Za-z0-9_-]{1,100}\.(?:jpg|jpeg|png|webp)$/;

export interface SaveSource {
  readonly work: Work;
  readonly sourceFetchedAt: string;
}

/** ボタンのdata属性から保存元を作る。不正ならnull。 */
export function readSource(el: HTMLElement): SaveSource | null {
  const d = el.dataset;
  const m = KEY_RE.exec(d['key'] ?? '');
  const title = d['title'] ?? '';
  const at = d['sourceFetchedAt'] ?? '';
  if (!m || m[1] !== d['mediaType'] || title.trim() === '' || Number.isNaN(Date.parse(at))) return null;
  if (d['anime'] !== '0' && d['anime'] !== '1') return null;
  const poster = d['posterPath'] ?? '';
  const yearN = Number(d['year']);
  const work: Work = {
    key: m[0] as WorkKey,
    id: Number(m[2]),
    mediaType: m[1] as Work['mediaType'],
    title,
    overview: d['overview'] ?? '',
    posterPath: POSTER_RE.test(poster) ? poster : null,
    year: d['year'] && Number.isSafeInteger(yearN) ? yearN : null,
    genreIds: [],
    isJapaneseAnime: d['anime'] === '1',
  };
  return { work, sourceFetchedAt: at };
}

function errorMessage(e: unknown): string {
  if (isStorageError(e, 'limit')) return '保存できる件数の上限に達しています。';
  if (isStorageError(e, 'quota')) return '端末の空き容量が足りず保存できませんでした。';
  if (isStorageError(e, 'blocked')) return '別のタブを閉じてから、もう一度お試しください。';
  if (isStorageError(e, 'unavailable')) return 'この端末・ブラウザでは保存できません。';
  return '保存できませんでした。もう一度お試しください。';
}

type Open = () => Promise<MiruStorage>;
const defaultOpen: Open = () => openMiruStorage({ dbName: SHARED_DB_NAME });

/** 保存済みか（読むだけ）。 */
async function isSaved(storage: MiruStorage, key: string): Promise<boolean> {
  const { decisions } = await storage.readDecisions();
  return decisions.some((d) => d.key === key && d.status === 'saved');
}

/** 保存する（未判断・スキップ→保存）。既に保存済みなら書かない。競合は1回だけ読み直して再試行。 */
export async function saveToShelf(storage: MiruStorage, src: SaveSource): Promise<'saved' | 'already'> {
  for (let attempt = 0; ; attempt++) {
    const { mutationToken, decisions } = await storage.readDecisions();
    if (decisions.some((d) => d.key === src.work.key && d.status === 'saved')) return 'already';
    try {
      await storage.decide(src.work.key, 'saved', mutationToken, src);
      return 'saved';
    } catch (e) {
      if (attempt === 0 && isStorageError(e, 'conflict')) continue;
      throw e;
    }
  }
}

function markSaved(btn: HTMLButtonElement, status: Element | null, text: string): void {
  btn.disabled = true;
  btn.textContent = '「あとで観る」に追加済み';
  btn.classList.add('is-saved');
  if (status) status.textContent = text;
}

export function initTimelineSave(root: ParentNode = document, open: Open = defaultOpen): Promise<void> | null {
  const btn = root.querySelector<HTMLButtonElement>('button.tl-save');
  if (!btn) return null;
  const status = root.querySelector('.tl-save-status');
  const src = readSource(btn);
  if (!src) {
    btn.hidden = true;
    return null;
  }
  let storage: Promise<MiruStorage> | null = null;
  const getStorage = (): Promise<MiruStorage> => {
    storage ??= open().catch((e: unknown) => {
      storage = null;
      throw e;
    });
    return storage;
  };
  let busy = false;
  btn.addEventListener('click', () => {
    if (busy || btn.disabled) return;
    busy = true;
    btn.setAttribute('aria-busy', 'true');
    if (status) status.textContent = '';
    void getStorage()
      .then((s) => saveToShelf(s, src))
      .then((r) => markSaved(btn, status, r === 'saved' ? '「あとで観る」に追加しました。' : 'すでに「あとで観る」にあります。'))
      .catch((e: unknown) => {
        if (status) status.textContent = errorMessage(e);
      })
      .finally(() => {
        busy = false;
        btn.removeAttribute('aria-busy');
      });
  });
  // 表示時は保存済みかを読むだけ（書き込みなし）。失敗してもボタンは使える。
  return getStorage()
    .then((s) => isSaved(s, src.work.key))
    .then((saved) => {
      if (saved) markSaved(btn, status, '');
    })
    .catch(() => undefined);
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => void initTimelineSave());
  else void initTimelineSave();
}
