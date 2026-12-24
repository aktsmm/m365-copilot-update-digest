# Microsoft Copilot Update Digest

**公開サイト（GitHub Pages）: https://aktsmm.github.io/m365-copilot-update-digest/**

Microsoft 365 Copilot、Copilot Studio、Agent Builder の公開アップデートを継続的に収集し、日次 JSON、日次 Markdown、記事 draft、X 投稿 draft、GitHub Pages 向けの静的サイトを生成するリポジトリです。

現在は次の 5 系統を収集対象にし、更新に日本語要約・解説スライド（想定問答つき）を付けて公開しています。全体の自動運用は「[自動運用の全体像](#自動運用の全体像)」を参照してください。

- Microsoft 365 Copilot release notes (Microsoft Learn)
- What's new in Copilot Studio (Microsoft Learn)
- Microsoft 365 Copilot Blog (Tech Community RSS)
- Copilot Studio Blog (Tech Community RSS)
- Microsoft 365 Roadmap（Microsoft Release Communications MCP）

## できること

- トップに、期間（開始・終了・過去30日/7日）、重要度、全文検索、種類、カテゴリを 1 つのコンパクトなパネルにまとめ、結果をその場で絞り込む。絞り込み条件は URL に保存され（共有できる）、「条件クリア」で初期状態に戻せる。各カードは通し番号つきで、タイトルから原文へ移動できる（`public/assets/explorer.js`）
- 各カードのチェックで出力対象を選び、表示中の更新を JSON / PDF（まとめ）/ PPTX で保存できる。スライドがない更新は、要約だけの「簡易版」ページとして入るので、件数は JSON・PDF・PPTX で常に一致する（スライドができると自動で置き換わる）。まとめた PDF / PPTX は、表紙・目次・種類ごとのセクション（区切りページ、同じ種類は新しい順）・裏表紙の構成で、PDF にはしおり（各更新へ移動）も付く。300 枚を超えると警告し、上限は 1000 枚。最新の 1 件はパスワード不要のサンプル PDF（「サンプル PDF」リンク）
- 「新規」は発行日基準の過去1日 / 過去7日の件数（以前は最後の収集 run だけの件数で、多くの場合 0 になっていた）
- カテゴリ（Copilot Chat・検索 / Copilot Studio / エージェント・拡張 / Work IQ / Teams / Outlook / Office アプリ / SharePoint / セキュリティ / 管理 / Viva / Dynamics 365 / Edge・Windows など 14 種、1 件が複数に属する）と重要度（重要 / 注目 / 通常）、種類（プレビュー / 提供開始 / 展開中 / 開発中 / 廃止・終了 / アップデート、色分け）で絞り込む（`config/categories.json`）
- 直近 3 か月の更新を（重要度は問わず、重要なものから順に）、1 更新 1 枚の解説スライド（種類別パネル・Before/After・用語解説・根拠付き関連リンク）にする。gh-aw が Microsoft Learn の実ページを取得して作り、検証・描画確認を通ったものだけ自動マージして公開する。JSON は公開、PDF はパスワード保護（[docs/slide-schema.md](docs/slide-schema.md)）
- スライドには、発表者向けの**想定問答**（任意項目 `qa`）を持てる。PPTX のスライドノートにだけ出力し、スライド本体には描画しない。既存スライドへは `slide-qa` が毎日少しずつ追加する
- 静的 JSON API を公開する（[docs/api.md](docs/api.md)）。想定問答は `api/v1/qa.json` と各更新の `qa` から取得できる
- ソース別の取得状態（complete / empty / partial / failed）を記録し、欠けがあるときはサイトに明示する
- gh-aw（GitHub Agentic Workflow）で、重要・注目の更新に日本語の見出し・要約・対象読者・対応をつけ、PR 経由で自動マージする（`.github/workflows/summarize.md`、出力は `data/summaries/{key}.json`）。中身のない定型文の要約は検証で弾く

- 公開ソースからアップデートを取得して日次 JSON に保存する
- 日次 Markdown を生成する
- 日次イベントから記事 draft と X 投稿 draft を生成する
- GitHub Pages 向けにトップ、日次、週次、検索、About を含む静的サイトを生成する
- トップと検索ページの検索結果から、原文・関連ドキュメント・日次ページの該当箇所を直接開く
- JSON と Markdown の raw データをサイトから参照できるようにする
- pin / hide の最小 override を JSON 設定で持つ

## セットアップ

前提:

- Node.js 22 以上
- npm

インストール:

```bash
npm install
```

## ローカル実行

収集:

```bash
npm run collect
```

サイト生成:

```bash
npm run build:pages
```

記事 draft / 投稿 draft 生成:

```bash
npm run generate:drafts
```

自動化 workflow の静的ガード:

```bash
npm run validate:workflows
```

GitHub 上でも workflow / validator 変更時に **Validate automation workflows** が同じガードを実行します。

リンク収集と検索導線の回帰テスト:

```bash
npm test
```

## 原文と関連ドキュメント

検索結果には「原文を開く」「日次の該当箇所を見る」と、確認済みの関連ドキュメントを最大3件表示します。外部ページは別タブで開きます。日次ページでは対象の更新カードへ移動し、枠を強調します。日本語・英語、トップ内検索・検索ページで共通の動作です。

関連資料は次の順で補完します。

1. 更新項目・RSS 本文に明記された Microsoft Learn のリンク
2. リンクがない場合、Microsoft 公式原文の本文内リンク（再帰クロールなし）
3. まだ関連資料がない項目について、通常の収集処理が公式 MCP クライアント SDK で Learn MCP の検索・本文取得を行う

この通常補完は公開・認証不要の `https://learn.microsoft.com/api/mcp` に接続するため、GitHub の Copilot cloud agent 用 MCP 設定やブラウザーサインインを待ちません。初期化後にツール一覧を取得し、検索と本文取得のみを使います。製品・プラットフォーム・機能語を保守的に照合し、別の製品、特定ベンダー向けの手順、原文そのものの重複は採用しません。自動で照合できない資料は、根拠を記録した個別確認で補います。

**本文の書き換え中に付いた一時的な保留は、自動で外れます。** Copilot が作業中に PR 本文を書き換え、出所マーカー（`Generated from data/events/….json`）が一時的に無くなると、自動マージが `needs-human-review` を付けて止めます。整形がマーカーを戻したあともラベルが残り、永久にマージされませんでした（PR #1457）。`reconcile-generated-prs.yml` の「Release transient human-review holds」が、止めた理由が「マーカー欠落」だけで、ラベルを付けたのが `github-actions[bot]` のときに限り、ラベルを外して自動マージを続けます。許可外ファイルや題名の不一致で止めたもの、人が付けたラベルは外しません。ラベルを外したら、その PR について `auto-merge-generated-pr.yml`（手動実行で `pr_number` を受け付けます）を起動し、ドラフト解除から自動マージまでを続けます。また、滞った生成 PR の自動マージは、同じ名前の検査が複数あるときは最新の結果だけを見ます（古い実行が同じ PR の新しい実行で取り消されても、それだけではマージが止まりません）。

**依頼の一覧は、担当エージェントの作業中に書き換わりません。** `author-automation-pr.yml` は収集のたびに自動化 Issue を更新しますが、Copilot が担当に付いた Issue の本文（調査候補の一覧）は上書きしません。作業中に一覧が差し替わると、依頼どおりに調べた PR が「別の候補を調べている」ように見えるためです。作業が終わって Issue が閉じたあとの収集で、新しい一覧の Issue が作られます。

**依頼された候補は必ず調べ直されます。** 自動化 Issue が調査を依頼した候補（最大 6 件）と別の候補をエージェントが調べて PR を出しても、`validate-generated-pr.yml` の「Resolve the document candidates requested by the automation issue」が、PR に紐づく Issue の候補一覧と `config/related-documents.json` を照合し、未調査の依頼分を Learn MCP で調べてブランチへ反映します（`scripts/resolve-requested-candidates.mjs`）。調べ直しても完了しない場合は、検証を**成功にせず失敗**させ、自動マージしません。対象は、依頼された更新が Learn MCP のエラーで終わった、イベントデータに無い、紐づく Issue を読めない、Copilot の PR が Issue に紐づいていない、のいずれかです（終了コード 1）。

**`pull_request_target` の許可が必要です。** GitHub は 2026-12-02 から、公開リポジトリで `pull_request_target` を既定でブロックしています。許可がないと `validate-generated-pr.yml` / `request-copilot-review.yml` / `redeploy-pages-after-generated-pr-merge.yml` は、ジョブが作られずログも残らない `startup_failure` になり、Copilot の PR が検証されず自動マージされません（「workflow file issue」と表示されますが YAML の問題ではありません）。許可はリポジトリの Actions ポリシー `config/actions-policy.json` で行い、設定し直すときは `gh api -X POST repos/<owner>/<repo>/actions/policies -H "X-GitHub-Api-Version: 2026-03-10" --input config/actions-policy.json` を実行します。`pull_request_target` を使うワークフローを増やしたら、同じファイルの `include` に追加します（`tests/actions-policy.test.mjs` が食い違いを検出します）。`npm run health`（「Pipeline status」Issue）は、直近 72 時間の `startup_failure` があれば先頭に出します。

**自動再生成は 3 回までで、直せた場合は失敗にしません。** `validate-generated-pr.yml` の「Auto-fix canonical generated outputs」は、PR ブランチと正規の生成物が食い違うと再生成してコミットし、再検証に回します。押した実行は、次の検証が `concurrency` でキャンセルするまで待つため、直せた場合は赤い「失敗」になりません（次の検証が始まらなければ失敗のままです）。`generatedAt` などの時刻だけの差分は、押さずに捨てます。また、収集は「変化なし」をキーの順序を無視して判定します（`hasSameEventContent`）。関連ドキュメントを足した PR で 2 回目の再生成に必ず差分が出ていたためです。再生成のたびに内容が変わり続ける（機械翻訳の揺れなど）と無限に繰り返して失敗の通知が溢れるため、PR のベース以降の `chore: regenerate canonical digest outputs` が 3 件に達したら、それ以上プッシュせず「do not converge」で失敗して止めます(`tests/autofix-loop-cap.test.mjs`)。機械翻訳は呼ぶたびに訳文が変わるため、元文が抜粋の切り方や先頭文の有無だけで違う場合（`isSameSourceText`）は、キャッシュ済みの日本語訳を再利用して再翻訳しません。

M365 / Copilot Studio の主資料は **Microsoft Learn MCP で確認する対象製品の Microsoft 公式ドキュメント**です。GitHub Copilot は調査を実行するエージェントであって、GitHub の製品資料を M365 の主資料にするという意味ではありません。GitHub 連携など更新との関係が確認できる場合は、`docs.github.com` の公式資料も根拠付きの補足として採用できます。表示は Microsoft の主資料を先に並べます。GitHub 資料しかない項目は、Microsoft 主資料の MCP 調査候補として残します。

一覧型の release notes / what's new / Roadmap ページは、**その更新自体が載っていると確認できたときだけ**資料にします。確認できる手がかりは 2 つです。(1) ページがその更新の Roadmap ID（`roadmap?id=…`）を一覧している（Business Central の update 29.0 など）、(2) 25 文字以上・4 語以上の具体的な機能名が、そのままページに書かれている（Microsoft 365 Copilot の release notes など）。製品名・タイトル・要約の検索で見つからないときの 2 段目の探索で（検索は同じページを断片ごとに返すので、先頭の断片に無くても後ろの断片を見ます）、どちらも機能名と ID だけで再検索し、別の更新の資料を拾うことはしません（`scripts/lib/learn-mcp.mjs` の `findByRoadmapId` / `findByExactTitle`）。Tech Community の公開ページデータも記事 ID を照合し、該当記事の本文だけを使います。原文と同じ文書、重複、非公式ホスト、不正な URL は除外します。資料が見つからない場合は関連資料欄を省略し、原文・日次リンクは維持します。資料の存在は、その機能の GA やすべての環境での提供を保証するものではありません。

**関連ドキュメントは日本語版を優先**します。`ja-jp` 版を実際に取得して文書の本文・見出しを確認し、英語へリダイレクトされただけの場合は日本語版ありと扱いません。日本語版が確認できないときは元の確認済み文書を残します。既存の英語資料も補完バッチの対象となり、日本語確認後は `localePreference: "ja-jp"` を記録して繰り返し照会を防ぎます。原文リンクそのものは元ソースの URL を維持します。

`config/related-documents.json` はイベント ID をキーに、入力 fingerprint、確認日時、`verified` / `not-found` / `error`、文書一覧と出典を保持します。MCP 補完は `mcpStatus` と本文との対応根拠 `evidence` も保存します。MCP が使えず既知の公式ページを直接確認した資料は `provenance: "reference"` と根拠を保存し、MCP 利用済みとは扱いません。確認済み結果は再利用し、MCP の未発見は、続くほど間隔を延ばして再調査します（7日 → 30日 → 90日。毎週全件を調べ直すと調査待ちが処理数を超えて減らないため）。エラーは1日後に再調査します。障害時も確認済み資料を維持します。通常収集の本文リンク補完は最大12項目・24ページ取得、MCP 補完は最大6項目・各3候補の本文照合に制限します。リダイレクト先も公式ホストを検証し、取得にはタイムアウトと容量上限を設けます。失敗は警告とキャッシュのエラー欄、`data/run-summary.json` の関連資料集計に残ります。

過去分の補完は、先に対象を確認してから保存します（イベント JSON や翻訳を直接書き換えません）。

```bash
node scripts/enrich-documents.mjs --limit 12
node scripts/enrich-documents.mjs --write --limit 12
```

日次ページの重要更新に絞る場合は `--date YYYY-MM-DD --limit 4` を指定します。先に `--write` なしで対象を確認します。GitHub Actions の **Collect updates** も手動実行で `document_date` と `document_limit` を指定すると、翻訳・記事生成を行わず、その日の重要更新だけを補完します。このモードは Learn MCP の検索・本文取得を実際に確認し、自動改善 Issue の作成を起動しません。

全期間の未補完項目は次のコマンドで監査・一括補完できます。

```bash
npm run backfill:documents
node scripts/backfill-documents.mjs --write
```

同じ製品・原文 URL・タイトル・要約の機能は、過去の日付違いにも確認結果を再利用します。原文内の明示リンクを先に復元し、残りを Learn MCP で直列に照合します。検索では資料の製品名・対象コンポーネントも確認し、適合度の高い主資料1件を優先します。Microsoft Learn に加え、原文が案内する Microsoft Support の実在記事も対象です。

リリースノート内の元リンクが外部サイトや空欄の場合でも、根拠には収集元の公式掲載ページを使います。元リンクやイベント識別子を変えて、既存のデータや確認結果の対応を崩すことはしません。

結果は5機能ごとに `config/related-documents.json` と `data/documentation-coverage.json` へ保存します。`--max-groups 30` などで区切っても、次回は調査済みの未発見項目を飛ばして続きから再開します。検索条件を改善して未発見分を再確認するときだけ `--recheck-unfound` を指定します。429・一時的な通信障害では停止して途中結果を残し、無制限にリトライしません。レポートの `completed` は未調査項目の走査完了を意味し、すべての項目に資料が存在するという意味ではありません。

関連資料がないカードにも、未調査・対応資料未確認・取得失敗の状態を表示します。未発見を取得成功や「活動0件」と同じ扱いにはしません。対応する資料を確認できない更新へ、無関係な製品トップページを数合わせで付けることはしません。

単一イベントは `--id <event-id>` で選択できます。一時障害を明示的に再試行する場合は `--write --retry-errors --id <event-id>` を使います。MCP の未調査候補は `--pending --limit 6` で取得します。未発見・MCP エラーを再調査する場合は、対象レコードだけをレビューして削除し、再度補完します。毎回全キャッシュを削除しないでください。

ビルドはキャッシュをイベントに重ねて表示するため、補完キャッシュだけの変更でも公開できます。通常の `collect` では関連資料をイベント JSON にも反映します。canonical 検証では `DIGEST_DOCUMENT_ENRICHMENT=0` を指定し、新しいネットワーク補完バッチを始めず保存済み結果だけを反映します。

### Copilot cloud agent の Learn MCP 設定（任意の追加調査用）

ローカルの MCP 設定や Node.js の Actions ジョブとは別に、リポジトリの **Settings → Copilot → MCP servers** で、既存設定を残して次のサーバーを追加します。設定ファイルをリポジトリに置くだけでは、このクラウド設定を行ったことにはなりません。

```json
{
  "mcpServers": {
    "microsoft-learn": {
      "type": "http",
      "url": "https://learn.microsoft.com/api/mcp",
      "tools": ["microsoft_docs_search", "microsoft_docs_fetch"]
    }
  }
}
```

Learn MCP は公開文書用の認証不要サービスです。cloud agent の設定にはリポジトリ管理権限と GitHub サインインが必要です。ローカルでのツール成功はクラウドでの利用成功を意味しません。設定保存後、cloud agent の実行ログで Learn の検索・本文取得と、キャッシュに保存された根拠を確認します。MCP が利用できない場合はエラーを記録し、推測 URL を作らない運用にします。

既存の **Author automation PR** が未調査項目を最大6件選んで補完を依頼します。結果は通常の生成 PR 検証を通します。キャッシュだけの更新も収集コミットと Pages デプロイの対象です。

参照（2026-10-14 確認）:

- [GitHub: リポジトリの MCP 設定](https://docs.github.com/en/copilot/how-tos/copilot-on-github/customize-copilot/configure-mcp-servers)
- [Microsoft Learn MCP Server の概要](https://learn.microsoft.com/ja-jp/training/support/mcp)
- [Microsoft Learn MCP 開発者向けリファレンス](https://learn.microsoft.com/ja-jp/training/support/mcp-developer-reference)

## 出力先

- data/events: 日次イベント JSON
- summaries/daily: 日次 Markdown
- drafts/articles/daily: 日次記事 draft
- drafts/posts/x: X 投稿 draft
- site: 静的サイト出力

## 実装方針

- 日本語既定、英語補助の二言語表示
- トップは厳選、アーカイブと検索は網羅
- 直近 72 時間の新着を別導線で出して取りこぼし感を防ぐ
- 見た目はブラウンベージュではなく、Copilot らしい淡い寒色オーロラ調
- 公式ロゴは使わず、抽象モチーフで寄せる
- 非公式であることをヘッダー近くに短く明示する

## 今後の拡張候補

- 公開で安定取得できる release plan 系ソースの追加
- RSS フィード出力（キュレーション結果を他ツールで購読可能にする）
- 提供・廃止予定を月ごとに見る専用ページ（本家 azure-update-digest の「提供・廃止予定」相当）
- 既存スライドの想定問答の拡充（件数・品質の見直し）
- SSG（Astro / 11ty 等）への移行検討

## 自動運用の全体像

手動の操作なしで回り続けるように、次の仕組みが動いています（時刻は目安で、GitHub の定期実行は遅れることがあります）。

| 仕組み | Workflow | 頻度 | 内容 |
| ------ | -------- | ---- | ---- |
| 収集 | `collect-updates.yml` | 6 時間ごと | 5 系統の更新を取得し、データを main へ push（拒否されたら rebase して最大 3 回再試行）。Pages の再デプロイとスライド生成を起動する（GitHub API の一時エラーに備えて 4 回まで再試行し、それでも失敗しても収集は失敗にしない） |
| 日本語要約 | `summarize.md`（gh-aw） | 6 時間ごと | 重要・注目の更新に見出し・要約・対象読者・対応を付ける。定型文だけの要約は検証で弾く |
| スライド生成 | `slide-dispatch.yml` → `slide.md`（gh-aw） | 毎日 03:00 / 11:00 / 19:00 JST（各最大 30 件）と、収集が新しい更新を見つけたとき（最大 10 件） | 直近 3 か月の更新（重要度は問わず、重要なものから順）を 1 件 1 枚のスライド JSON にする。原文が変わって（段階が進んだ・タイトルが変わった）古くなったスライドは、先頭に並べて作り直す。起動済み・PR 済みの更新は飛ばす |
| 想定問答の追加 | `slide-qa-dispatch.yml` → `slide-qa.md`（gh-aw） | 毎日 04:00 / 16:00 JST（各最大 20 件） | 既存スライドへ `qa` を追加する。`qa` 以外が変わったら失敗にする。何も編集せず終えたときは失敗にしない。根拠が足りず作れないスライドは `config/qa-skip.json` で外し、失敗が続く間は 1 回の起動を 3 件に絞る |
| 自動マージ | `auto-merge-slides.yml` / `auto-merge-summaries.yml` | 3 時間ごと＋実行完了時 | 検証・描画確認を通った PR だけマージ。検証の前に、列挙値の軽微な取り違え（大文字・別名。`scripts/lib/slide-repair.mjs`）は自動で直し、直した場合は直したファイルを main に取り込んで PR を閉じる。通らない PR、main と衝突した PR（同じスライドを先に取り込み済み）はクローズし、次回の生成で作り直す。PR を作れず issue になった重複分も、スライドが main にあれば閉じる |
| 見張り（AI なし） | `watchdog.yml` | 毎日 05:41 JST | 40 分を超えて動くエージェント実行を取り消し、失敗した Pages デプロイを 1 回だけ再実行。main の最新コミットより古いデプロイしかなければ（収集からの起動が落ちたとき）デプロイを起動する |
| 失敗の自動修復 | `auto-merge-slides.yml` / `data/slide-retry.json` / `scripts/slide-retry.mjs` | スライド生成の失敗のたび | 検証・描画確認に落ちた理由を更新ごとに記録し、次の再試行でエージェントに渡す。3 回続けて失敗したら保留にして保守エージェントを起動する |
| 保守 PR の自動マージ | `auto-merge-maintenance.yml` | 3 時間ごと＋保守の完了時 | 保守エージェントの [maintenance] PR を、許可したファイルだけの変更で、危ない書き方がなく、書き込み権限のない別ジョブでテスト一式を通ったときだけマージする |
| 保守エージェント | `maintenance.md`（gh-aw） | 約 2 週間ごと | パイプライン全体を点検し、再起動・小修正・Issue で知らせる（下記） |
| 失敗時の自動起動（AI なし） | `heal-on-failure.yml` | 収集・デプロイ・自動マージ・生成ディスパッチが失敗したとき | 保守エージェントを前倒しで起動する（6 時間以内に動いていれば何もしない）。`Validate generated PR` などが起動前に止まる `startup_failure` のときは、別ジョブが Actions ポリシー（`config/actions-policy.json`）の有無を確認し、無ければ再適用して、止まっていた Copilot の PR を再起動し、`startup-failure` ラベルの Issue で知らせる（ポリシーの作成には管理者権限の `COPILOT_ASSIGN_TOKEN` が必要。無ければ Issue の手順で手動適用） |
| 毎日のフルテスト（AI なし） | `full-tests.yml` | 毎日 06:30 JST | main で検証とテスト一式（サイトのビルド・内部リンク検査を含む）を実行する。コードを変えなくても、データの更新だけで起きる不具合を見つける。スライドの充足率も確認する（`config/slide-coverage.json`。48 時間より前に出たのに本物のスライドがない更新が上限を超える、または保留が多いと失敗する。追いつき中の 2026-10-25 までは警告だけ）。失敗すると保守エージェントを前倒しで起動する |
| 状況レポート（AI なし） | `pipeline-status.yml` / `npm run health` | 毎日 06:10 JST | 「Pipeline status」Issue を 1 つだけ保ち、件数・未作成・各ワークフローの成否・開いている PR/Issue、公開サイトのスライド件数（リポジトリと一致しているか）を毎日更新する。未作成が 0 件のときは、1 日以上たったスライド生成失敗の Issue を自動で閉じる |
| 補助の仕組み（AI なし） | `deploy-pages.yml` / `redeploy-pages-after-generated-pr-merge.yml` / `auto-merge-generated-pr.yml` / `reconcile-generated-prs.yml`（30 分ごと）/ `validate-generated-pr.yml` / `validate-automation-workflows.yml` / `rerun-blocked-copilot-workflows.yml` / `request-copilot-review.yml` / `author-automation-pr.yml` | 状況に応じて | Pages のデプロイ、生成 PR の検証・マージ・つじつま合わせ、承認待ちで止まった Copilot ワークフローの再実行、自動化 PR のレビュー依頼。サイトの固定・非表示は `config/overrides.json`、サイト名や紹介文は `config/site.json` |
| トークン期限チェック | `token-expiry.yml` | 毎週月曜 | `COPILOT_GITHUB_TOKEN` の期限が 14 日以内なら Issue を作る（期限なしのトークンなら何もしない） |

gh-aw のモデルは、日本語要約・スライド生成・想定問答・保守のすべて `claude-sonnet-5.5` です。変えるときは各 `.md` の `model:` を書き換えて `gh aw compile` を実行します。

## Cloud Automation

このリポジトリは **手動操作なしで毎日サイトが更新される** 全自動パイプラインで運用されています。

```
┌─────────────┐    ┌──────────────┐    ┌────────────────┐    ┌─────────────┐
│  Collect     │───>│  Generate    │───>│  Commit & Push │───>│  Deploy     │
│  updates     │    │  drafts      │    │  to main       │    │  Pages      │
│  (schedule)  │    │              │    │                │    │             │
└─────────────┘    └──────────────┘    └────────────────┘    └─────────────┘
       │                                                            │
       v                                                            v
┌─────────────┐    ┌──────────────┐    ┌────────────────┐    ┌─────────────┐
│  Author      │───>│  Copilot SWE │───>│  Validate PR   │───>│  Auto-merge │
│  automation  │    │  agent が PR │    │  (canonical    │    │  & Redeploy │
│  (Issue作成) │    │  を自動作成  │    │   検証)        │    │             │
└─────────────┘    └──────────────┘    └────────────────┘    └─────────────┘
```

### 日次自動更新の流れ

| ステップ | Workflow                                | 何が起きるか                                                                                                                   |
| -------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 1        | **Collect updates** (schedule: 毎日)    | RSS / HTML から新着を収集し、翻訳・要約・重要度スコアリングを実行                                                              |
| 2        | （同じ run 内）                         | `generate:drafts` で記事 draft と X 投稿 draft を自動生成                                                                      |
| 3        | （同じ run 内）                         | `data/`, `summaries/`, `drafts/`, `config/summary-ja-cache.json` を main に自動 push。summary cache だけの差分も取りこぼさない |
| 4        | **Deploy GitHub Pages** (push トリガー) | 静的サイトをビルドして GitHub Pages に公開                                                                                     |

### Copilot による自動改善の流れ

| ステップ | Workflow                                    | 何が起きるか                                                                                                                                                                                                                          |
| -------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 5        | **Author automation PR**                    | 最新イベントを見て改善が必要なら Issue を作成し、Copilot Cloud Agent にアサイン                                                                                                                                                       |
| 6        | **Copilot cloud agent**                     | Issue をもとに PR を自動作成                                                                                                                                                                                                          |
| 7        | **Validate generated PR**                   | `collect` + `generate:drafts` を再実行し、出力が canonical と一致するか検証。drift があれば自動修正 push                                                                                                                              |
| 8        | **Auto-merge generated PR**                 | 検証 success → draft 解除 → squash merge / auto-merge 有効化 → linked issue close                                                                                                                                                     |
| 9        | **Redeploy Pages after generated PR merge** | generated PR の merge 完了を検知し、GitHub Pages の再デプロイを dispatch                                                                                                                                                              |
| 10       | **Reconcile generated PRs**                 | 30 分ごとに generated PR の title/body/label/linked issue を自己修復し、stuck PR の自動マージ、コンフリクト PR のクローズ、孤立 issue のクローズ、重複 PR の整理を実行。GitHub の linked issue 情報も参照して PR 本文だけに依存しない |

workflow / validator 変更は **Validate automation workflows** が GitHub 上でも検証します。同一リポジトリ内の PR と main push で `npm run validate:workflows` を実行します。

### 保守エージェント（pipeline doctor）

`maintenance.md`（gh-aw）が約 2 週間ごと（15 日と 29 日の 03:30 JST）に、収集・要約・スライド・自動マージ・デプロイが回り続けているかを点検します。一時的な失敗は該当 workflow を再起動し、検証ルールの行き過ぎなど小さな不具合は `[maintenance]` PR で直し、トークン失効などは Issue で知らせます。問題がなければ `Pipeline healthy` の Issue を作り、本家（azure-update-digest）の新しい更新も一覧にします。モデルは `claude-sonnet-5.5` です。

**スライド生成の失敗は、自動で直して再発を防ぎます。** 同じ更新が 3 回続けて失敗（保留）すると、保守エージェントがすぐ起動して、`data/slide-retry.json` の失敗理由を読みます。検証ルールが厳しすぎれば `scripts/lib/slides.mjs` を、エージェントが同じ間違いを繰り返すなら `config/slide-learned-rules.md`（スライド生成エージェントが毎回最初に読む学習ルール）に 1 行足す PR を出し、直した更新の保留を解除します。この PR は、変更が許可したファイルだけで、危ない書き方がなく、別ジョブでテスト一式を通ったときに、`auto-merge-maintenance.yml` が自動でマージします。それ以外（資料がなくて作れないなど）は Issue で知らせます。 想定問答（Q&A）が根拠不足で作れないスライドは、config/qa-skip.json に載せて毎回の再試行から外します（同じ失敗の繰り返しを防ぎます）。

### 必要な設定

- 日本語要約・スライド生成・保守（gh-aw）: Secret `COPILOT_GITHUB_TOKEN`（細粒度 PAT、Copilot Requests 権限のみ。OAuth トークン `gho_` は使えない）と、リポジトリ設定「Actions に PR の作成・承認を許可」。`*.md` を変更したら `gh aw compile <名前>` で `*.lock.yml` を更新する。要約は原文の指紋（`sourceFingerprint`）が変わった項目だけ再生成し、`npm run validate:data` を通ったものだけが **Auto-merge summaries** でマージされる。未生成・失敗のときは従来の機械翻訳のまま表示する。トークンを期限つきで作った場合は、`token-expiry.yml` が期限の 14 日前に Issue で知らせる

- Roadmap は MRC（`https://www.microsoft.com/releasecommunications/mcp`）から取得する。MRC が使えないときは RSS へ切り替えず、そのソースを `failed` として記録する（既存データは保持）
- スライド PDF を公開するには、リポジトリ Secret `PDF_PASSWORD` を設定する（未設定なら PDF は公開されず、スライド JSON と API だけ公開される）。変更後は **Deploy GitHub Pages** を再実行する

- repository で GitHub Copilot coding agent を有効にする
- secret `COPILOT_ASSIGN_TOKEN` を設定する
- token には少なくとも Issues / Pull requests / Contents / Actions を扱える権限を持たせる
- **Settings → General → "Automatically delete head branches"** を有効にする

Cloud Agent に許可している変更対象:

- `scripts/collect.mjs`
- `scripts/generate-drafts.mjs`
- `scripts/lib/reporting.mjs`
- `scripts/lib/related-documents.mjs`
- `scripts/lib/learn-mcp.mjs`
- `config/sources.json`
- `config/summary-ja-cache.json`
- `config/related-documents.json`
- `npm run collect` で再生成される `data/**` と `summaries/daily/**`
- `npm run generate:drafts` で再生成される `drafts/articles/daily/**` と `drafts/posts/x/**`

Cloud Agent に触らせないもの:

- `public/assets/**`
- `site/**`
- workflow ファイル全般

## License

このリポジトリには [LICENSE](LICENSE) を追加しています。

- README や generated content は CC BY-NC-SA 4.0 を基本に扱う
- Microsoft Corporation とその affiliates には追加許諾を付ける
- Third-party content や trademark は各権利者に帰属する
