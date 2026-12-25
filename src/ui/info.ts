// 案内dialog（アトミルとは・お知らせ一覧・配信情報とクレジット・利用規約・プライバシーポリシー）。
// 記録DBを使わないので、DBが使えない時もヘッダーの「お知らせ」から開ける。
// 各ページはdialog内で切り替え、戻る（ページ履歴→メニュー）・閉じる・Escape・focus復帰を持つ。
import type { FreshnessStatus } from '../domain/index';
// CSPがimg-src 'self'（data:不可）なので、小さなSVGでもインライン化せず別ファイルとして同梱する。
import tmdbLogo from '../assets/tmdb-attribution.svg?no-inline';
import { h } from './dom';
import { formatJst } from './format';
import { TMDB_NOTICE } from './share';

export type InfoPage = 'about' | 'notices' | 'credits' | 'terms' | 'privacy';

export const INFO_PAGE_TITLES: Record<InfoPage, string> = {
  about: 'アトミルとは',
  notices: 'お知らせ',
  credits: '配信情報・クレジット',
  terms: '利用規約',
  privacy: 'プライバシーポリシー',
};

const PAGE_ORDER: readonly InfoPage[] = ['about', 'notices', 'credits', 'terms', 'privacy'];

// ---------- アトミルとは ----------
// 初期HTML（index.html の #app 内。JavaScript無効でも読める）と同じ文。文言の一致は tests/seo.test.ts で確認する。

/** サイトの見出し（初期HTMLのh1・起動画面・ヘッダーのh1で共通）。 */
export const ABOUT_TITLE = 'アトミル｜映画・ドラマ・アニメを画像で探す';
/** 使い方の短い説明（初期HTML・起動画面・ヘッダー直下の読み上げ用で共通）。 */
export const ABOUT_LEAD = '気になる作品は右へ、スキップは左へ。スワイプで今夜の1本を探せます。';
/** 「アトミルとは」の本文。 */
export const ABOUT_PARAGRAPHS: readonly string[] = [
  'アトミルは、日本のNetflix・Prime Video・U-NEXT・Hulu・ABEMAのいずれかで配信情報が見つかった映画・ドラマ・アニメを、画像で1作ずつ探せる非公式サービスです。「B級映画」は国内のほかの配信サービスやレンタル・購入も対象です。',
  '気になる作品は右へスワイプすると「あとで観る」に入り、左へスワイプするとスキップして次の作品へ進みます。',
  'ログインは不要です。自分の「あとで観る」リストとスキップ履歴は、この端末のブラウザー内だけに保存します。',
  '配信状況は変わることがあります。観る前に各配信サービスで確認してください。',
];

function renderAbout(): HTMLElement[] {
  return [h('p', { class: 'about-lead' }, ABOUT_LEAD), ...ABOUT_PARAGRAPHS.map((p) => h('p', {}, p)),
    h('p', {}, '探すで新しく「あとで観る」に保存した作品の作品IDは、自動で名前を付けずに「みんなのタイムライン」に公開されます（参加・不参加の設定はありません。リストから外しても公開は取り消されません）。'),
  ];
}

export const COPYRIGHT = '© 2026 アトミル（第三者の作品名・あらすじ・画像等の権利は各権利者に帰属します）';
// 共有ページ（Worker）とも同じ文言を使うため、純粋モジュールshare.tsに置いて再公開する。
export { TMDB_NOTICE };

const LINKS = {
  tmdb: 'https://www.themoviedb.org/',
  justwatch: 'https://www.justwatch.com/',
  netflix: 'https://www.netflix.com/jp/',
  youtubeTerms: 'https://www.youtube.com/t/terms',
  googlePrivacy: 'https://policies.google.com/privacy',
  googlePartnerSites: 'https://policies.google.com/technologies/partner-sites',
} as const;

/** YouTube予告編の帰属。動画・プレーヤーの権利はYouTubeと各権利者にある。 */
export const YOUTUBE_ATTRIBUTION =
  '予告編の動画はYouTubeの埋め込みプレーヤーで再生します。動画の権利は各権利者に帰属し、YouTubeはGoogle LLCの商標です。本サービスはYouTube・Googleとは関係がありません。';

// ---------- お知らせ ----------

export interface Notice {
  /** 掲載日（JSTの YYYY-MM-DD）。 */
  readonly date: string;
  readonly title: string;
  readonly body: readonly string[];
}

/**
 * お知らせの静的な一覧。追加は配列に1件足すだけ（並び順は問わない）。
 * 表示は掲載日の新しい順、同じ日付は配列の順。事実だけを書く。
 */
export const NOTICES: readonly Notice[] = [
  {
    date: '2026-12-23',
    title: '「みんなのタイムライン」を始めました',
    body: [
      'これ以降、探すで新しく「あとで観る」に保存した作品は、作品IDと受信時刻だけが自動で名前を付けずに「みんなのタイムライン」に公開されます。参加・不参加を選ぶ設定はありません。',
      'それ以前の保存、スキップ、バックアップからの取り込みは公開しません。リストから外したり端末の記録を消したりしても、公開済みの匿名の記録は取り消されません。詳しくは利用規約とプライバシーポリシーをご覧ください。',
    ],
  },
  {
    date: '2026-12-21',
    title: 'アクセス解析（Google Analytics）を追加しました',
    body: [
      '利用者数の推移を知るため、Google LLCのGoogle Analyticsを追加しました。日本からのアクセスでは初期設定でオンになり、GoogleのCookieを保存して、ページの表示や滞在時間、ブラウザーの種類、IPアドレスなどをGoogleへ送ります。それ以外の地域や、地域を判定できない場合は、許可したときだけ使います。',
      '作品名、スワイプの操作、「あとで観る」「スキップ」の記録は送りません。広告にも使いません。',
      '止めたい場合は、右上のメニューの「設定」にある「アクセス解析（Google Analytics）」で「許可しない」を選んでください。すぐに停止してCookieを消します。止めても、すべての機能を同じように使えます。すでに選択した方の設定はそのまま優先します。これに伴い、利用規約とプライバシーポリシーを更新しました。',
    ],
  },
  {
    date: '2026-12-20',
    title: '予告編の自動再生を追加しました',
    body: [
      '一部の作品では、カードを表示して3秒後にYouTubeの予告編を音声なしで自動再生します。初期設定ではオンになっています。',
      '右上のメニューの「設定」にある「YouTube予告編の自動再生」で、「Wi-Fi接続時のみ」「オフ」に変更できます。設定はこの端末のブラウザーに保存します。',
      '予告編を再生するときは、端末からYouTube（Google）へ通信し、IPアドレスやブラウザーの種類などが送られます。これに伴い、利用規約とプライバシーポリシーを更新しました。YouTubeへ通信させたくない場合は、メニューで「オフ」を選んでください。',
    ],
  },
  {
    date: '2026-12-20',
    title: 'アトミルをリリースしました',
    body: [
      'アトミルをリリースしました。日本のNetflix・Prime Video・U-NEXT・Hulu・ABEMAのいずれかで配信されている可能性のある作品をカードで表示し、右へスワイプで「あとで観る」、左へスワイプで「スキップ」を記録できます。',
      '記録はこの端末のブラウザー内だけに保存されます。ご意見・不具合のご連絡は、メニューの「お問い合わせ（X）」からお寄せください。',
    ],
  },
];

/** 問い合わせ先（運営者のXアカウント）。新しいタブで開く。 */
export const CONTACT_URL = 'https://x.com/tsukuda_ryo';
export const CONTACT_LABEL = 'お問い合わせ（X）';

/** 掲載日の新しい順（同日は元の順）。 */
export function sortedNotices(list: readonly Notice[] = NOTICES): Notice[] {
  return list
    .map((n, i) => ({ n, i }))
    .sort((a, b) => (a.n.date === b.n.date ? a.i - b.i : a.n.date < b.n.date ? 1 : -1))
    .map((x) => x.n);
}

function formatNoticeDate(date: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date.replace(/-/g, '/') : date;
}

// ---------- 配信情報 ----------

export interface SourceInfo {
  /** none=有効な候補一覧なし、demo=架空デモ、real=配信情報。 */
  readonly kind: 'none' | 'demo' | 'real';
  /** 予備の一覧（短期版）の配信情報の取得日時。長期DB利用時は表示に使わない。 */
  readonly fetchedAt: string | null;
  /** 予備の一覧（短期版）を作成した日時。 */
  readonly preparedAt?: string | null;
  /** 予備の一覧（短期版）の鮮度。長期DB利用時は端末時計の確認（unverified）にだけ使う。 */
  readonly freshness: FreshnessStatus | null;
  /** 直近の最新版の確認に失敗した（保存済みの候補を表示中）。 */
  readonly checkFailed: boolean;
  /** 長期作品DB（過去の候補を含む）から読んだ候補を表示中。 */
  readonly library?: boolean;
  /** 長期DB: この端末でページの読込に最後に成功した端末時刻（全作品の更新日時ではない）。 */
  readonly libraryLoadedAt?: string | null;
  /** 長期DB: 続きのページの読込に失敗している。 */
  readonly libraryFailed?: boolean;
}

/** 「現在の候補一覧」の1行。fidは試験・focus用。 */
export interface SourceStatusLine {
  readonly text: string;
  readonly kind: 'time' | 'age' | 'note' | 'plain';
  readonly warn: boolean;
  readonly fid?: string;
}

/** 端末時計がこれ以上記録時刻より前なら、時計のずれとして経過時間を出さない（鮮度判定と同じ5分）。 */
const CLOCK_SKEW_MS = 5 * 60 * 1000;

function hoursText(fromMs: number, nowMs: number, prefix: string): string {
  const hours = Math.floor(Math.max(0, nowMs - fromMs) / 3_600_000);
  return hours < 1 ? `${prefix}から1時間以内` : `${prefix}から約${hours.toLocaleString('ja-JP')}時間`;
}

function parseTime(v: string | null | undefined): number | null {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

function freshnessText(s: FreshnessStatus | null): { text: string; warn: boolean } | null {
  switch (s) {
    case 'fresh':
      return { text: '取得から24時間以内です', warn: false };
    case 'waiting':
      return { text: '取得から24時間以上経過しています。配信状況は各配信サービスで確認してください', warn: true };
    case 'stale':
      return { text: '予備の一覧の更新が遅れています。配信状況は各配信サービスで確認してください', warn: true };
    case 'expired':
      return { text: '有効期限が切れたため、この情報では候補を表示していません', warn: true };
    case 'unverified':
      return { text: '端末の時刻が取得日時より前になっているため、鮮度を確認できません', warn: true };
    default:
      return null;
  }
}

export const LIBRARY_SOURCE_NOTE =
  '候補の配信情報は作品ごとに取得日が異なります。上の日時はこの端末で候補を読み込んだ日時で、各作品の配信情報を更新した日時ではありません。候補には過去の取得時に配信されていた作品も含み、現在も配信されているとは限りません。視聴前に各配信サービスで確認してください。';

/**
 * 案内「配信情報・クレジット」の「現在の候補一覧」の行（DOMに依存しない純粋関数）。
 * - 長期DB: この端末で候補を読み込んだ日時（LibraryFeedのページ読込成功時刻）と、その経過。予備の一覧の日時・鮮度は使わない。
 * - 短期のみ: 「予備の一覧」の作成日時・配信情報の取得日時・取得からの経過と鮮度。
 */
export function sourceStatusLines(src: SourceInfo, nowMs: number): SourceStatusLine[] {
  const out: SourceStatusLine[] = [];
  if (src.kind === 'demo' && src.fetchedAt) {
    out.push(
      { text: '作品情報: 架空デモ（端末内で生成・通信なし）', kind: 'plain', warn: false },
      { text: `生成日時 ${formatJst(src.fetchedAt)}`, kind: 'plain', warn: false },
      { text: '現在は架空デモデータだけを表示しています。作品名・あらすじ・画像は実在の作品や配信情報ではありません。', kind: 'note', warn: false },
    );
  } else if (src.kind === 'real' && src.library) {
    const loaded = parseTime(src.libraryLoadedAt);
    if (loaded !== null && src.libraryLoadedAt) {
      out.push({ text: `この端末で候補を読み込んだ日時 ${formatJst(src.libraryLoadedAt)}`, kind: 'time', warn: false });
      // 端末時計が読込時刻（または予備の一覧の取得時刻）より大きく前なら経過を出さず、時計の確認を促す。
      if (nowMs < loaded - CLOCK_SKEW_MS || src.freshness === 'unverified') {
        out.push({ text: '端末の時刻がずれているため、読み込みからの経過時間を確認できません', kind: 'age', warn: true });
      } else {
        out.push({ text: hoursText(loaded, nowMs, '読み込み'), kind: 'age', warn: false });
      }
    }
    out.push({ text: LIBRARY_SOURCE_NOTE, kind: 'note', warn: false, fid: 'library-note' });
    if (src.libraryFailed) {
      out.push({ text: '続きの候補を読み込めませんでした。読み込み済みの候補を表示しています。', kind: 'plain', warn: true });
    }
  } else if (src.kind === 'real' && src.fetchedAt) {
    if (src.preparedAt) out.push({ text: `予備の一覧の作成日時 ${formatJst(src.preparedAt)}`, kind: 'plain', warn: false, fid: 'fallback-prepared' });
    out.push({ text: `予備の一覧の配信情報の取得日時 ${formatJst(src.fetchedAt)}`, kind: 'time', warn: false });
    const t = parseTime(src.fetchedAt);
    // 端末時計が取得時刻より前（unverified）なら経過時間は出さない。
    const age = t !== null && src.freshness !== 'unverified' && nowMs >= t ? hoursText(t, nowMs, '取得') : null;
    const f = freshnessText(src.freshness);
    if (age || f) out.push({ text: [age, f?.text].filter(Boolean).join(' · '), kind: 'age', warn: f?.warn === true });
    out.push({
      text: '現在は長期の候補データベースではなく、予備の一覧から候補を表示しています。配信状況は各配信サービスで確認してください。',
      kind: 'note',
      warn: false,
      fid: 'fallback-note',
    });
  } else {
    out.push({ text: '現在、表示できる有効な候補一覧はありません。', kind: 'plain', warn: false });
  }
  if (src.checkFailed) {
    out.push({ text: '最新の候補を確認できませんでした。保存済みの候補を表示しています。', kind: 'plain', warn: true });
  }
  return out;
}

// ---------- dialog ----------

export interface InfoContext {
  /** 閉じた後にfocusを戻す要素。 */
  readonly opener: HTMLElement;
  /** 開いた時点・ページ表示時点の配信情報。 */
  readonly getSource: () => SourceInfo;
  /** メニューdialogから開いた場合。最初のページの「戻る」はメニューへ戻り、「閉じる」はメニューごと閉じる。 */
  readonly fromSettings?: boolean;
  readonly onCloseAll?: () => void;
  readonly now?: () => number;
}

function externalLink(href: string, label: string): HTMLAnchorElement {
  return h(
    'a',
    { class: 'info-external', href, target: '_blank', rel: 'noopener noreferrer', referrerpolicy: 'no-referrer' },
    label,
    h('span', { class: 'visually-hidden' }, '（外部サイト・新しいタブ）'),
    h('span', { 'aria-hidden': 'true' }, ' ↗'),
  );
}

/** 問い合わせ先への直接リンク（新しいタブ・参照元を送らない）。設定と規約・ポリシーで共通に使う。 */
export function contactLink(className = 'info-external'): HTMLAnchorElement {
  return h(
    'a',
    {
      class: className,
      href: CONTACT_URL,
      target: '_blank',
      rel: 'noopener noreferrer',
      referrerpolicy: 'no-referrer',
      'data-fid': 'contact',
    },
    CONTACT_LABEL,
    h('span', { class: 'visually-hidden' }, '（外部サイト・新しいタブ）'),
    h('span', { 'aria-hidden': 'true' }, ' ↗'),
  );
}

function contactSection(title: string): HTMLElement {
  return section(
    title,
    h('p', {}, '本サービスへのお問い合わせ・不具合のご連絡は、運営者のX（旧Twitter）アカウントへお寄せください。返信や対応はお約束できません。'),
    h('p', { class: 'info-links' }, contactLink()),
  );
}

function section(title: string, ...children: Array<Node | string | null>): HTMLElement {
  return h('section', { class: 'info-section' }, h('h3', {}, title), ...children);
}

function list(...items: string[]): HTMLElement {
  return h('ul', { class: 'info-list' }, ...items.map((t) => h('li', {}, t)));
}

/** 規約・ポリシーの制定日（公開日）。 */
export const POLICY_EFFECTIVE_DATE = '2026-12-20';

/** 利用規約・プライバシーポリシーの最終改定日。 */
export const POLICY_REVISED_DATE = '2026-12-23';

function effectiveDate(revised?: string): HTMLElement {
  return h(
    'p',
    { class: 'policy-date' },
    '制定日: ',
    h('time', { datetime: POLICY_EFFECTIVE_DATE }, formatNoticeDate(POLICY_EFFECTIVE_DATE)),
    ...(revised ? [' / 改定日: ', h('time', { datetime: revised }, formatNoticeDate(revised))] : []),
  );
}

function renderNotices(): HTMLElement[] {
  const items = sortedNotices();
  if (items.length === 0) return [h('p', {}, '現在お知らせはありません。')];
  return [
    h(
      'ol',
      { class: 'notice-list' },
      ...items.map((n) =>
        h(
          'li',
          { class: 'notice' },
          h('p', { class: 'notice-date' }, h('time', { datetime: n.date }, formatNoticeDate(n.date))),
          h('h3', { class: 'notice-title' }, n.title),
          ...n.body.map((p) => h('p', {}, p)),
        ),
      ),
    ),
  ];
}

function renderCredits(src: SourceInfo, nowMs: number): HTMLElement[] {
  const status = h('div', { class: 'source-status', 'data-fid': 'source-status' });
  for (const line of sourceStatusLines(src, nowMs)) {
    const cls = [line.warn ? 'warn' : '', line.kind === 'time' ? 'source-time' : line.kind === 'age' ? 'source-freshness' : line.kind === 'note' ? 'note' : '']
      .filter(Boolean)
      .join(' ');
    status.append(h('p', { ...(cls ? { class: cls } : {}), ...(line.fid ? { 'data-fid': line.fid } : {}) }, line.text));
  }
  return [
    section('現在の候補一覧', status),
    section(
      '情報の提供元',
      h('dl', { class: 'credit-list' },
        h('dt', {}, '配信情報'),
        h('dd', {}, 'JustWatch（TMDB経由）'),
        h('dt', {}, '作品情報・作品画像・評価'),
        h('dd', {}, 'TMDB'),
      ),
      h(
        'p',
        { class: 'tmdb-attribution' },
        h('img', { class: 'tmdb-logo', src: tmdbLogo, alt: 'TMDB', width: 92, height: 12, decoding: 'async' }),
      ),
      h('p', { class: 'tmdb-notice', lang: 'en' }, TMDB_NOTICE),
      h('p', {}, '表示する配信情報は候補です。配信の有無や期間は変わることがあるため、視聴前に各配信サービスで確認してください。'),
      h(
        'p',
        { 'data-fid': 'b-movie-note' },
        '「B級映画」は、TMDB経由のJustWatch日本の配信情報をもとに、対象5社以外の見放題や無料・広告付き配信、レンタル・購入も含めて探します。視聴前に各サービスで料金をご確認ください。',
      ),
      h(
        'p',
        { 'data-fid': 'sole-service-note' },
        '「見放題は◯◯のみ」は、TMDB経由のJustWatch日本の見放題欄に対象5社のうち1社だけ記載されていることを確認できた一部の作品に表示します。独占契約や現在の配信を保証するものではありません。',
      ),
      h('p', { class: 'info-links' }, externalLink(LINKS.tmdb, 'TMDB'), externalLink(LINKS.justwatch, 'JustWatch')),
    ),
    section(
      'YouTube予告編',
      h('p', { 'data-fid': 'youtube-attribution' }, YOUTUBE_ATTRIBUTION),
      h('p', {}, '予告編は、TMDBに公式のYouTube予告編が登録されている一部の作品だけで表示します。本サービスには広告はありませんが、YouTubeの動画に広告が表示される可能性があります。'),
      youtubeLinks(),
    ),
  ];
}

function youtubeLinks(): HTMLElement {
  return h(
    'p',
    { class: 'info-links' },
    externalLink(LINKS.youtubeTerms, 'YouTube利用規約'),
    externalLink(LINKS.googlePrivacy, 'Googleプライバシーポリシー'),
  );
}

function analyticsLinks(): HTMLElement {
  return h(
    'p',
    { class: 'info-links' },
    externalLink(LINKS.googlePrivacy, 'Googleプライバシーポリシー'),
    externalLink(LINKS.googlePartnerSites, 'Googleによるサイト・アプリの情報の利用'),
  );
}

function renderTerms(): HTMLElement[] {
  return [
    effectiveDate(POLICY_REVISED_DATE),
    section(
      '1. 本サービスについて',
      h('p', {}, 'アトミル（以下「本サービス」）は、TMDBの日本向け定額配信情報をもとに、Netflix・Prime Video・U-NEXT・Hulu・ABEMAのうち情報を取得できたサービスのいずれかで配信されている可能性のある作品を候補として表示し、「あとで観る」「スキップ」をこの端末に記録できる非公式・非商用のサービスです。'),
      h('p', { 'data-fid': 'terms-b-movie' }, 'ただし「B級映画」の候補は例外で、TMDBの日本向け配信情報（見放題・無料・広告付き・レンタル・購入）をもとに、上記5社以外のサービスで配信されている作品や、レンタル・購入など追加料金がかかる作品も含めて表示します。'),
      h('p', {}, 'Netflix・Prime Video・U-NEXT・Hulu・ABEMAの各配信サービスや、TMDB、JustWatchとは関係がなく、各社の承認を受けたものではありません。各配信サービスのアカウントやマイリストとは連携しません。'),
    ),
    section(
      '2. 配信情報の扱い',
      h('p', {}, '表示する作品は候補であり、配信の有無・期間・内容は予告なく変わります。視聴前に必ず各配信サービスで確認してください。'),
      h('p', {}, '各配信サービスの全配信作品を網羅するものではなく、独占配信かどうかも判定しません。作品詳細の「配信先を確認」はTMDBの日本の配信先ページを開くだけで、配信を保証するものではありません。'),
      h('p', {}, '本サービスは、情報の正確性・完全性・最新性や、特定の目的への適合を保証しません。'),
      h('p', { 'data-fid': 'terms-youtube' }, '一部の作品では、YouTubeの埋め込みプレーヤーで公式予告編を再生します。予告編の視聴にはYouTube利用規約が適用され、動画の内容・公開状況・広告はYouTubeと各権利者によるもので、本サービスは保証しません。自動再生はメニューの「設定」にある「YouTube予告編の自動再生」で「オフ」にできます。'),
      youtubeLinks(),
    ),
    h(
      'section',
      { class: 'info-section rating-criteria', 'data-fid': 'rating-criteria' },
      h('h3', { class: 'rating-criteria-title' }, '3. 星の評価基準'),
      h(
        'p',
        {},
        '「探す」のカード右上の星は、TMDBから取得した時点のユーザー評価の平均点（10点満点。小数第2位を四捨五入して小数1桁）と投票数をもとにした、アトミル独自の目安です。各配信サービスの評価ではありません。',
      ),
      list(
        '★★★ 金: 投票数30票以上で、平均点8.5以上',
        '★★ 銀: 投票数30票以上で、平均点7.5以上8.5未満',
        '★ 銀: 投票数30票以上で、平均点7.5未満',
        '星なし（評価保留）: 投票数1～29票（点数は問わない）',
        '星なし: 投票数0票、または評価のデータがない',
      ),
      h(
        'p',
        {},
        '投票数が30票未満の作品は、少数の投票で評価が大きく偏ることがあるため星を表示しません。点数と投票数は「あとで観る」の作品詳細で確認でき、30票未満の場合は「評価保留」と表示します。',
      ),
    ),
    section(
      '4. 禁止事項',
      list(
        'プログラム等の自動化された手段で、本サービスから情報を大量に取得すること',
        '本サービスで表示する作品情報・画像等を転載・再配布すること',
        '本サービスの運営やサーバーに過度な負荷をかける行為、妨げる行為',
        '法令や第三者の権利を侵害する行為',
      ),
    ),
    section(
      '5. 記録の管理',
      h('p', {}, 'あなたのリストなどの記録はこの端末のブラウザー内だけに保存されます。ブラウザーのデータ削除等で失われることがあるため、必要に応じてメニューの「データ管理」からバックアップを書き出してください。「みんなのタイムライン」に自動で公開された匿名の記録はこれとは別に扱われ、リストから外したりブラウザーのデータを削除したりしても消えません。'),
      h('p', { 'data-fid': 'terms-timeline' }, '探すで作品を新しく「あとで観る」に保存すると、その作品の作品IDとサーバーの受信時刻が、自動で名前を付けずに「みんなのタイムライン」に公開されます。公開期間に決まった期限はありません。参加・不参加を選ぶ設定はありません。リストから外したり端末の記録を消したりしても、すでに公開された匿名の記録は消えません。詳しくはプライバシーポリシーの「3-4. みんなのタイムライン」に記載しています。'),
    ),
    h(
      'section',
      { class: 'info-section', 'data-fid': 'terms-analytics' },
      h('h3', {}, '5-2. アクセス解析'),
      h('p', {}, '本サービスは、利用者数の推移を知るためだけに、公開サイトのトップページでGoogle LLCの「Google Analytics 4」を使います。日本からのアクセスでは初期設定でオンになり、それ以外の地域や、地域を判定できない場合は、許可したときだけ使います。'),
      h('p', {}, 'オンの間はCookieを使い、ページの表示、滞在時間、ブラウザーや端末の種類、IPアドレスなどを端末からGoogle LLCへ送ります。作品名、スワイプなどの操作の内容、記録は送りません。広告には使いません。'),
      h('p', {}, 'メニューの「設定」にある「アクセス解析（Google Analytics）」で「許可しない」を選ぶと、いつでも停止できます。停止しても、すべての機能を使えます。送る情報の詳細は、プライバシーポリシーの「3-3. アクセス解析（Google Analytics）」に記載しています。'),
      analyticsLinks(),
    ),
    section(
      '6. 提供の変更・中断と免責',
      h('p', {}, '本サービスは現状のまま提供します。予告なく内容の変更・中断・終了をすることがあります。法令で認められる範囲で、本サービスの利用により生じた損害について責任を負いません。'),
    ),
    section(
      '7. 権利',
      h('p', {}, COPYRIGHT),
    ),
    section(
      '8. 規約の変更',
      h('p', {}, '本規約を変更する場合は、アプリ内のお知らせで告知します。'),
    ),
    contactSection('9. お問い合わせ'),
  ];
}

function renderPrivacy(): HTMLElement[] {
  return [
    effectiveDate(POLICY_REVISED_DATE),
    section(
      '1. 端末に保存する情報',
      h('p', {}, '次の情報は、この端末のブラウザー内（IndexedDB）に保存し、本サービスのサーバーへは送りません（探すで新しく「あとで観る」に保存した作品の作品IDを「みんなのタイムライン」へ自動で送ることだけは例外です。3-4を参照）。'),
      list(
        '「あとで観る」「スキップ」の判断と、その日時',
        '種類の絞り込みの選択',
        '候補一覧と、保存した作品の表示用の情報（作品名・画像の場所など）',
      ),
      h('p', {}, 'メニューの「設定」にある表示設定（ボタンを常に表示・ポスターの拡大・YouTube予告編の自動再生）は、この端末のブラウザーのローカルストレージだけに保存し、設定そのものは本サービスのサーバーへ送りません。'),
      h('p', {}, 'ジャンルの選択は保存しません。ログインと端末間の同期はありません。本サービス自体は広告を表示しませんが、YouTubeの予告編には広告が表示される可能性があります（3を参照）。'),
      h('p', {}, '書体のファイルは本サービスと同じサイトから読み込みます。書体について端末に保存する情報はありません。'),
    ),
    section(
      '2. バックアップと削除',
      h('p', {}, 'メニューの「データ管理」から、記録をJSONファイルに書き出す・復元する・スキップを見直す・すべて消去することができます。書き出したファイルは端末に保存され、利用者が管理します。'),
      h('p', {}, 'ブラウザーのサイトデータを削除した場合も、この端末の記録は消えます。'),
    ),
    section(
      '3. 通信について',
      list(
        '候補一覧は、本サービスと同じサイト（同一オリジン）から取得します。過去の候補は、残りが少なくなったときに100件ずつ読み込みます（全件を一度には読み込みません）。',
        '候補を追加するときは、表示中の候補一覧の版と、選択中の種類を送ります。',
        'これらの通信では、通信の仕組み上、IPアドレスやブラウザーの種類などがサーバーやホスティング事業者に届きます。',
        '作品のポスター画像を表示するときは、端末からTMDBの画像配信サーバー（image.tmdb.org）へ直接通信します。',
        '各配信サービスやTMDB、お問い合わせ先のXなど外部サイトへのリンクを押したときだけ、そのサイトへ移動します（参照元のページの情報は送りません）。移動先での情報の扱いは各社の方針に従います。',
        '「あとで観る」の作品詳細の共有ボタンを押すと共有メニューを開きます（この時点では外部と通信しません）。メニューで「LINE」を押したときだけ新しいタブでLINEの共有画面を開き、その作品の共有ページの公開URLだけを渡します。「リンクをコピー」は同じURLを端末のクリップボードにコピーし、「その他」は端末の共有機能に作品名と同じURLを渡します。メニューで「X」（Xでシェア）を押したときだけ、新しいタブでX（旧Twitter）の投稿画面を開き、定型文と作品名（長い場合は短縮）、ハッシュタグ（#アトミルと、作れる場合は作品名から作ったタグ）、その作品の共有ページの公開URL（設定されている場合のみ。https://公開サイト/share/movie/番号 または /share/tv/番号 の形式で、番号はTMDBが公開している作品番号だけ）を渡します。記録や履歴、端末の情報、表示中のページのURLやクエリは渡しません。投稿するかどうかはX上で利用者が決め、自動で投稿することはありません。',
        '共有ページ（/share/…）は、共通の候補一覧にある作品名とポスターだけを表示します。ポスター画像はTMDBの画像配信サーバー（image.tmdb.org）から直接読み込まれ、本サービスは画像を保存・中継しません。作品情報を表示できない時はアトミル共通の画像を使います。',
        '架空デモの表示では、作品情報・画像とも端末内のものだけを使い、通信しません。',
      ),
    ),
    h(
      'section',
      { class: 'info-section', 'data-fid': 'privacy-youtube' },
      h('h3', {}, '3-2. YouTube予告編'),
      h('p', {}, '予告編がある作品では、YouTubeの埋め込みプレーヤーをプライバシー強化モード（youtube-nocookie.com）で読み込み、表示から3秒後に音声なしで再生します。このとき端末からYouTube（Google）へ直接通信し、動画ID、本サービスのサイトのオリジン（https://から始まるサイトのアドレス）、IPアドレス、ブラウザーの種類などが送られます。プライバシー強化モードでも、再生や操作に応じてYouTubeが端末に情報を保存したり、広告を表示したりする可能性があります。送られた情報はGoogleのプライバシーポリシーに従って扱われます。'),
      h('p', {}, '記録・履歴・端末内の設定は送りません。メニューの「設定」にある「YouTube予告編の自動再生」を「オフ」にすると、自動再生のための通信はしません。「Wi-Fi接続時のみ」は、ブラウザーが接続をWi-Fiと判定できた時だけ再生し、判定できない時は再生しません。データセーバーがオンの時は自動再生しません。'),
      youtubeLinks(),
    ),
    h(
      'section',
      { class: 'info-section', 'data-fid': 'privacy-analytics' },
      h('h3', {}, '3-3. アクセス解析（Google Analytics）'),
      h('p', {}, '本サービスの利用者数の推移を知るためだけに、公開サイトのトップページでGoogle LLCの「Google Analytics 4」を使います。使うかどうかは次のように決まります。'),
      list(
        '「許可する」「許可しない」を選んだことがある場合は、その選択に従います。',
        '選んだことがなく、日本からのアクセスと判定した場合は、初期設定でオンになります。',
        '選んだことがなく、日本以外からのアクセスの場合や判定できない場合は、許可したときだけ使います。',
      ),
      h('p', {}, '選んだことがない場合は、ページを開くたびに本サービスと同じサイトへ問い合わせ、ホスティング事業者のCloudflareがアクセス元から判定した国をもとに、日本かどうかだけを受け取ります。本サービスは、この判定のために国やIPアドレスを保存せず、判定結果も端末に保存しません。'),
      h('p', {}, '「許可しない」を選んだ場合や、選択を端末に保存できない場合は、Google Analyticsの読み込みも、Google Analyticsへの通信もしません。使わなくても、すべての機能を使えます。'),
      h('p', {}, 'オンの場合、ページを開いたときの表示1回と、Google Analyticsが標準で自動計測する滞在時間などを、端末からGoogle LLCへ直接送ります。送る情報は次のとおりです。'),
      list(
        'ページを表示したことと、その日時',
        '初めての訪問かどうか、訪問の開始、ページを画面に表示していた時間（滞在時間）',
        '固定のページURL（https://atomiru.pages.dev/）と固定のページ名（アトミル）',
        'Cookieに保存した、ブラウザーを区別するためのランダムな番号と、訪問の回数・開始日時',
        'ブラウザー・OS・端末の種類、画面の大きさ、言語',
        '通信に伴うIPアドレス（Googleがおおよその地域の推定に使います）',
      ),
      h('p', {}, '作品名や記録、絞り込み、スワイプやボタンなどの操作の内容、実際のURLのクエリ、氏名やアカウントなどのIDは、Google Analyticsへ渡しません。参照元のページは空の値を指定し、参照元として扱わない設定にしています。広告向けの機能（Googleシグナル、広告のパーソナライズ、広告用のCookie）は使いません。'),
      h('p', {}, 'オンの間は、Google AnalyticsのCookie（「_ga」と、「_ga_」で始まるもの）をこの端末に最長2年間保存します。「許可する」「許可しない」の選択はブラウザーのローカルストレージに保存し、バックアップには含めません。初期設定でオンになったことは、選択としては保存しません。選んだことがなく、日本からのアクセスと判定できなかった場合は、以前に保存したこれらのCookieを消します。'),
      h('p', {}, 'メニューの「設定」にある「アクセス解析（Google Analytics）」で、いつでも停止・再開できます。「許可しない」を選ぶと、すぐに送信を止めて上記のCookieを消し、読み込み済みの場合はページを再読み込みします。再開するときは「許可する」を選びます。送信済みの情報はGoogleのポリシーに従って扱われます。'),
      analyticsLinks(),
    ),
    h(
      'section',
      { class: 'info-section', 'data-fid': 'privacy-timeline' },
      h('h3', {}, '3-4. みんなのタイムライン（自動・匿名）'),
      h('p', {}, '本サービス（共通の候補を使う公開サイト）では、すべての利用者が自動で匿名のまま参加します。参加・不参加を選ぶ設定や同意の手続きはありません。'),
      h('p', {}, '探すで作品を新しく「あとで観る」に保存できたときだけ、その作品の作品ID（TMDBが公開している番号）を本サービスと同じサイトへ送ります。サーバーは受信した時刻とあわせて記録し、名前を付けずに「みんなのタイムライン」として公開します。公開期間に決まった期限はありません。'),
      h('p', {}, '名前やアカウント、スキップ、この仕組みができる前の保存や過去の履歴、バックアップの復元、削除や取り消しは送りません。架空デモの表示でも送りません。「みんなのタイムライン」の作品ページにある「あとで観るに追加」から保存した作品も、探すでの保存と違ってこの端末内だけに保存し、タイムラインには送りません。Cookieや参照元のページも付けません。端末間の同期はしません。通信の仕組み上、IPアドレスなどはサーバーやホスティング事業者に届きます。送信に失敗しても再送しません。'),
      h('p', {}, '「あとで観る」から外したり端末の記録やサイトデータを消したりしても、すでに公開された匿名の記録は削除されません。公開されたくない作品は「あとで観る」に保存しないでください。'),
    ),
    section(
      '4. 本ポリシーの変更',
      h('p', {}, '本ポリシーを変更する場合は、アプリ内のお知らせで告知します。'),
    ),
    contactSection('5. お問い合わせ'),
  ];
}

/** 案内dialogを開く。返り値は開いたdialog。 */
export function openInfo(ctx: InfoContext, first: InfoPage): HTMLDialogElement {
  const now = ctx.now ?? (() => Date.now());
  const stack: InfoPage[] = [first];
  const dialog = h('dialog', { class: 'settings info', 'aria-labelledby': 'info-title', 'data-page': first });
  const backBtn = h('button', { type: 'button', class: 'btn info-back', 'data-fid': 'info-back' });
  const closeBtn = h('button', { type: 'button', class: 'btn', 'data-fid': 'info-close' }, '閉じる');
  const title = h('h2', { id: 'info-title', tabindex: -1 });
  const body = h('div', { class: 'info-body' });
  const pageNav = h('nav', { class: 'info-nav', 'aria-label': 'その他の案内' });
  let closeAll = false;

  const show = (): void => {
    const page = stack[stack.length - 1] ?? 'notices';
    dialog.dataset['page'] = page;
    title.textContent = INFO_PAGE_TITLES[page];
    const canBack = stack.length > 1 || ctx.fromSettings === true;
    backBtn.hidden = !canBack;
    backBtn.textContent = stack.length > 1 ? `← ${INFO_PAGE_TITLES[stack[stack.length - 2]!]}に戻る` : '← メニューに戻る';
    const content =
      page === 'about'
        ? renderAbout()
        : page === 'notices'
          ? renderNotices()
          : page === 'credits'
            ? renderCredits(ctx.getSource(), now())
            : page === 'terms'
              ? renderTerms()
              : renderPrivacy();
    body.replaceChildren(...content);
    pageNav.replaceChildren(
      h('h3', { class: 'visually-hidden' }, 'その他の案内'),
      h(
        'ul',
        {},
        ...PAGE_ORDER.filter((p) => p !== page).map((p) =>
          h('li', {}, h('button', { type: 'button', class: 'link-button', 'data-page-link': p, onclick: () => go(p) }, INFO_PAGE_TITLES[p])),
        ),
      ),
    );
    dialog.scrollTop = 0;
    title.focus();
  };

  const go = (p: InfoPage): void => {
    stack.push(p);
    show();
  };

  const back = (): void => {
    if (stack.length > 1) {
      stack.pop();
      show();
      return;
    }
    dialog.close();
  };

  backBtn.addEventListener('click', back);
  closeBtn.addEventListener('click', () => {
    closeAll = ctx.fromSettings === true;
    dialog.close();
  });
  // Escape: ページ履歴があれば1つ戻り、無ければ閉じる（メニューから開いた場合はメニューへ戻る）。
  dialog.addEventListener('cancel', (e) => {
    if (stack.length > 1) {
      e.preventDefault();
      back();
    }
  });
  dialog.addEventListener('close', () => {
    dialog.remove();
    if (closeAll && ctx.onCloseAll) ctx.onCloseAll();
    else ctx.opener.focus();
  });

  dialog.append(
    h('div', { class: 'dialog-head info-head' }, backBtn, closeBtn),
    title,
    body,
    pageNav,
    h('p', { class: 'copyright' }, COPYRIGHT),
  );
  document.body.append(dialog);
  dialog.showModal();
  show();
  return dialog;
}
