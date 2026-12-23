// みんなのタイムライン（任意参加・既定オフ）。参加中に探すで新しく「あとで観る」へ保存した作品IDだけを
// 同一オリジンの/api/timelineへ送る。名前・記録・スキップ・履歴は送らず、同期もしない。
import type { FetchPort } from '../catalog-client/index';
import type { DecisionStatus } from '../domain/index';
import { h } from './dom';
import { icon } from './icons';

type KV = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export const TIMELINE_PREF_KEY = 'atomiru-timeline-v1';
export const TIMELINE_PATH = '/timeline';
export const TIMELINE_API = '/api/timeline';

/** 参加中か（'1'の時だけ）。読めない環境は不参加。 */
export function readTimelinePref(storage: KV | null): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(TIMELINE_PREF_KEY) === '1';
  } catch {
    return false;
  }
}

/** 保存できたらtrue。参加は保存できた時だけ有効にする（保存不可なら送らない）。 */
export function writeTimelinePref(storage: KV | null, on: boolean): boolean {
  if (!storage) return false;
  try {
    if (on) storage.setItem(TIMELINE_PREF_KEY, '1');
    else storage.removeItem(TIMELINE_PREF_KEY);
    return true;
  } catch {
    return false;
  }
}

/** 送ってよいか。sharedの探すで、新しく「あとで観る」に保存できた時だけ（取り込み・スキップ・削除・取消・デモは対象外）。 */
export function shouldPostTimeline(p: { readonly mode: string; readonly status: DecisionStatus; readonly enabled: boolean }): boolean {
  return p.enabled && p.mode === 'shared' && p.status === 'saved';
}

/** 送りっぱなし（再送なし・失敗は無視）。作品IDだけを送り、Cookie・参照元は付けない。 */
export function postTimelineEvent(fetchPort: FetchPort, key: string): void {
  try {
    void fetchPort(TIMELINE_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key }),
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      keepalive: true,
      cache: 'no-store',
    }).catch(() => undefined);
  } catch {
    // fetch自体が使えない環境でも判断の保存には影響させない。
  }
}

/** ヘッダーのタイムラインへのリンク（44pxのアイコン。名前はaria-label）。 */
export function timelineLink(): HTMLAnchorElement {
  return h(
    'a',
    { href: TIMELINE_PATH, class: 'header-button', 'data-fid': 'timeline', 'aria-label': 'みんなのタイムライン', title: 'みんなのタイムライン' },
    icon('timeline'),
  ) as HTMLAnchorElement;
}

export const TIMELINE_PREF_NOTE =
  'オンにすると、これから探すで「あとで観る」に保存した作品の作品IDとサーバーの受信時刻を、匿名で「みんなのタイムライン」に最大7日間公開します。名前やアカウント、スキップ、履歴は送らず、端末間の同期もしません。オフにしたり端末の記録を消したりしても、すでに公開された匿名の記録は消えません。オンにする前の保存は送りません。';
