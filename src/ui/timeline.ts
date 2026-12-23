// みんなのタイムライン（共通モードでは全員が自動で匿名参加。設定・同意・参加/不参加の切替はない）。
// 探すで新しく「あとで観る」へ保存できた作品IDだけを同一オリジンの/api/timelineへ送る。
// 名前・記録・スキップ・履歴・取り込み・デモは送らず、同期もしない。
import type { FetchPort } from '../catalog-client/index';
import type { DecisionStatus } from '../domain/index';
import { h } from './dom';
import { icon } from './icons';

export const TIMELINE_PATH = '/timeline';
export const TIMELINE_API = '/api/timeline';

/** 送ってよいか。sharedの探すで、新しく「あとで観る」に保存できた時だけ（取り込み・スキップ・削除・取消・デモは対象外）。 */
export function shouldPostTimeline(p: { readonly mode: string; readonly status: DecisionStatus }): boolean {
  return p.mode === 'shared' && p.status === 'saved';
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

/** 探す画面のカード上に常に出す短い告知（保存の前に目に入る位置。操作は妨げない）。幅320pxでも1行に収まる長さ。 */
export const TIMELINE_NOTICE = '保存した作品は匿名でタイムラインに最大7日間公開';

/** 設定・データ管理などで使う詳しい説明。 */
export const TIMELINE_NOTE =
  '探すで新しく「あとで観る」に保存した作品の作品IDとサーバーの受信時刻は、自動で匿名のまま「みんなのタイムライン」に最大7日間公開されます（参加・不参加の設定はありません）。名前やアカウント、スキップ、履歴、バックアップからの取り込みは送らず、端末間の同期もしません。リストから外したり端末の記録を消したりしても、すでに公開された匿名の記録は消えません。';

/** 探す画面の告知行。小さな1行で、詳細はプライバシーポリシーを開く。スワイプやボタン操作は遮らない。 */
export function timelineNotice(openDetails: (opener: HTMLElement) => void): HTMLElement {
  const more = h('button', { type: 'button', class: 'timeline-notice-more', 'data-fid': 'timeline-notice-more' }, '詳しく') as HTMLButtonElement;
  more.addEventListener('click', () => openDetails(more));
  return h('p', { class: 'timeline-notice', 'data-fid': 'timeline-notice' }, h('span', { class: 'timeline-notice-text' }, TIMELINE_NOTICE), more);
}
