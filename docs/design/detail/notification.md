# 詳細設計書: Slack 通知

| 項目 | 内容 |
|---|---|
| 作成日 | 2027-01-01 |
| 対象 | `packages/notifier`、`incident-handler` の通知、失敗を知らせる EventBridge rule、SNS topic、Slack channel の設定 |
| 対応する要求 | H-8、H-9、S-9、N-8、N-9 |
| 前提 | [基本設計書](../basic-design.md) 6 章、[インシデントの記録と集約](incident.md) |
| 手順書 | [Slack 通知の設定手順](../../runbook/slack.md)（UW-5） |

調査結果を作る処理（[調査エージェント](investigator.md)）と、管理画面の[インシデントの画面](ops-console.md)は含まない。

## 1. 要点

- Slack への中継は Amazon Q Developer in chat applications（旧 AWS Chatbot）に任せる。**Slack の token は持たない**。
- 検知、再発、回復、調査結果はプログラムが文面を作り、SNS topic に送る。AI に送信の手段は渡さない（H-9）。
- エージェントやインシデント処理の失敗は、**Lambda を使わない経路**で通知する（S-9）。
- Slack から AWS を更新できない。channel に与える権限は、CloudWatch の読み取りだけである。
- AI の出力に含まれる記号は全角に置き換え、mention、link、書式として働かないようにする。
- 追加の費用は 0 の見込みである。

## 2. 構成

```mermaid
flowchart LR
    IH["incident-handler"] -->|"検知、再発、回復"| T["SNS topic<br/>shbbs-notifications"]
    IV["investigator"] -->|調査結果| T
    IH -.->|起動できない| D["on-failure destination"]
    IV -.->|起動できない| D
    IH -.->|エラー| A["アラーム 6"]
    IV -.->|エラー| A7["アラーム 7"]
    D --> EB["EventBridge rule<br/>文面を整形"]
    A --> EB
    A7 --> EB
    EB --> T
    T --> Q["Amazon Q Developer<br/>in chat applications"]
    Q --> S["Slack channel"]
```

実線は通常の通知、点線から始まる経路は失敗の通知である。

| 場所 | 内容 |
|---|---|
| `packages/notifier/` | 文面の作成、記号の置き換え、SNS への送信 |
| `apps/incident-handler/src/notify.ts` | 通知の引き渡しを notifier につなぐ |
| `infra/notifications.tf` | SNS topic、失敗を知らせる rule、Slack channel の設定 |
| `infra/failure-notifications.json` | 失敗の通知の条件と文面。Terraform と単体テストの両方が読む |

## 3. 通知の種類

| 通知 | きっかけ | 送る主体 |
|---|---|---|
| 検知 | 引き渡し `OPENED` | `incident-handler` |
| 再発 | 引き渡し `REOPENED` | 同上 |
| 回復 | 引き渡し `RESOLVED`（`RECOVERED`） | 同上 |
| 監視の停止 | 引き渡し `RESOLVED`（`MONITORING_STOPPED`） | 同上 |
| 調査を行わなかった | 引き渡し `INVESTIGATION_SKIPPED` | `incident-handler` |
| 調査が始まらなかった | 引き渡し `INVESTIGATION_FAILED` | 同上 |
| 調査結果、疎通確認の結果 | 調査の終了（`COMPLETED`、`PARTIAL`） | `investigator` |
| 処理の失敗 | [5 章](#5-失敗の通知s-9) | EventBridge |

```mermaid
sequenceDiagram
    participant H as incident-handler
    participant D as インシデント table
    participant N as SNS
    participant Q as Amazon Q Developer
    participant S as Slack

    H->>D: 引き渡しを確保
    H->>H: 引き渡しの写しから文面を作る
    H->>N: Publish
    alt 成功
        H->>D: 引き渡しを消す
        N->>Q: 配信
        Q->>S: 投稿
    else 失敗
        Note over H,D: 引き渡しが残り、再試行か 5 分ごとの照合で送り直す
        Note over H: 関数のエラーになり、アラーム 6 が鳴る
    end
```

送信の成功は「SNS が受け取った」ことを示し、Slack に届いたことまでは分からない。届くことは、設定時のテスト送信で確かめる。

### 文例

検知:

```text
🚨 障害を検知しました
発生時刻: 2027-01-01 10:00:05（日本時間）
検知した内容:
• 掲示板の API が 5xx を返した
• 外形監視が失敗した、または動いていない
自動調査: 依頼しました。結果は別の通知でお知らせします
管理画面で詳細を見る
```

回復:

```text
✅ 障害から回復しました
すべてのアラームが正常に戻ったことを確認しました。
回復の確認: 2027-01-01 10:12:30（日本時間）
発生時刻: 2027-01-01 10:00:05（日本時間）
検知していた内容:
• 掲示板の API が 5xx を返した
管理画面で詳細を見る
```

監視の停止:

```text
⚠️ 監視が停止したため、インシデントを閉じました
回復したかどうかは確認できていません。掲示板の状態を確認してください。
停止の確認: 2027-01-01 10:12:30（日本時間）
（以下、回復と同じ）
```

調査結果:

```text
🔍 調査結果が出ました
概要
投稿の作成がすべて 500 になっている
影響
投稿を作成できない。閲覧はできる
推定原因
10:00 のデプロイで入った例外（確度: 高）
推奨する対応
直前の version に戻す
AI による推定です。一部の記号は全角に置き換えているので、コマンドや根拠は管理画面で確認してください。
管理画面で詳細を見る
```

エージェントの失敗:

```text
⚠️ AI の調査が失敗しました
調査結果は届きません。管理画面のインシデントを確認し、人が調査してください。
時刻: 2027-01-01T01:05:00Z（UTC）
確認すること: shbbs-investigator の log
```

- 見出しは太字になり、最後の行は管理画面の `/incidents/{incidentId}` への link になる。
- EventBridge は時刻を日本時間に変換できないため、失敗の通知だけは UTC と明記する。
- Amazon Q Developer が、末尾に custom notification であることを示す 1 行を足す [1]。

### 重複と順序の逆転

通知は少なくとも 1 回届き、まれに重複したり、順序が入れ替わったりする。誤解を防ぐため、次のようにする。

- どの通知にも、送った時刻ではなく**出来事の時刻**を書く。古い通知が後から届いても、前後を判断できる。
- 作成と完了が同時に起きた場合は、検知の通知に「すでに回復しています」と補う。監視の停止なら「回復は確認できていません」とする。
- 再発の通知には、再発を確認した時刻と、最初の発生の時刻の両方を書く。
- Slack の thread にはまとめない。返信は channel に表示されず、調査結果や回復を見落とすためである。まとめるには channel ごとの設定も必要になる [1]。

## 4. 調査結果の文面

### 長さ

custom notification の上限は、題名 250 文字、本文 8,000 文字である [1]。読みやすさのため、さらに短く切り詰める。超えた分は「…（続きは管理画面）」とし、全文は管理画面で読む。

| 項目 | 上限（文字） |
|---|---|
| 概要 | 600 |
| 影響 | 400 |
| 推定原因（確度を含む） | 800 |
| 推奨する対応 | 1,000 |
| 根拠 | 送らない（管理画面で読む） |

### 記号の置き換え

AI の出力には、log や投稿に由来する文字列が混ざりうる（S-5）。`packages/notifier` の `plainText()` が、次のように見た目の近い全角文字に置き換える。

| 防ぐもの | 置き換え |
|---|---|
| mention（`<!channel>`、`<@U…>`、`@here`） | `<`、`>`、`@` を全角にする |
| link（`<URL\|文字>`、裸の URL） | 同上。URL の `:` と `.` も全角にする |
| 書式（太字、斜体、取り消し線、code、引用、channel 名） | `*`、`~`、`` ` ``、`>`、`#` を全角にする。`_` は、単語の途中なら残す |
| 実体参照（`&lt;` など） | `&` を全角にする |
| 表示の偽装 | 制御文字、幅のない文字、文字の向きを変える文字を除く |

- Slack の公式の方法は実体参照への置き換えだが [2]、中継する Amazon Q Developer が二重に変換しないかを確認できない。全角への置き換えなら、中継の動作に左右されない。
- 置き換えた文字列はコマンドとしては使えない。そのことを通知に明記し、正確な内容は管理画面で示す。
- `://` も `www.` も付かないドメイン名と、`:smile:` のような絵文字の記法は置き換えない。害が小さく、file 名や時刻が読みにくくなるためである。

## 5. 失敗の通知（S-9）

| 起きたこと | 検知の方法 | `incident-handler` | `investigator` |
|---|---|---|---|
| 関数がエラーになった（例外、timeout、memory 不足） | アラーム 6、7 | 通知する | 通知する |
| 関数を起動できなかった（同時実行数の不足、停止） | on-failure destination | アラームの変化の処理だけ通知する | 通知する |

- どちらも EventBridge が受け、input transformer で文面を作って SNS に送る。途中に Lambda はない。同時実行数を使い切っていても届く。
- 関数のエラーは on-failure destination にも届く（`condition` が `RetriesExhausted`）が、アラームと重複するため通知しない。
- 照合の起動の失敗は通知しない。5 分ごとに繰り返すので、通知も繰り返されるためである。障害があれば、アラームの変化の処理も失敗し、そちらで通知される。
- **アラーム 6 は、直近 15 分に 1 回でもエラーがあれば `ALARM` を保つ**。1 分だけを見ると、照合が失敗し続けたときに `OK` と `ALARM` を行き来し、5 分ごとに通知が続く。
- アラームから SNS に直接送らないのは、日本語の文面にそろえ、アカウント ID や操作のボタンを含む標準の通知を避けるためである。CloudWatch は、状態の変化が EventBridge に届くことを保証している [3]。
- Slack か Amazon Q Developer 自体が停止した場合は届かない（外部 service の障害として許容する）。

## 6. Slack channel の権限

Amazon Q Developer は、Slack の channel から AWS の操作を受け付ける機能を持つ。通知だけに使うため、次のように制限する。

| 設定 | 値 | 理由 |
|---|---|---|
| channel role | `cloudwatch:Describe*`、`Get*`、`List*` だけ | 公式の「通知だけ」の policy と同じ内容で、公式文書が最小の構成としている [4] |
| guardrail policy | 同じ policy | **省略すると `AdministratorAccess` になる** [5]。利用者が別の role を選んでも、この範囲を超えられない [6] |
| `enableCustomActions` | `false` | 通知に操作のボタンを付けない |
| Amazon Q との会話 | 権限を与えない | channel で質問しても答えない |
| log の出力 | しない | 出力先は Terraform の管理外になり、費用もかかる |

channel の参加者は、アラームの状態と metric を Slack から読める。log、table、秘密情報は読めず、更新はできない。

SNS topic への送信は、`incident-handler` の role、EventBridge 用の role、`investigator` の role に限って許可する。

## 7. 設定と適用の順序

channel の ID と workspace の ID は、git 管理外の `infra/terraform.tfvars` で渡す。

| 変数 | 内容 | 既定 |
|---|---|---|
| `slack_notification` | `workspace_id` と `channel_id` の組 | `null`（Slack の設定を作らない） |

| 状態 | 動作 |
|---|---|
| マージの後、apply の前 | 環境変数がないので、これまでどおり log に `notification_not_connected` を出すだけで、処理は成功する |
| 変数なしで apply | topic と失敗の rule だけができる。送っても、届く先がないだけである |
| 変数ありで apply | channel の設定ができ、失敗の通知は届き始める |
| その後のデプロイ | 環境変数が `live` に反映され、検知と回復の通知も届き始める |

- Terraform は、workspace の認可（[手順書](../../runbook/slack.md) 1 章）が済んでいないと channel の設定を作れない。
- Amazon Q Developer の管理用の API は東京にない [7]。Terraform の provider が、対応するリージョン（オレゴン）に自動で切り替える。topic は東京のままでよい。

## 8. 調査エージェントとの境界

| すること | 方法 |
|---|---|
| 調査結果を通知する | `createNotifier()` の `notifyReport({ incidentId, trigger, outcome, report })` を呼ぶ。`outcome` は `COMPLETED` か `PARTIAL`。`trigger` が `MANUAL` なら題名を「疎通確認の結果」にする |
| 調査の失敗を通知する | 状態を `FAILED` と記録した後、**例外を投げて関数を失敗させる**。通知はアラーム 7 が行う。自分では送らない |
| アラーム 7 | 名前は `shbbs-investigator-errors`（`infra/investigator.tf`） |
| 起動の失敗を通知する | 関数名を `shbbs-investigator` にし、on-failure destination に default の event bus を指定する（`incident-handler` と同じ形。role に `events:PutEvents` が必要） |
| 送信の権限 | role に topic への `sns:Publish`、環境変数に `NOTIFICATION_TOPIC_ARN` と `ADMIN_URL` を足す |

月の費用の上限で調査しない場合は、検知の通知の「自動調査」の行でその旨を伝える。検知の後に上限へ達した場合だけ、別の通知を送る。

## 9. 費用

| 項目 | 料金 | 月額（USD） |
|---|---|---|
| Amazon Q Developer in chat applications | 通知は無料 [8] | 0 |
| SNS、EventBridge | 月に数十件で、無料枠の範囲か 0.01 未満 | 0 |
| アラーム | 増やさない | 0 |

## 10. テスト

| 対象 | 方法 |
|---|---|
| 検知、調査結果、回復の通知 | 実際の SDK に偽の応答を返し、送る JSON の全文を確かめる単体テスト |
| 記号の置き換え、切り詰め | `plainText()` の単体テスト |
| エージェントとインシデント処理の失敗の通知 | rule の条件と文面を AWS の event の例に当てはめる単体テスト（EventBridge は模擬） |
| 環境変数がないときの動作 | `notify.ts` の単体テスト |
| Terraform | `npm run check:infra` |
| テスト送信と調査結果の通知の Slack での見え方、権限 | AWS 上で確認した（[結合テスト仕様書](../../test/integration-test-spec.xlsx)） |
| 検知、回復、失敗の通知の送信と中継 | 未確認。実際の障害が起きたときに確かめる |

## 11. 出典

確認日はすべて 2027-01-01。

| 番号 | 内容 | URL |
|---|---|---|
| 1 | custom notification の形式と上限 | <https://docs.aws.amazon.com/chatbot/latest/adminguide/custom-notifs.html> |
| 2 | Slack の文字列の書式 | <https://docs.slack.dev/messaging/formatting-message-text> |
| 3 | アラームの event | <https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/cloudwatch-and-eventbridge.html> |
| 4 | channel の role の policy | <https://docs.aws.amazon.com/chatbot/latest/adminguide/chatbot-iam-policies.html> |
| 5 | channel の設定と guardrail の既定値 | <https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/aws-resource-chatbot-slackchannelconfiguration.html> |
| 6 | 権限の考え方 | <https://docs.aws.amazon.com/chatbot/latest/adminguide/understanding-permissions.html> |
| 7 | 対応するリージョン | <https://docs.aws.amazon.com/chatbot/latest/adminguide/chatbot-regions.html> |
| 8 | 名称の変更と料金 | <https://docs.aws.amazon.com/chatbot/latest/adminguide/service-rename.html> |
| 9 | Lambda の on-failure destination | <https://docs.aws.amazon.com/lambda/latest/dg/invocation-async-retain-records.html> |
| 10 | input transformer | <https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-transform-target-input.html> |
