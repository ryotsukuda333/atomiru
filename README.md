# アトミル

日本の Netflix・Prime Video・U-NEXT・Hulu・ABEMA のいずれかで観られるかもしれない作品をカードで表示し、右へスワイプで「あとで観る」、左でスキップする Web アプリです。

> **非公式・非商用**のプロジェクトです。Netflix・Prime Video・U-NEXT・Hulu・ABEMA の各配信サービス、TMDB・JustWatch・X とは関係がなく、各社の承認・提携・推奨を受けていません。配信状況は保証しません。

### 対象の配信サービス

- 候補は、TMDB の日本向け定額配信（flatrate）情報で Netflix・Prime Video・U-NEXT・Hulu・ABEMA のうち **JP のプロバイダ ID を取得できたサービスのいずれか** に載っている作品です。全配信作品の網羅や独占配信の判定ではありません。
- 作品詳細の各社の検索ボタンは作品名で検索するだけで、そのサービスで配信されていることを保証しません。
- 公開中の旧版の候補一覧は、その有効期限まで Netflix 単社のままです。次の版の初回生成から複数サービスの候補になります。
- 対象サービスは、TMDB の JP プロバイダ一覧で ID を取得できたかどうかで版ごとに変わることがあります（取得できなかったサービスはその版の候補に含まれません）。

## 使い方

- **探す**　カードを右へスワイプすると「あとで観る」に追加し、左へスワイプするとスキップします。下のボタンや、カードにフォーカスした状態での左右キーでも操作できます。
- **絞り込み**　すべて / 映画 / ドラマ / アニメ とジャンルを組み合わせられます。日本のアニメ映画は映画とアニメの両方に含まれます。
- **あとで観る**　保存作品を見返したり、「ランダムで選ぶ」で裏向きのカードを左右に送り、上にスワイプしてめくったりできます。表をタップすると詳細を開きます。「Xでシェア」は投稿の下書きを開きます。
- **設定・データ管理**: JSON 書き出し、復元（マージ / 全置換）、スキップの見直し、全消去。
- **YouTube予告編の自動再生**　右上のメニューで「オン」（既定・`always`）/「Wi-Fi接続時のみ」（`wifi`）/「オフ」（`off`）を選べます。予告編がある作品は表示から3秒後に音声なしで再生し、そのとき YouTube（プライバシー強化モード）へ通信します。`wifi` は Network Information API の `connection.type === 'wifi'` と判定できたときだけ再生し、判定できないときは再生しません（`effectiveType` は使いません）。`saveData` が `true` のときはどのモードでも自動再生しません。設定はポスターの拡大設定とは独立で、変更時に `document` へ `atomiru-trailer-mode` の CustomEvent（`detail.mode`）を通知します。
- 記録はブラウザーの IndexedDB にだけ保存します（ログイン・同期なし）。メニューの表示設定（ボタン常時表示・ポスター拡大・予告編の自動再生）は localStorage に保存し、保存できない環境ではそのページ内だけ有効です。

## 開発・テスト

Node.js 24 を推奨します（`package.json` の `engines` も参照）。

```sh
npm ci --ignore-scripts
npm run dev          # http://127.0.0.1:5173
npm run typecheck
npm test -- --run
npm run build        # dist/ へ出力
npm run test:e2e     # Playwright（ブラウザーは各自で用意）
```

## デモと本番

| モード | ビルド | データ | DB名（IndexedDB） |
| --- | --- | --- | --- |
| 架空デモ（既定） | `npm run build` | 端末内で生成する架空データ。通信なし | `miru-swipe` |
| 本番（共通キャッシュ） | `VITE_CATALOG_MODE=shared npm run build` | 同一オリジンの `/api/catalog` | `miru-swipe-shared` |

- `VITE_CATALOG_MODE` は完全一致の `shared` だけが有効です。それ以外は架空デモになります。
- 2つの DB は別で、架空データと本番の記録は混ざりません。
- 起動時に共通カタログを確認します。選んだ種類（とジャンル）に合う残りが20作品以下になると、上限内で候補の自動補充を依頼します。ジャンルは種類に合うものだけを選べます。ブラウザーはTMDBの作品情報APIを直接呼びません。
- 本番では、その日の通常枠に余りがあれば Cron（後述）も共通カタログへ補充します。

## 規約・帰属

- 作品データとポスター画像は [TMDB](https://www.themoviedb.org/) の API を利用しています。アプリ内に TMDB のロゴと次の英語の免責文を表示します。
  > This product uses the TMDB API but is not endorsed or certified by TMDB.
- 配信情報は TMDB 経由の [JustWatch](https://www.justwatch.com/) のデータです。JustWatch の帰属もアプリ内に表示します。
- ポスター画像は TMDB の画像配信サーバーから直接読み込み、本サービスでは保存・中継しません。
- 予告編は TMDB に登録された公式の YouTube 予告編を、YouTube の埋め込みプレーヤー（プライバシー強化モード）で再生します。再生時は端末から YouTube（Google）へ動画 ID・サイトのオリジン・IP アドレス等が送られ、YouTube 側で広告が表示される可能性があります。アプリ内の配信情報・クレジット、利用規約、プライバシーポリシーに帰属と [YouTube 利用規約](https://www.youtube.com/t/terms)・[Google プライバシーポリシー](https://policies.google.com/privacy) へのリンクを表示します。アトミル自体は広告を表示しません。
- 運用前に TMDB・JustWatch・YouTube の最新の利用規約と帰属要件を確認してください。

## 作品別 X リンク

- 「Xでシェア」は X の投稿画面を開き、定型文・作品名・ハッシュタグと、作品別共有ページ `/share/movie/{id}` または `/share/tv/{id}` の URL を渡します。
- 共有ページの URL は、ビルド時に `VITE_PUBLIC_SITE_URL`（https の origin のみ）を設定した場合だけ付きます。未設定なら URL なしで投稿画面を開きます。
- 共有ページは作品名とポスターだけを表示します。作品が見つからない・期限切れ・KV 障害・画像なしのときは、アトミル共通の共有画像にフォールバックします。

## フォント・第三者の権利

- 同梱フォント（`public/fonts/`）は SIL Open Font License 1.1 で、各ディレクトリに `OFL.txt` を置いています。
- [LICENSE](LICENSE) の対象はMITライセンスの自作コードです。TMDB・JustWatch・各配信サービスなどの第三者のデータ、ロゴ、ポスター、画像、フォントは対象外で、それぞれの権利者の条件に従います。

## Cloudflare への配備

本番は **Cloudflare Pages（project `atomiru`、本番ブランチ `main`、`https://atomiru.pages.dev`）+ 非公開 Worker（名前 `atomiru`）** で動かします。

- Pages（`pages/`）: `dist/` の静的ファイルを配信します。`/api/*` と `/share/*` だけ Pages Functions（`pages/functions/api/[[path]].js`・`pages/functions/share/[[path]].js`）が Service Binding `ATOMIRU` で元の Request をそのまま Worker へ渡します。同一オリジンのままで、それ以外のパスは静的配信のみです。
- Worker（`wrangler.jsonc`）: `/api/*`・`/share/*` を処理し、KV（`CATALOG_KV`）と Durable Object（`CATALOG_COORDINATOR`）を使います。`workers_dev: false`・`preview_urls: false` で Worker 単体の公開 URL は持ちません。静的ファイル（assets）は持ちません。

### GitHub Actions（`.github/workflows/deploy.yml`）

`main` への push と手動実行で動きます。毎回、`npm ci`・型チェック・単体テスト・`VITE_CATALOG_MODE=shared` のビルドを行います。配備は **`main` で、かつ `vars.DEPLOY_ENABLED` が `true` のときだけ** です。未設定なら CI だけで成功します。

| 種類 | 名前 | 内容 |
| --- | --- | --- |
| Variable | `DEPLOY_ENABLED` | `true` のときだけ配備 |
| Variable | `VITE_PUBLIC_SITE_URL` | 公開 URL。配備時は必須で、Pages project 名と一致する `https://atomiru.pages.dev` 以外は CI が拒否 |
| Variable | `CATALOG_KV_ID` | KV namespace ID（32桁の16進数）。CI で `wrangler.jsonc` の `UNSET_KV_NAMESPACE_ID` を置き換える |
| Variable | `ENABLE_UPSTREAM` | `true` のときだけ上流取得を有効化。それ以外・未設定は `false` |
| Secret | `CLOUDFLARE_API_TOKEN` | 権限は「Workers スクリプトの編集」「Cloudflare Pages の編集」「アカウント設定の読み取り」の API トークン（配備ステップだけで使用）。既存 KV は `CATALOG_KV_ID` の ID でバインドするだけなので、KV の編集権限は付けていません |
| Secret | `CLOUDFLARE_ACCOUNT_ID` | Cloudflare のアカウント ID（配備ステップだけで使用） |

`TMDB_API_TOKEN` は GitHub に置きません。管理者が Cloudflare の Worker Secret として設定します。

配備は Worker → Pages の順で、Worker が失敗すると Pages は配備しません。Pages 配備前に CI がルートの `dist/` を `pages/dist/` へコピーし、`pages/` を作業ディレクトリにして `wrangler pages deploy` を実行します。その前に、Functions・Service Binding・Worker の非公開設定が揃っていること、`pages/dist` に `_worker.js`・`_routes.json` が無いことを確認し、静的ファイルだけの誤配備を防ぎます。

### 手順

1. Cloudflare で KV namespace を作り、ID を `CATALOG_KV_ID` に設定します。Pages project `atomiru`（本番ブランチ `main`）を Direct Upload で作ります。
2. 上記の Variables・Secrets を設定します（`VITE_PUBLIC_SITE_URL=https://atomiru.pages.dev`、`ENABLE_UPSTREAM` は未設定のまま）。
3. `DEPLOY_ENABLED=true` にして `main` へ push するか手動実行し、Worker と Pages を初回配備します（上流取得は無効）。
4. 配備済みの Worker `atomiru` に、管理者が Cloudflare 上で Secret `TMDB_API_TOKEN` を設定します。
5. 最後に `ENABLE_UPSTREAM=true` にして再配備すると、上流 API が有効になります。

### 上限

- カタログ: 最大 1,000 件・1 MiB（初回は 200 件まで）。取得後 24 時間を新鮮、72 時間で期限切れとします。
- 上流 API: 通常取得・手動の追加・Cron の追加を合わせて1日最大18回（JST 日付で集計）。別途検証を有効にした場合も合計最大98回、1応答 1 MiB・10 秒まで。
- Cron: トリガーは1つ（UTC 毎時35分 = JST 毎時35分）。`ENABLE_UPSTREAM` が `true` でなければ何もしません。有効時は固定 Durable Object の内部専用ルートへ1回だけ依頼し、次の条件をすべて満たすときに限り、最新版（DO か KV の新しい方）へ「すべて」の追加を1回（最大3回の Discover）行い共通カタログに追記します。
  - 有効なカタログがあり、今日（JST）中に期限切れにならない
  - 通常ジョブが実行中でなく、429 による待機期間（Retry-After）中でない
  - 通常枠に余りがある。JST 22時より前は手動の追加用に3回分を残し、22時台・23時台は残りが1〜2回でも使い切る
- 「見放題は◯◯のみ」と公式予告編の照会（合算）: 通常18回の内数として、毎時 Cron の追加だけが1日（JST）最大3回を作品別の照会に振り替えます。1回の照会は作品詳細に `append_to_response=watch/providers,videos` を付けた1リクエストで、単社判定（`soleJpService`）と公式 YouTube 予告編（`youtubeTrailerId`、日本語優先）を独立に得ます。予告編のために回数は増えず、どちらか一方が得られなくても他方は保存します。対象の Cron は Discover を2回にし、追加に成功して新しく加わった先頭1作品に限り3回目で照会します（1回の Cron の上流は最大3回のまま）。予約は Discover と同じ（最短間隔・日跨ぎ・期限当日・429 の共有待機・手動用の取り置き・上流有効を守り、失敗も回数に含める）。日本の見放題欄の全 ID（他社・名称不明も含む）がちょうど1つで、名称がその1社の許可名と完全一致し、カタログのその種別の provider ID にも含まれるときだけ、その作品に `soleJpService` を付けます。空・不明・複数・失敗・不整合は省略し、照会が失敗・429 でも追加した作品はそのまま保存します。3回を使い切った後の Cron は Discover 3回に戻り、手動の追加・閲覧では照会しません。以前の作品は判定し直しません。
- 期限当日の温存: 最新版が次の JST 午前0時より前に期限切れになる日は、手動の追加（通常・ジャンル）も上流を呼ばず 429（`catalog_expiring`、Retry-After は期限までの秒数）を返し、期限後の初回取得（通常15回＋再試行3回＝最大18回）に当日の枠を残します。追加の途中で JST 日付を跨いだ場合も、各 Discover の予約時点で同じ判定をします。古い版を持つクライアントへの最新版の返却は続け、既存のカタログは期限まで閲覧できます。
- KV の有効版が無い（未作成・期限切れ）と確認でき、DO の版も期限切れのときだけ、Cron が検証なしの初回取得を登録します。KV の読取りに失敗したときや有効版があるときは新しいバッチを作りません。Cron から検証枠は使いません。Cron の内部ルートは外部から呼べません。
- Cloudflare のプラン上限（リクエスト数、KV の読み書き、Durable Object など）は利用プランを確認してください。

## 本番配備前の確認事項

- [ ] TMDB・JustWatch の利用規約と帰属表示の要件を満たしている
- [ ] 非公式・非商用の表記と免責文がアプリ内に出ている
- [x] 自作コードは ryotsukuda333 名義の MIT ライセンス
- [ ] 実カタログ・個人メモ・ID 対応表・秘密情報がリポジトリに含まれていない（`.gitignore` 参照）
- [ ] `VITE_PUBLIC_SITE_URL` と `CATALOG_KV_ID` が正しい
- [ ] `TMDB_API_TOKEN` を Worker Secret に設定してから `ENABLE_UPSTREAM=true` にした
- [ ] 共有ページ（`/share/...`）と X の投稿画面を実機で確認した
- [ ] YouTube 予告編の自動再生設定（オン / Wi-Fi接続時のみ / オフ）とポリシーの外部送信の記載を実機で確認した
