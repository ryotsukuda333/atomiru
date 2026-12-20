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
| 本番（共通キャッシュ） | `VITE_CATALOG_MODE=shared npm run build` | 同一オリジンの `/api/library` と `/api/catalog` | `miru-swipe-shared` |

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

### 作品の蓄積と読み込み

- Cloudflare の SQLite Durable Object に作品を1件ずつ記録します。同じ作品を再び取得したときは情報を更新します。映画とテレビの ID は別々に扱います。画像や動画のファイルは保存しません。
- スマホは `GET /api/library?start=...` で最初に最大100件を受け取ります。候補が残り20件以下になると、同じ開始点と `before=nextBeforeの値` で最大500件ずつ補充します。各ページの上限は1 MiBです。読み込んだ候補は画面を開いている間に使い回し、保存やスキップの履歴は端末で照合します。
- 各作品には初回登録時にランダムな並び順を割り当て、索引を使って一周します。端末が32通りから開始点を選び、受け取った候補をシャッフルします。同じ開始点と続き位置の公開データは Cloudflare の各拠点で最長5分間共有します。毎回全件を並べ替える処理と、同じページの読み直しを減らすためです。
- 作品DBには、以前日本で配信されていた作品も含みます。現在の配信状況は各サービスで確認してください。[TMDB の利用条件](https://www.themoviedb.org/api-terms-of-use)を踏まえ、最後に情報を取得してから150日を過ぎた作品は候補から外し、順次削除します。一覧を見返すだけでは期限は延びません。端末にある保存やスキップの判断は残ります。
- 既存の `/api/catalog` は障害時などに使う短期の一覧です。最大1,000件・1 MiBで、初回は200件までです。取得後24時間を新鮮、72時間で期限切れとします。短期の一覧が満杯でも、5分ごとの処理は前回の続きから先のページを調べ、作品DBに追加します。
- 作品DBには1,000件の制限を設けていません。追加できる数は、配信サービスの対象作品数、同じ作品の再登場、更新期限、[SQLite の使用量](https://developers.cloudflare.com/durable-objects/platform/pricing/)に左右されます。端末の保存とスキップは合わせて2万件までです。

### 通信の上限

- Cloudflare Cron が5分ごとに同じ Durable Object を呼び、毎回、作品の検索と詳細の確認を順に行います。`ENABLE_UPSTREAM` が `true` のときだけ動作します。取得済みのページは飛ばし、映画とテレビを優先します。末尾に達したら残りの検索条件に進み、すべて終了すると次の初回取得まで自動検索を休みます。
- 自動検索は1回最大2ページ、1日288回で最大576ページです。初回取得の最大18回とオンデマンドの最大6回を合わせ、通常取得は全ユーザー合計で日本時間の1日600回までです。作品詳細の確認は毎回最大4件、1日1,000回までで、通常運用の合計は最大1,600回です。失敗も送信前に数えます。明示的に有効にした検証ジョブだけ別途80回まで使えます。
- 1ページ20件なら自動検索で1日に届くのは最大11,520件です。以前取得した作品、条件が重なる作品、表示に必要な情報がない作品などを除くため、DBの純増はこれより少なくなります。検索での新規追加は毎回DBへ保存します。短期一覧にも追加するのは毎時35分です。
- [Durable Objects の無料枠](https://developers.cloudflare.com/durable-objects/platform/pricing/)は1日10万行の書き込みまでです。Miniflare の SQLite で初期368件、毎ページ20件すべて新規、詳細1,000件の模擬データを使って1日分を計測しました。従来の3ページ取得を毎回行う案は約11.6万行、2ページにした案は約8万行でした。索引や確認待ちの記録も書き込みに含みます。これは定期処理の試算で、アカウント全体の利用量はほかのアプリやアクセス状況でも変わります。
- 最後に取得してから120日以上150日未満の作品を古い順に、各回最大2件、1日最大500件まで再取得します。これは日本時間の1日1,000回の詳細枠に含まれます。使わなかった分は未確認の作品に回します。有効な短期一覧がある間だけ実行し、配信終了後も作品の詳細を正常に取得できれば情報を置き換えます。失敗では期限を延ばしません。通常の失敗は同じ取得分につき2回までで、429では共通の待機時間を設けます。
- 作品詳細に `append_to_response=watch/providers,videos` を指定して、日本の見放題サービスと公式の YouTube 予告編を1回で調べます。配信先だけを同じ作品数で調べる場合と比べて予告編のために回数は増えず、両方を1作品1回で取得できます。見放題の提供元が1社と確認でき、そのIDと名称が対象のサービスに一致する場合だけタグを表示します。予告編は日本語を優先します。片方しか取れない場合もその情報を使います。
- 確認結果が空でも同じカタログの有効期間中は繰り返し問い合わせません。429 は全経路で待機し、それ以外の照会失敗は同じ作品で2回までです。確認対象がなくなると作品詳細への通信は止まります。新たに追加された作品は次の確認対象です。
- 詳細の変更は4件分をまとめて KV に最大1回書き込みます。確認だけでカタログの期限は延ばしません。1日1,000回は確認できる回数です。登録作品数はこの回数とは別に数えます。
- 閲覧やスワイプごとに作品詳細を取得することはありません。画像や YouTube の通信は別に発生します。動画の右上側にあるカードの「×」で閉じられます。再生バーは無効にしていますが、YouTube のロゴやタイトルなどが表示されることがあります。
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
