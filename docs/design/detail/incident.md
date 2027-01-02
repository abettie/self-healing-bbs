# 詳細設計書: インシデントの記録と集約

| 項目 | 内容 |
|---|---|
| 作成日 | 2026-12-28 |
| 対象 | `incident-handler` Lambda、インシデント table、`packages/incident-store`、アラーム 6 |
| 対応する要求 | H-3、H-10、S-4、S-8、A-4、N-2、N-11 |
| 前提 | [基本設計書](../basic-design.md) 5.2、6 章、[監視](monitoring.md) |

Slack への通知は[別の詳細設計書](notification.md)で扱う。AI による調査（[別の詳細設計書](investigator.md)）と画面（[別の詳細設計書](ops-console.md)）は含まない。それらをつなぐ境界だけを扱う（[7 章](#7-通知と調査への引き渡し)）。

## 1. 要点

- 掲示板のアラーム 1〜5 を受け取り、1 件のインシデントにまとめる。同時に未解決になるのは 1 件だけである。
- 複数のアラームが同時に届いても、条件付き書き込みにより、作られるインシデントは 1 件、調査の依頼も 1 件になる。
- event だけに頼らず、毎回 CloudWatch から**現在のアラームの状態**を読んで判断する。重複、順序の入れ替わり、取りこぼしがあっても正しい状態に落ち着く。
- 通知と調査の依頼は、インシデントと同時に table に書く。途中で失敗しても残るので、再試行か 5 分ごとの照合で必ず引き渡す。
- 自動調査の初期値は**無効**である。無効の間も、記録と通知は行う。
- 追加の費用は月 0.01 USD 未満である。

## 2. 構成

```mermaid
flowchart LR
    CW["CloudWatch アラーム 1〜5"] -->|状態の変化| EB["EventBridge rule"]
    SC["Scheduler<br/>5 分ごと"] -->|照合| IH
    EB -->|"alias live"| IH["incident-handler Lambda"]
    IH -->|DescribeAlarms| CW
    IH <--> DB[("インシデント table")]
    IH --> SL["Slack 通知"]
    IH -->|非同期で起動| IV["investigator Lambda"]
    IH -.->|Errors| A6["アラーム 6<br/>受信処理の失敗"]
```

| 場所 | 内容 |
|---|---|
| `apps/incident-handler/` | event の受信、判定、引き渡し |
| `packages/incident-store/` | インシデント table の読み書き。`investigator` と `ops-api` も使う |
| `infra/incident-table.tf` | table |
| `infra/incident-handler.tf` | Lambda、権限、EventBridge rule、定期実行、アラーム 6 |

掲示板の Lambda と table は使わない（S-8）。アラームの名前だけを Terraform から受け取る。

### 起動のしかた

| 起動元 | 入力 | 動かす条件 |
|---|---|---|
| EventBridge | アラーム 1〜5 の `CloudWatch Alarm State Change` | アラームがあるとき（監視が有効なとき） |
| Scheduler（照合） | `{"action":"reconcile"}` | 常に 5 分ごと。**監視が無効でも止めない**（[5 章](#5-回復と完了)の理由） |

## 3. 処理の流れ

```mermaid
sequenceDiagram
    participant S as EventBridge / Scheduler
    participant H as incident-handler
    participant C as CloudWatch
    participant D as インシデント table

    S->>H: アラームの変化、または照合
    loop 書き込みが競合したら、最初からやり直す
        H->>D: 最新のインシデントと設定を読む
        H->>C: アラーム 1〜5 の現在の状態を読む
        H->>H: 作成、集約、再開、完了を判定
        H->>D: 1 つの transaction で、状態、履歴、引き渡しを書く
        Note over H,D: 読んだときから状態が変わっていれば失敗する
    end
    H->>D: 未完了の引き渡しを読む
    loop 引き渡しごと
        H->>D: 担当を確保（条件付き書き込み）
        H->>H: 通知、または調査の起動
        H->>D: 引き渡しを消す
    end
```

### 重複、順序、失敗への対応

| 起こりうること | 対応 |
|---|---|
| 複数のアラームが同時に届く | `LATEST` の `version` を条件に書く。負けた側は読み直し、できたばかりのインシデントに集約する |
| 同じ event が 2 回届く | 履歴の key は時刻とアラーム名なので、同じ item になる。完了した後に届いても、完了より前の発報なら再開しない |
| `OK` が `ALARM` より先に届く | `ALARM` の処理でインシデントを作り、現在の状態がすべて `OK` なら同時に完了にする |
| event が届かない | 照合が現在の状態を見て、作成または完了にする |
| `DescribeAlarms` の結果が event より古い | event の時刻より前の状態なら、event の状態を使う |
| 書いた後、引き渡しの前に落ちる | 引き渡しが table に残り、次の実行が続きを行う |
| 引き渡しの途中で落ちる | 確保は 45 秒で切れ、その後の実行がやり直す |

非同期起動の再試行は 2 回（約 1 分後と、その約 2 分後）、event の有効期間は 5 分とする [1]。何度実行しても結果が同じなので、再試行してよい。

## 4. 作成、集約、再発

未解決のインシデントがあれば、どのアラームもそこにまとめる。なければ、直前のインシデントの完了からの時間で決める。

```mermaid
flowchart TD
    A["アラームが発報"] --> B{"未解決の<br/>インシデント"}
    B -->|あり| G["集約する"]
    B -->|なし| T{"直前の完了から<br/>発報までの時間"}
    T -->|5 分以内| R["同じインシデントを再開<br/>（再調査しない）"]
    T -->|30 分以内| S{"前と同じ<br/>アラーム"}
    S -->|はい| R
    S -->|いいえ| N["新しいインシデント"]
    T -->|30 分超、直前がない| N
```

- 5 分以内なら別のアラームでも再開するのは、1 つの原因で鳴るアラームに数分のずれがあるためである（例: 5xx が収まった直後に外形監視が鳴る）。新規にすると、同じ原因を 2 度調査してしまう。
- 時間は、直前の**完了**から数える。30 分以内の再発を繰り返す間は、同じインシデントが続く。
- 開始時刻は、処理した時刻ではなく、アラームが発報した時刻とする。

## 5. 回復と完了

### 障害の状態

```mermaid
stateDiagram-v2
    [*] --> OPEN: アラームが発報
    OPEN --> OPEN: 別のアラームを集約
    OPEN --> RESOLVED: 5 個すべて OK（RECOVERED）
    OPEN --> RESOLVED: 5 個すべて存在しない（MONITORING_STOPPED）
    RESOLVED --> OPEN: 短時間の再発
    RESOLVED --> [*]: 90 日後に削除
```

| アラーム 1〜5 の現在の状態 | 判定 |
|---|---|
| 5 個すべてが `OK` | 回復。`resolution` は `RECOVERED` |
| 5 個すべてが存在しない | 監視が止められた。`resolution` は `MONITORING_STOPPED` とし、**回復とは区別する** |
| `ALARM` か `INSUFFICIENT_DATA` がある、または一部だけ存在しない | 未解決のまま |

- アラーム 5 は、データがないと `ALARM` になる。`OK` は外形監視が実際に成功したことを示すため、H-10 の「外形監視とアラームの状態」をこの 1 つの条件で判定できる。
- **発報中に監視を無効にした場合**、`OK` の event は届かない。5 分以内の照合が、アラームがないことを見て `MONITORING_STOPPED` で完了にする。照合を監視と一緒に止めると、未解決のまま残るうえ、監視を再開したときに誤って「回復」になるため、常に動かす。
- **アラームの作成直後の `INSUFFICIENT_DATA` → `OK`** は、event を無視する。使うのは、`ALARM` への変化と、`ALARM` から `OK` への変化だけである。
- 監視を無効にしてから 5 分以内に再開すると、照合が停止に気づかないことがある。その場合は、再開後に 5 個すべてが `OK` になった時点で回復とする。外形監視の成功を確かめた後なので、実害はない。

### 調査の状態

作成時に決めるのは、最初の状態だけである。以降は `investigator` が変える（[調査エージェント](investigator.md#調査の状態)）。ただし、作成または開始から 15 分たっても終わらない調査は、`incident-handler` が `FAILED` にする。

| 条件 | `investigation` | `skipReason` | 調査の依頼 |
|---|---|---|---|
| 自動調査が有効 | `PENDING` | なし | 作る |
| 自動調査が無効 | `SKIPPED` | `DISABLED` | 作らない |
| 今月の AI の費用の残りが 1 USD 未満 | `SKIPPED` | `MONTHLY_LIMIT` | 作らない |
| 調査の起動先の環境変数がない（apply の前） | `SKIPPED` | `NOT_CONNECTED` | 作らない |

設定は、インシデントを作るときに 1 回だけ見る。後から有効にしても、すでに作られたインシデントは調査しない。

## 6. データ

table は `shbbs-incidents`（on-demand）。全体の ER 図は[基本設計書](../basic-design.md#52-インシデント-table) 5.2 にある。

| item | `pk` | `sk` | 主な属性 | 削除 |
|---|---|---|---|---|
| インシデント | `INC#{incidentId}` | `META` | `incidentId`、`status`、`openedAt`、`resolvedAt`、`resolution`、`alarmNames`、`investigation`、`skipReason` | 最後の更新の 90 日後 |
| 検知と回復の履歴 | `INC#{incidentId}` | `ALARM#{時刻}#{アラーム名}` | `alarmName`、`state`、`at` | 記録の 90 日後 |
| 最新のインシデント | `CONTROL` | `LATEST` | インシデントと同じ項目（`investigation` を除く）、`version` | しない（常に 1 件） |
| 引き渡し | `CONTROL` | `TASK#{ID}` | `kind`、`incident`、`leaseUntil` | 済んだら消す。残っても 1 日後 |
| 自動調査の設定 | `SETTINGS` | `INVESTIGATION` | `enabled`、`version`、`updatedAt`、`updatedBy` | しない |
| 調査の過程、調査結果 | `INC#{incidentId}` | `STEP#{連番}`、`REPORT` | [調査エージェント](investigator.md#10-記録) 10 章 | 記録の 90 日後 |
| 終わっていない調査 | `CONTROL` | `ACTIVE#{incidentId}` | `incidentId`、`deadline` | 終わったら消す。残っても 7 日後 |
| 月の AI 費用 | `CONTROL` | `USAGE#{年月（UTC）}` | `spentMicroUsd` | しない（月に 1 件） |

- ID は UUIDv7、時刻は ISO 8601（UTC、ミリ秒まで）である。
- 一覧は GSI1 の `gsi1pk = INCIDENTS` を降順に読む。`gsi1sk` は `{openedAt}#{incidentId}` である。
- `LATEST` は、未解決の 1 件を示すとともに、再発の判定と排他制御に使う。インシデントを変える書き込みは、必ず `version` を 1 つ進める。
- `SETTINGS` がない場合や、`enabled` が `true` 以外の場合は「無効」とみなす。Terraform では作らず、[管理画面](ops-console.md#5-自動調査の切り替え)が書く。
- 手動の疎通確認は、`trigger = MANUAL`、`status = RESOLVED` のインシデントとして一覧に残る。障害ではないので、画面では区別して表示する。
- TTL による削除は、期限から数日遅れることがある [2]。
- 記録するのはアラームの名前、状態、時刻だけである。event の `reason` や、投稿、利用者の情報は、table にも log にも入れない。

## 7. 通知と調査への引き渡し

| `kind` | 作るとき | 引き渡し先 |
|---|---|---|
| `OPENED` | インシデントの作成 | [通知](notification.md) |
| `REOPENED` | 再発による再開 | 同上 |
| `RESOLVED` | 完了（`resolution` で回復か監視の停止かを区別） | 同上 |
| `INVESTIGATION_SKIPPED` | 依頼した後、開始の時点で調査しないと決まった | 同上 |
| `INVESTIGATION_FAILED` | 依頼した調査が 15 分たっても始まらない | 同上 |
| `INVESTIGATE` | 調査を行うインシデントの作成 | [調査](investigator.md) |

- 引き渡し先は `apps/incident-handler/src/index.ts` の `notify` と `startInvestigation` で渡す。`startInvestigation` がない間は、調査を依頼しない。
- 引き渡しにはインシデントの内容の写しが入るので、通知の文面を作るために読み直さなくてよい。
- 1 つの引き渡しが失敗しても、残りは続ける。最後に例外を投げ、再試行とアラーム 6 につなげる。
- **引き渡しは「少なくとも 1 回」である**。同時の実行では 1 回になるが、相手を呼んだ直後に落ちると、もう 1 度呼ぶ。通知はまれな重複を許容する。調査は、`investigator` が `PENDING` → `RUNNING` を条件付きで書き、失敗したら何もせず終わることで 1 回に保つ。

## 8. log

`/aws/lambda/shbbs-incident-handler` に出す。保持期間は 14 日である。

| `event` | level | 主な項目 |
|---|---|---|
| `incident_opened`、`incident_reopened`、`incident_resolved` | INFO | `incidentId`、`alarmNames`、`resolution`、`skipReason` |
| `alarm_ignored` | INFO | `alarmName`、`state` |
| `notification_sent` | INFO | `kind`、`incidentId` |
| `investigation_requested` | INFO | `incidentId` |
| `investigation_abandoned` | ERROR | `incidentId`、`previous`（`PENDING` か `RUNNING`） |
| `investigation_abandon_failed` | ERROR | `error`（放置された調査の確認の失敗） |
| `notification_not_connected` | INFO | `kind`、`incidentId`（通知先の環境変数がないとき） |
| `task_failed` | ERROR | `kind`、`incidentId`、`error` |
| `incident_handler_failed` | ERROR | `error` |

何も変わらない照合では、log を出さない。

## 9. Lambda と権限

timeout は 30 秒、memory は 256 MB である。

| 主体 | 権限 |
|---|---|
| `incident-handler` | 自分の log への書き込み、インシデント table の読み書き（`GetItem`、`Query`、`PutItem`、`UpdateItem`、`DeleteItem`）、`DescribeAlarms`、通知用の topic への送信、`investigator` の alias `live` の起動、起動の失敗の event bus への記録 |
| EventBridge、Scheduler | `incident-handler` の alias `live` の起動 |

`DescribeAlarms` は、同じアカウントとリージョンのアラームの読み取りである。

### アラーム 6

| 名前 | metric | データがないとき |
|---|---|---|
| `shbbs-incident-handler-errors` | `AWS/Lambda` の `Errors`（`incident-handler`） | 正常 |

- `incident_alarms` には入れない。入れると、自分の失敗でインシデントを作ろうとする。
- `monitoring_enabled` に関係なく作る。照合が常に動くためである。
- 直近 15 分に 1 回でもエラーがあれば `ALARM` を保つ。通知は EventBridge が行う（[通知](notification.md#5-失敗の通知s-9)）。

## 10. 適用の順序

| 順序 | 結果 |
|---|---|
| マージ → UW-2 | まとめて作られ、UW-2 のデプロイでコードが入る |
| UW-2 → マージ | デプロイは、登録のない `incident-handler` を無視する。次の apply（UW-7）で作られ、その後のデプロイでコードが入る |

デプロイ前の仮のコードは何もせず、エラーにもならない。**監視は、`incident-handler` のデプロイ後に有効にする**。先に有効にすると、発報しても記録されない（デプロイ後の照合で、続いている障害だけは記録される）。

## 11. 費用

単価は[基本設計書](../basic-design.md#11-費用の試算) 11 章と同じである。

| 項目 | 月間の量 | 月額（USD） |
|---|---|---|
| 照合の読み取り | 8,760 回 × 約 3 RRU | 約 0.004 |
| インシデントの書き込み | 1 件あたり数十 WRU | 0.001 未満 |
| Lambda、Scheduler、`DescribeAlarms`、log | 無料枠の範囲 | 0 |
| アラーム 6 | 全体で計 7 個（無料枠は 10 個） | 0 |

## 12. テスト

| 対象 | 方法 |
|---|---|
| 作成、集約、再発、回復、監視の停止、自動調査の停止 | 判定の関数の単体テスト |
| 同時の event、重複、順序の入れ替わり、途中の失敗と再試行 | メモリ上の store を使う handler の単体テスト |
| table への条件付き書き込み | 実際の SDK に偽の応答を返す単体テスト。作成時には DynamoDB Local でも、同時の実行を含めて確認した |
| Terraform | `npm run check:infra` |
| 実際の event、権限、定期実行 | AWS 上で確認した（[結合テスト仕様書](../../test/integration-test-spec.xlsx)） |
| インシデントの作成から回復まで、TTL による実際の削除 | 未確認。実際の障害が起きたときと、保持期間の後に確かめる |

## 13. 出典

確認日はすべて 2026-12-28。

| 番号 | 内容 | URL |
|---|---|---|
| 1 | Lambda の非同期起動の再試行 | <https://docs.aws.amazon.com/lambda/latest/dg/invocation-async-error-handling.html> |
| 2 | DynamoDB の TTL | <https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/TTL.html> |
| 3 | アラームの event | <https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/cloudwatch-and-eventbridge.html> |
| 4 | `DescribeAlarms` | <https://docs.aws.amazon.com/AmazonCloudWatch/latest/APIReference/API_DescribeAlarms.html> |
