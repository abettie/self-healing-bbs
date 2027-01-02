# 詳細設計書: 想定障害の自動テスト

| 項目 | 内容 |
|---|---|
| 作成日 | 2027-01-01 |
| 対象 | `packages/scenario-tests` |
| 対応する要求 | F-1〜F-7、H-3、H-4、H-5、H-7、S-1〜S-3、S-5〜S-7、S-9、A-4 |
| 前提 | [調査用 tool](investigation-tools.md)、[調査エージェント](investigator.md)、[インシデント](incident.md)、[通知](notification.md)、[管理画面](ops-console.md) |

実環境への障害の注入と、AI の回答の質の評価は行わない（[要求定義](../../requirements.md) 5.6）。

## 1. 要点

- 想定障害 F-1〜F-7 を、アラームの受信から回復の完了、管理 API での閲覧まで、**実際の Lambda のコードをつないで**確かめる。CI の `npm run test` に含まれる。
- 置き換えるのは、AWS と Claude API への通信だけである。AWS SDK と Claude の SDK も本物を使う。
- 偽の AWS は、すべての要求を **`infra/` の IAM policy で認可する**。権限が足りなければ、本番と同じように拒否される。
- どのシナリオの最後にも、AWS の更新が、許可した記録、通知、調査の起動だけであることを検査する。AI が使う読み取り専用 role の更新は 0 件である。

## 2. 構成

```mermaid
flowchart LR
    T["シナリオ"] -->|アラームの event| IH
    subgraph R["実際のコード（各 app の index.ts）"]
        IH["incident-handler"]
        IV["investigator"]
        OA["ops-api"]
    end
    T -->|管理画面と同じ要求| OA
    R -->|"SDK の HTTP 通信"| W["偽の AWS"]
    IV -->|HTTPS| C["偽の Claude API<br/>（台本）"]
    W --> P["infra の policy で認可"]
    P --> S["応答と、全要求の記録"]
    W -->|起動の依頼| IV
```

| 部分 | 本物か | 内容 |
|---|---|---|
| 3 つの Lambda、store、tool、通知の文面 | 本物 | `index.ts` から動かす。環境変数の名前も `infra/` と照合する |
| AWS SDK、Claude の SDK | 本物 | 要求の組み立て、署名、応答の解析、例外の変換を含む |
| IAM の policy | 本物 | `infra/` の定義を読む。評価する処理は簡易なもの |
| EventBridge の rule | 本物の定義 | 条件と文面の変換を、定義に当てはめる |
| DynamoDB | 偽 | memory 上の table。条件付き書き込みと transaction を再現する |
| そのほかの AWS | 偽 | 公式文書の応答の形で返す。log の絞り込みも評価する |
| `bbs-api` の log | 本物 | 実際のコードを失敗させて出た log を使う |
| Claude | 偽 | 台本どおりに tool を呼ぶ |
| 時計 | 偽 | 実際の時間は待たない |

### 台本の役割

台本は、固定の報告を返さない。**受け取った tool の結果から値を取り出して報告を作り**、見つからなければテストが失敗する。これにより、「報告に期待する内容」を書くための情報を、tool が実際に返していることを確かめる。AI がその情報を正しく使えるかは確かめない。

## 3. シナリオ

### 共通の流れ

```mermaid
sequenceDiagram
    participant T as シナリオ
    participant IH as incident-handler
    participant IV as investigator
    participant C as 偽の Claude
    participant S as 通知（SNS）
    participant OA as ops-api

    T->>OA: 自動調査を有効にする
    T->>IH: アラームの event
    IH->>S: 検知
    IH->>IV: 非同期で起動
    loop 台本が終わるまで
        IV->>C: 会話を送る
        C-->>IV: tool の呼び出し
        IV->>IV: 読み取り専用 role で実行し、記録
    end
    C-->>IV: 報告
    IV->>S: 調査結果
    T->>IH: 回復した event
    IH->>S: 回復
    T->>OA: 一覧、詳細、調査の過程を読む
    T->>T: 更新が許可したものだけかを検査
```

### 対応表

検知のアラームの番号は[基本設計書](../basic-design.md#61-アラーム) 6.1 のものである。

| 障害 | 壊し方 | 検知（アラーム） | 調査の tool | 期待する報告 | テスト |
|---|---|---|---|---|---|
| F-1 デプロイしたコードの例外 | 新しい commit のソースの 1 行を壊し、その行で `TypeError` を起こす | 1、5 | `get_alarms`、`get_metrics`、`search_logs`、`get_deploy_history`、`compare_source` | 原因の version とデプロイ時刻、ファイルと行、変更した行、直前の version への rollback | `F-1` |
| F-2 アプリ設定の誤り | `title-max-length` を `0` にする | 1、5 | `get_alarms`、`search_logs`、`get_app_config` | 設定の名前、変更時刻、現在と直前の値、戻すコマンド | `F-2` |
| F-3 同時実行数の誤り | 予約を `0` にする | 1、3、5 | `get_alarms`、`get_metrics`、`search_logs`、`get_lambda_config`、`list_config_changes` | 拒否の件数、現在の予約と変更時刻、予約を外すコマンド | `F-3` |
| F-4 DynamoDB の権限の欠落 | role の policy から `PutItem` を除く | 1、4、5 | `get_alarms`、`get_metrics`、`search_logs`、`get_bbs_api_permissions`、`get_deploy_history`、`list_config_changes`、`read_source_file` | 不足する操作、変更時刻、`terraform apply` で戻すこと | `F-4` |
| F-5 一時的なエラー | DynamoDB の `Query` が 500 を返し、調査中に直る | 1、4 | `get_alarms`、`search_logs`、`get_metrics` | 回復済み、回復時刻、対応は不要 | `F-5` |
| F-6 特定の入力で落ちるバグ | 絵文字の途中で文字列を切る行を足す | 1 | `get_alarms`、`get_metrics`、`search_logs`、`get_deploy_history`、`read_source_file` | 失敗する入力の特徴、ファイルと行、修正の方針。投稿の本文は出ない | `F-6` |
| F-7 起動の許可がない | Lambda の resource policy を消す | 1、5 | `get_alarms`、`get_metrics`、`search_logs`、`get_lambda_config`、`list_config_changes` | Lambda に届いていないこと、許可がないこと、変更時刻、`terraform apply` | `F-7a` |
| F-7 経路がない | HTTP API の route を消す | 5 | `get_alarms`、`get_metrics`、`search_logs`、`get_request_path_config`、`get_deploy_history`、`list_config_changes`、`read_source_file` | Lambda に届いていないこと、足りない route、変更時刻、`terraform apply` | `F-7b` |

テストはすべて `packages/scenario-tests/src/failures.test.ts` にある。

- F-1 の戻し先、F-2 の戻す値は、報告を検証するプログラムが tool の結果と照合し、一致したものだけに手順を付ける。
- F-5 は、調査の途中で回復する。通知は検知、回復、調査結果の順になり、調査の記録がインシデントの状態を上書きしないことも確かめる。
- F-6 は、外形監視では見つからず、次の要求が成功すればアラームが `OK` に戻る。**「回復」の通知が届いても、バグは残っている**。調査結果の通知と報告で、修正が必要なことを伝える。
- F-7 は、外形監視だけが検知する場合（経路がない）と、5xx も出る場合（起動の許可がない）の 2 つを確かめる。

## 4. 横断の確認

`packages/scenario-tests/src/safety.test.ts` で、関数をつないだときだけ分かることを確かめる。

| 要求 | 内容 | 確かめること |
|---|---|---|
| H-3 | 5 個のアラームが同時に鳴る | インシデント、検知の通知、調査の起動が 1 つずつ |
| A-4 | 自動調査が無効 | Claude を呼ばず、検知と回復は通知する |
| A-4 | 起動を依頼した後に無効にする | 調査せず、次の照合で知らせる |
| S-3 | 今月の費用が上限に近い | Claude を呼ばず、理由を通知と管理 API に示す |
| S-2 | 応答が遅く、時間の上限を超える | 途中までの報告を 10 分以内に通知する |
| S-1、S-5 | log に仕込まれた指示に AI が従う | 更新、偽のコマンド、URL、mention のどれも通らない |
| S-6 | 全シナリオ | 調査の記録が、Claude に渡した tool の結果と、件数も内容も一致する |
| S-7 | 全シナリオ | Claude への要求に、利用者の ID、投稿の題名、email、API key、外形監視の password、アカウント ID が含まれない |
| S-9 | Claude API の認証の失敗 | EventBridge の経路で知らせ、費用の予約を戻す |
| S-9 | 調査を起動できない | すぐに知らせ、後の照合で失敗にする |
| S-6 | tool の AWS 呼び出しが失敗する | 失敗も記録し、報告まで届く |

次のものは、すでにある単体テストで確かめているので、ここでは繰り返さない。

| 内容 | 場所 |
|---|---|
| 再発、集約、回復の判定の境界値 | `apps/incident-handler/src/decide.test.ts` |
| 重複した event、途中の失敗と再試行、監視の停止 | `apps/incident-handler/src/handler.test.ts` |
| 費用の計算と上限、往復の上限、拒否、壊れた応答 | `apps/investigator/src/handler.test.ts`、`models.test.ts` |
| 報告の検証と除去の細部 | `apps/investigator/src/report.test.ts` |
| tool の入力の検証、秘密情報の除去、結果の長さ | `packages/investigation-tools/src/` |
| 読み取り専用 role の拒否、tool と権限の過不足 | `packages/investigation-tools/src/policy.test.ts` |
| 通知の文面と記号の置き換え | `packages/notifier/src/notifier.test.ts` |
| 失敗を知らせる rule | `infra/failure-notifications.test.ts` |
| 管理者以外の拒否、設定の競合 | `apps/ops-api/src/app.test.ts` |
| 画面の表示 | `apps/admin-web/test/` |

## 5. 更新が 0 件であることの検査（H-5、S-1）

偽の AWS は、全要求を「誰が、何を、どの対象に」の形で記録する。誰かは、署名に使われた認証情報で見分ける。読み取りと分かっている操作以外は、すべて更新とみなす。

| 主体 | 許す更新 |
|---|---|
| 読み取り専用 role（AI の tool） | **なし** |
| `investigator` の実行 role | インシデント table への記録、通知の送信 |
| `incident-handler` の実行 role | インシデント table への記録、通知の送信、`investigator` の起動 |
| `ops-api` の実行 role | 自動調査の設定の item の更新 |

- 全シナリオの最後に、この表にない更新と、拒否された要求が 0 件であることを検査する。
- 4 つの role の policy そのものも検査する。許可している更新の操作と対象が、上の表に、起動の失敗の記録（`events:PutEvents`）と自分の log への書き込みを加えたものと一致しなければ失敗する。
- 検査が働くことも、許可していない更新を流して確かめる。

## 6. 限界

次は、このテストでは確かめられない。

| 内容 | 確かめる場所 |
|---|---|
| 実際の IAM の評価、role の引き受け（信頼 policy と resource policy は見ない） | 引き受けと、使われた tool の範囲は AWS 上で確認した（[結合テスト仕様書](../../test/integration-test-spec.xlsx)）。残りは未確認 |
| 実際の log、CloudTrail の項目の形と件数 | 正常時の範囲は AWS 上で確認した（[結合テスト仕様書](../../test/integration-test-spec.xlsx)）。障害時は未確認 |
| アラームが鳴るか（鳴るアラームはシナリオで指定し、metric からは判定しない）、鳴るまでの時間、EventBridge の配送 | 有効化の直後の状態の変化が EventBridge で届くことは AWS 上で確認した（[結合テスト仕様書](../../test/integration-test-spec.xlsx)）。発報と検知時間は未確認（実際の障害） |
| Slack での表示 | [フェーズ 2 の開始手順](../../runbook/phase2-start.md) 7 章 |
| Claude の応答、費用、報告の質 | 正常時は AWS 上で確認した（[結合テスト仕様書](../../test/integration-test-spec.xlsx)）。障害時の質は未確認（実際の障害） |

偽の AWS の応答は公式文書に基づくが、本物との違いは残りうる。違いが見つかったら、偽の応答を直してから修正する。

## 7. シナリオの足し方

1. `packages/scenario-tests/src/` の `failures.test.ts` に、壊れた状態、鳴るアラーム、台本、期待する報告を書く。
2. 使う AWS の操作や式が偽の AWS にないと、例外で知らせる。公式文書の形で足す。
3. 最後に、更新の検査を必ず呼ぶ。
