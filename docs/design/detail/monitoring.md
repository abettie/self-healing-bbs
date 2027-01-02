# 詳細設計書: 監視（アラーム、外形監視）

| 項目 | 内容 |
|---|---|
| 作成日 | 2026-12-28 |
| 対象 | 外形監視 Lambda `probe` と定期実行、掲示板のアラーム 5 個 |
| 対応する要求 | H-1、H-2、S-7、S-8、N-3、N-9、N-11 |
| 前提 | [基本設計書](../basic-design.md) 6.1、8 章、10 章、11 章、[認証と API の骨格](auth-and-api.md)、[掲示板 API](posts-api.md) |
| 手順書 | [監視の開始と運用の手順](../../runbook/monitoring.md) |

インシデントの作成（[インシデントの記録と集約](incident.md)）、[通知](notification.md)、アラーム 6 と 7（対象の Lambda を作るタスク）は含まない。

## 1. 要点

- 1 分ごとに、利用者と同じ経路でログイン、一覧、作成、詳細、削除を確かめる。失敗した段階は log で分かる。
- 監視は変数 `monitoring_enabled` で有効にするまで動かない。**既定は無効**で、認証情報の登録前に apply しても誤検知しない。
- 消せなかった投稿は次の実行で消す。消せない間は新しい投稿を作らないので、残りが増え続けない。
- 障害の発生から検知までは、通常 3 分以内の見込みである。
- 追加の費用は 0 USD で、月額の見込みは約 0.42 USD のまま変わらない。

## 2. 構成

```mermaid
flowchart LR
    SC["Scheduler<br/>1 分ごと"] -->|"alias live"| P["probe Lambda"]
    P -->|認証情報| SSM["SSM<br/>secret/probe-credentials"]
    P -->|ログイン| COG["Cognito"]
    P -->|"HTTPS /api/*"| CF["CloudFront<br/>bbs"]
    CF --> GW["掲示板 HTTP API"] --> L["bbs-api Lambda"] --> D[("投稿 table")]

    P -.->|Errors| A5["外形監視の失敗"]
    GW -.->|5xx| A1["API の 5xx"]
    L -.->|Errors| A2["Lambda のエラー"]
    L -.->|Throttles| A3["Lambda の throttle"]
    L -.->|"log の dynamodb_error"| A4["DynamoDB のエラー"]

    subgraph AL["CloudWatch アラーム"]
        A1
        A2
        A3
        A4
        A5
    end
    AL -->|状態の変化| EB["EventBridge<br/>（incident-handler が受け取る）"]
```

| 場所 | 内容 |
|---|---|
| `apps/probe/` | 外形監視 |
| `infra/probe.tf` | Lambda、権限、定期実行 |
| `infra/monitoring.tf` | アラーム、DynamoDB の失敗を数える metric filter |
| `scripts/build-lambda.mjs` | 全 Lambda 共通の build |

`probe` は掲示板の公開 URL だけを使う。投稿 table や `bbs-api` の権限は持たず、掲示板が止まっても `probe` は動く（S-8）。

## 3. 外形監視の処理

```mermaid
sequenceDiagram
    participant S as Scheduler
    participant P as probe
    participant M as SSM
    participant C as Cognito
    participant B as 掲示板（CloudFront 経由）

    S->>P: 1 分ごとに起動
    opt cache（10 分）がない
        P->>M: 認証情報を読む
    end
    P->>C: ログイン
    P->>B: GET /api/threads
    opt 前回までの投稿が残っている
        P->>B: DELETE（残りをすべて）
    end
    P->>B: POST /api/threads
    P->>B: GET /api/threads/{threadId}
    P->>B: DELETE /api/threads/{threadId}
    alt すべて成功
        P-->>P: 成功を log に出す
    else 途中で失敗
        P-->>P: 段階を log に出し、例外を投げる
        Note over P: metric の Errors が増え、アラームになる
    end
```

### 段階

| `stage` | 確かめること | 失敗から疑う場所 |
|---|---|---|
| `credentials` | 認証情報を読める | **監視の側**。未登録、形式の誤り、権限 |
| `login` | access token を得られる | Cognito、監視用アカウントの password や状態 |
| `list` | 200 と、一覧の形 | 経路と認証（F-7）、`bbs-api`（F-1、F-3）、DynamoDB（F-4） |
| `cleanup` | 残った投稿を消せる | 削除の処理や権限 |
| `create` | 201 と、送った内容 | 書き込み、アプリ設定（F-2） |
| `detail` | 200 と、作った内容 | 読み取り |
| `delete` | 204 | 削除の処理や権限 |

- status だけでなく応答の形と内容も確かめる。API の代わりに画面の HTML が返る設定の誤りも検知するためである。
- 失敗したら、その後の段階には進まない。ただし `detail` が失敗しても、作った投稿の削除は試みる。全体の期限を過ぎていたら、次の実行で消す。
- API の呼び出しは、通常 1 回の実行で 4 つである。

### 通信の失敗と時間の上限

| 項目 | 値 | 理由 |
|---|---|---|
| やり直し | 通信の失敗と timeout だけ、1 回 | 一時的な失敗での誤報を減らす。**5xx などの応答が返った場合はやり直さない** |
| API の timeout | 1 回 7 秒 | `bbs-api` の timeout（5 秒）と cold start より長くし、障害時の status を受け取る |
| 全体の期限 | 25 秒 | Lambda の timeout（30 秒）より前に失敗させ、段階を log に残す |
| Scheduler、非同期起動の再試行 | 0 回。event の有効期間は 60 秒 | 次の実行が 1 分後にあるため。遅れた実行を溜めない |

### 認証

- Cognito の公式の AWS SDK で `AdminInitiateAuth`（`ADMIN_USER_PASSWORD_AUTH`）を呼ぶ。毎回ログインし、token は使い回さない。ログインの障害も検知するためである。
- 1 分に 1 回のログインは、Cognito の上限（アカウント全体で毎秒 120 回）に対してごくわずかである [1]。料金は月ごとの利用者数で決まり、同じ利用者のログインの回数は影響しない [2]。
- 認証情報は 10 分間 cache する。KMS の復号は月に約 4,400 回で、無料枠（2 万回）に収まる。password を変えると、最長 10 分で反映される。

## 4. 投稿の後片付け

外形監視の投稿は通常 1 秒ほどで消える。一覧に見えた利用者が戸惑わないように、題名で自動の投稿だと示す。

| 項目 | 内容 |
|---|---|
| 題名 | 【自動監視】動作確認の投稿です（自動で削除されます） |
| 本文 | 外形監視が 1 分ごとに作成し、すぐに削除する投稿です。 |

```mermaid
flowchart TD
    A["一覧を取得"] --> B{"消し残した投稿が<br/>あるか"}
    B -->|なし| D["新しい投稿を作る"]
    B -->|あり| C{"すべて消せたか"}
    C -->|はい| D
    C -->|いいえ| F["cleanup の失敗とし、<br/>新しい投稿は作らない"]
    D --> E["詳細を確認し、削除"]
```

- **消せない間は新しい投稿を作らない**ため、削除だけが壊れても、残りは増え続けない。
- 消す対象は次の 2 つである。

| 対象 | 条件 | 404 の扱い |
|---|---|---|
| 一覧の先頭のページにある投稿 | 自分が削除でき（`canDelete`）、題名が完全に一致し、作成から 30 秒より古い | 失敗。一覧にあるのに消せないため |
| 削除に失敗したと記憶している投稿 | 同じ実行環境で前回までに失敗した ID | 成功。既に消えている |

- 30 秒以内の投稿を除くのは、定期実行と手動の実行が重なったときに、相手の投稿を消さないためである。
- 題名の一致を条件にするので、監視用アカウントに誤って管理者の権限を付けても、利用者の投稿は消さない。
- 記憶は実行環境が入れ替わると失われる。削除が途中で失敗した投稿（[掲示板 API](posts-api.md#スレッドの削除)）が残ることがあるが、利用者には見えず、影響はない。

## 5. log

`/aws/lambda/shbbs-probe` に、1 回の実行につき 1 行を出す。保持期間は 14 日である。

| `event` | level | 主な項目 |
|---|---|---|
| `probe_succeeded` | INFO | `durationMs`、`cleanedUp`（消した残りの件数） |
| `probe_failed` | ERROR | `stage`、`reason`、`status`、`apiRequestId`、`durationMs`、`error`、`deleteFailed` |

```json
{
  "level": "ERROR",
  "message": "Probe failed",
  "event": "probe_failed",
  "stage": "create",
  "reason": "HTTP 500",
  "status": 500,
  "apiRequestId": "...",
  "durationMs": 812
}
```

- `apiRequestId` は掲示板 HTTP API の access log の `requestId` と同じ値で、そこから `bbs-api` の log までたどれる。値がなければ、HTTP API に届いていないと考えられる。
- password、token、監視用アカウントの username、投稿の内容は、log にも、投げる例外にも含めない。環境変数に置くのは、URL、user pool と app client の ID、parameter の名前だけである。

## 6. アラーム

すべて標準解像度、期間 1 分、合計が 1 以上になった期間が 1 回で発報とする。番号は[基本設計書](../basic-design.md#61-アラーム)と同じである。

| # | 名前 | metric | データがないとき |
|---|---|---|---|
| 1 | `shbbs-bbs-api-5xx` | `AWS/ApiGateway` の `5xx`（`ApiId`） | 正常 |
| 2 | `shbbs-bbs-api-errors` | `AWS/Lambda` の `Errors`（`bbs-api`） | 正常 |
| 3 | `shbbs-bbs-api-throttles` | `AWS/Lambda` の `Throttles`（`bbs-api`） | 正常 |
| 4 | `shbbs-dynamodb-errors` | `SelfHealingBbs` の `DynamoDbErrors` | 正常 |
| 5 | `shbbs-probe-failure` | `AWS/Lambda` の `Errors`（`probe`） | **異常** |

- 4 は、`bbs-api` の log の `dynamodb_error` を metric filter で数える。一致しない log には 0 を記録し、回復がすぐ分かるようにする [3]。
- 1 つの障害で複数のアラームが鳴る。1 件にまとめるのは [`incident-handler`](incident.md) である。
- `Errors` は `probe` の失敗だけでなく、timeout でも増える [4]。
- 発報は、[Slack の設定](../../runbook/slack.md)を済ませるまで、どこにも通知されない。

### 後続タスクへの受け渡し

アラームの状態が変わると、CloudWatch が EventBridge の既定の event bus に自動で event を送る [5]。アラーム側の設定は要らない。[`incident-handler`](incident.md) は次の pattern で受け取る。

```hcl
event_pattern = jsonencode({
  source        = ["aws.cloudwatch"]
  "detail-type" = ["CloudWatch Alarm State Change"]
  detail        = { alarmName = [for alarm in local.incident_alarms : alarm.name] }
})
```

- 名前の一覧は、監視が無効でも `local.incident_alarms` から得られる。
- 使う項目は `detail.alarmName`、`detail.state.value`（`ALARM`、`OK`、`INSUFFICIENT_DATA`）、`detail.state.timestamp`、`detail.previousState.value` である。
- 作成の直後には、`INSUFFICIENT_DATA` から `OK` への event も届く。`incident-handler` はこれを無視する。
- 監視を無効にするとアラームが消え、`OK` の event は届かない。発報中に無効にした場合は、`incident-handler` の定期的な照合が「監視の停止」として完了にする。

## 7. 有効化

```mermaid
stateDiagram-v2
    state "無効（既定）" as OFF
    state "有効" as ON
    [*] --> OFF: 最初の apply
    OFF --> ON: monitoring_enabled = true で apply
    ON --> OFF: false で apply
    note right of OFF
        定期実行は停止し、アラームはない。
        Lambda、権限、metric filter はある。
    end note
```

有効にする前に、次の 3 つが必要である。

1. `probe` のコードがデプロイ済み。**仮のコードはエラーにならず、障害があっても「正常」に見える**ためである。
2. 監視用アカウントと、認証情報の登録（UW-4）
3. 手動の実行での成功の確認

- アラーム 1〜4 も同時に有効にする。デプロイ前の仮のコードが返す 503 などで鳴らさないためである。
- 有効にした直後は、`probe` の metric がまだなく、アラーム 5 が一時的に鳴ることがある。定期実行を先に有効にし、直前に手動で 1 回実行することで避ける。
- このタスクのマージと最初の apply（UW-2）は、どちらが先でもよい。

| 順序 | 結果 |
|---|---|
| マージ → UW-2 | `probe` も無効のまま作られ、UW-2 のデプロイでコードが入る |
| UW-2 → マージ | デプロイは、登録のない `probe` を無視する。次の apply（UW-7）で作られ、その後のデプロイでコードが入る |

## 8. 検知時間

| 内訳 | 通常の最大 |
|---|---|
| 次の外形監視まで | 1 分 |
| metric の期間（1 分）が終わるまで | 1 分 |
| metric の反映とアラームの評価 | 約 1 分 |
| **合計** | **約 3 分**（平均では 2 分前後の見込み） |

- `Errors` の時刻は、失敗した時ではなく起動した時になる [4]。実行に最長 25 秒かかっても、期間は後ろにずれない。
- Scheduler の精度は 60 秒で [6]、起動の時刻がずれると、まれに 3 分を超える。
- 利用者の操作で 5xx などが起きた場合は、外形監視を待たないため 2 分以内の見込みである。
- **`probe` 自体が動かない場合の検知は数分遅れる**。CloudWatch は、最新のデータがないと、少し前のデータで判断するためである [7]。`bbs-api` の停止はアラーム 1〜3 で先に検知できるため、許容する。
- 実際の時間は未実測である。障害を注入せず、有効化の後に障害も起きていないためである（[結合テスト仕様書](../../test/integration-test-spec.xlsx)の P2-107）。

## 9. 費用

単価と無料枠は[基本設計書](../basic-design.md#11-費用の試算) 11 章と同じで、2026-12-28 に確認した。この設計は、そこで見込んだ量に収まる。

| 項目 | 月間の量 | 無料枠 | 月額（USD） |
|---|---|---|---|
| Scheduler | 43,800 回 | 1,400 万回 [8] | 0 |
| `probe` の実行 | 43,800 回。1 回 2 秒なら約 2.2 万 GB 秒 | 100 万回、40 万 GB 秒 | 0 |
| アラーム | 5 個（全体の設計では 7 個） | 10 個 [9] | 0 |
| custom metric | 1 個 | 10 個 [9] | 0 |
| `probe` の log | 約 0.1 GB | 5 GB [9] | 0 |
| Cognito | 1 利用者 | 10,000 利用者 [2] | 0 |
| KMS の復号 | 約 4,400 回 | 2 万回 | 0 |
| アラームの event | 状態の変化ごと | AWS の event は無料 [8] | 0 |
| 掲示板 API の呼び出し | 175,200 回 | 見込まない | 約 0.38（API Gateway 0.23、DynamoDB 0.15） |

最後の行は、基本設計書の合計（約 0.42 USD）に含まれている。

## 10. 権限

| 主体 | 権限 |
|---|---|
| `probe` | 自分の log への書き込み、`secret/probe-credentials` の読み取り、user pool への `AdminInitiateAuth` |
| Scheduler | `probe` の alias `live` の起動 |

## 11. テスト

| 対象 | 方法 |
|---|---|
| 各段階の成功と失敗の判定、やり直し、時間の上限、後片付け | メモリ上の偽の掲示板を使う単体テスト |
| 認証情報の読み取り、ログイン | 実際の SDK に、偽の応答を返す単体テスト |
| log と例外に秘密情報が出ないこと | 同上 |
| Terraform | `npm run check:infra` |
| 権限、定期実行 | AWS 上で確認した（[結合テスト仕様書](../../test/integration-test-spec.xlsx)） |
| アラームの発報と回復、検知時間 | 未確認。実際の障害が起きたときに確かめる |

## 12. 出典

確認日はすべて 2026-12-28。

| 番号 | 内容 | URL |
|---|---|---|
| 1 | Cognito の quota | <https://docs.aws.amazon.com/cognito/latest/developerguide/quotas.html> |
| 2 | Cognito の料金 | <https://aws.amazon.com/cognito/pricing/> |
| 3 | metric filter の既定値 | <https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/FilterAndPatternSyntaxForMetricFilters.html> |
| 4 | Lambda の metric | <https://docs.aws.amazon.com/lambda/latest/dg/monitoring-metrics-types.html> |
| 5 | アラームの event | <https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/cloudwatch-and-eventbridge.html> |
| 6 | Scheduler の精度 | <https://docs.aws.amazon.com/scheduler/latest/UserGuide/schedule-types.html> |
| 7 | データがないときのアラームの評価 | <https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/alarms-and-missing-data.html> |
| 8 | EventBridge の料金 | <https://aws.amazon.com/eventbridge/pricing/> |
| 9 | CloudWatch の料金 | <https://aws.amazon.com/cloudwatch/pricing/> |
