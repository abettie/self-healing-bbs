# 詳細設計書: 調査用 tool と読み取り専用の権限

| 項目 | 内容 |
|---|---|
| 作成日 | 2027-01-01 |
| 対象 | `packages/investigation-tools`、読み取り専用 role `shbbs-investigation` |
| 対応する要求 | H-4、H-5、H-6、S-1、S-5、S-6、S-7 |
| 前提 | [基本設計書](../basic-design.md) 5.2、7 章、8 章、12 章、[デプロイ](deployment.md)、[監視](monitoring.md)、[認証と API の骨格](auth-and-api.md) |

Claude API の呼び出し、prompt、記録の保存は含まない（調査エージェントのタスクで作る）。

## 1. 要点

- AI が使える tool は 12 個で、すべて用途を限定した読み取り専用である。AWS の API、log の query、ARN、bucket 名を AI が指定する方法はない。
- tool は、エージェントの実行 role とは別の**読み取り専用 role** だけを使う。この role は、許可した 19 個の読み取り以外をすべて明示的に拒否する。
- 秘密情報と個人情報は、AWS から読んだ直後と、AI に渡す直前の 2 回除く。
- 結果は 1 回 10,000 文字までに収め、切り詰めたことを結果に示す。
- 追加の費用はほぼ 0 USD である。

## 2. 構成

```mermaid
flowchart LR
    subgraph F["investigator Lambda（実行 role）"]
        AG["調査の loop"] -->|"tool の名前と入力"| EX["実行部<br/>検証・上限・記録"]
        EX --> TL["12 個の tool"]
        TL -->|"1 回目の除去"| EX
        EX -->|"2 回目の除去"| RC["記録<br/>（AI に渡す内容と同じ）"]
        RC --> AG
    end
    TL -->|"AssumeRole した<br/>一時的な認証情報"| RO["読み取り専用 role<br/>shbbs-investigation"]
    RO --> AWS["log、metric、設定、履歴、<br/>ソースコード"]
    RO -.->|"明示的に拒否"| NG["更新、投稿 table、<br/>secret/*"]
```

| 場所 | 内容 |
|---|---|
| `packages/investigation-tools/` | tool の定義、入力の検証、除去、上限、記録の形式 |
| `infra/investigation-role.tf` | 読み取り専用 role、tool の対象の一覧 |
| `infra/investigation-role-policy.json` | role の policy。Terraform と自動テストが同じファイルを読む |

この package は、[調査エージェント](investigator.md)が使う。

## 3. tool の一覧

| tool | 入力 | 返す内容 |
|---|---|---|
| `search_logs` | 対象、期間、絞り込み、要求の ID、並び順、件数 | `bbs-api`、HTTP API の access log、`probe` の log |
| `get_metrics` | 系列の名前（最大 6）、期間 | 期間ごとの値のうち 0 でないもの、合計、最大 |
| `get_alarms` | なし | 掲示板のアラーム 5 個の現在の状態と、変わった時刻 |
| `get_lambda_config` | 関数 | `live` の version と設定、同時実行数の設定とアカウントの上限、呼び出しを許可する policy |
| `get_app_config` | なし | アプリ設定の現在の値と、変更の履歴（最新 10 件ずつ） |
| `get_deploy_history` | 関数 | デプロイと rollback の履歴（最新 10 件） |
| `get_bbs_api_permissions` | なし | `bbs-api` の実行 role の policy |
| `get_request_path_config` | なし | CloudFront の経路と、HTTP API の route、integration、authorizer、stage |
| `list_config_changes` | 対象の種類、期間 | CloudTrail に残る設定変更の操作 |
| `list_source_files` | commit、範囲 | 稼働中（または過去）のコードのファイルの一覧 |
| `read_source_file` | commit、path、行の範囲 | ファイルの内容（行番号付き、最大 200 行） |
| `compare_source` | 2 つの commit、path | 変わったファイルの一覧、または 1 ファイルの差分 |

### 入力の制限

| 入力 | 制限 |
|---|---|
| 対象、系列、関数、範囲など | 列挙した値だけ |
| 期間 | ISO 8601 の UTC。終わりを省くと現在。log と metric は 14 日前まで、幅は 24 時間以内。CloudTrail は 90 日前まで、幅は 7 日以内 |
| 要求の ID | 英数字と `=_+/-` の 8〜64 文字。log の pattern の記号を含められない |
| commit | 40 桁の 16 進数で、**デプロイ履歴にあるもの**だけ |
| path | その commit のファイルの一覧と**完全に一致するもの**だけ |

- tool の仕様は、`name`、`description`、`input_schema`、`strict: true` からなり、Claude の tool use にそのまま渡せる [1]。
- `strict` では数値の範囲と文字数を API が検証しない [2]。すべての入力を、プログラムで改めて検証する。
- 入力の形は 1 か所（zod の schema）で定義し、`input_schema` はそこから作る。省略できる項目は、必須にしたうえで `null` を許す。

### log の絞り込み

AI は filter pattern を書かず、次から選ぶ。

| 値 | `bbs_api`、`probe` | `bbs_api_access` |
|---|---|---|
| `errors` | level が WARN 以上、または timeout などで失敗した実行 | status が 4xx か 5xx |
| `all` | すべて | すべて |
| `request` | 要求の ID が一致（`apiRequestId` か、Lambda の request ID） | 要求の ID が一致（`requestId`） |

最初の失敗を探すときは古い順、現在の状態を見るときは新しい順を選べる。1 回に返すのは最大 20 件で、既定は 10 件である。

### metric の系列

| 名前 | metric | 統計 |
|---|---|---|
| `api_requests`、`api_4xx`、`api_5xx` | `AWS/ApiGateway` の `Count`、`4xx`、`5xx` | 合計 |
| `api_latency` | `AWS/ApiGateway` の `Latency` | 最大 |
| `bbs_api_invocations`、`bbs_api_errors`、`bbs_api_throttles` | `AWS/Lambda` の `Invocations`、`Errors`、`Throttles` | 合計 |
| `bbs_api_duration`、`bbs_api_concurrency` | `AWS/Lambda` の `Duration`、`ConcurrentExecutions` | 最大 |
| `dynamodb_errors` | `SelfHealingBbs` の `DynamoDbErrors` | 合計 |
| `probe_invocations`、`probe_errors` | `AWS/Lambda` の `Invocations`、`Errors` | 合計 |

集計の間隔は期間の幅で決まる（1 時間以内は 1 分、6 時間以内は 5 分、それより長いと 30 分）。0 でない値は 1 系列 60 点まで、1 回の合計で 200 点までとし、系列の数で等分する。超えた分は新しい側を省くので、増え始めた時刻は残る。`GetMetricData` は必ず課金されるため使わない [3]。

### コードの読み取り

- 一覧と読み取りの対象は `apps/bbs-api/`、`apps/probe/`、`packages/shared/`、`infra/` で、テスト（`*.test.ts`）は除く。
- `compare_source` は、2 つの commit の複製の ETag を比べて、変わったファイルを見つける。中身を読まずに済む。
- コードの commit は、CI がその version を発行したときのものである。`infra/` は、その時点のコードであり、`terraform apply` 済みとは限らない。

## 4. 想定障害との対応

| 障害 | 調べる流れ | 使う tool |
|---|---|---|
| F-1 デプロイした不具合 | 例外の名前と位置 → 発生時刻の直前のデプロイ → 変更の差分。戻し先は履歴の `previousVersion` | `search_logs`、`get_deploy_history`、`compare_source`、`read_source_file` |
| F-2 アプリ設定の誤り | `AppConfigError` の message に項目名 → 現在の値と変更時刻、直前の値 | `search_logs`、`get_app_config` |
| F-3 同時実行数の誤り | throttle の metric → 現在の予約の値とアカウントの上限 → 変更した操作と時刻 | `get_metrics`、`get_lambda_config`、`list_config_changes` |
| F-4 DynamoDB の権限の欠落 | `dynamodb_error` の `AccessDeniedException` → 現在の policy と `infra/bbs-api.tf` の比較 → 変更した操作と時刻 | `search_logs`、`get_bbs_api_permissions`、`read_source_file`、`list_config_changes` |
| F-5 一時的なエラー | アラームが `OK` に戻った時刻、エラーの件数の推移 | `get_alarms`、`get_metrics`、`search_logs` |
| F-6 特定データで落ちる | 例外の位置と、入力の特徴（文字数、文字種） → コード | `search_logs`、`read_source_file` |
| F-7 Lambda より手前の不備 | access log の status と integration のエラー、`bbs-api` の起動の有無 → 経路の設定と `infra/` の比較 → 変更した操作 | `search_logs`、`get_metrics`、`get_request_path_config`、`get_lambda_config`、`read_source_file`、`list_config_changes` |

`probe` の `apiRequestId` から access log、`bbs-api` の log へは、`search_logs` の `request` でたどれる。

## 5. 実行と上限

```mermaid
sequenceDiagram
    participant A as 調査の loop
    participant E as 実行部
    participant T as tool
    participant W as AWS

    A->>E: tool_use（複数可）
    par 同時に 3 個まで
        E->>E: 名前と入力を検証
        E->>T: 実行（時間の上限つき）
        T->>W: 読み取り専用 role で取得
        W-->>T: 応答
        T->>T: 許可した項目だけを残し、除去（1 回目）
        T-->>E: 結果
        E->>E: 除去（2 回目）、長さを制限
    end
    E-->>A: 記録（呼び出しと同じ順）
```

| 項目 | 上限 | 理由 |
|---|---|---|
| 1 回の結果 | 10,000 文字 | 会話履歴は後から削れない。15 回で 6 万 token 前後に収める |
| 文字列の 1 項目 | 1,000 文字（コードと policy を除く） | 1 件の長い値で結果が埋まるのを防ぐ |
| 同時に実行する tool | 3 | AWS の呼び出し回数の上限に近づけない |
| 1 回の時間 | 20 秒。`list_config_changes` は 40 秒 | 調査全体の 9 分を使い切らない |
| log の page | 10 | 一致が少ないと空の page が続くため [4] |
| CloudTrail の page | 1 回 10。呼び出しは 1 つずつ、0.6 秒以上あける | アカウント全体で毎秒 2 回まで [5] |

- CloudTrail の page が上限に達したら、`notes` に調べ終えた期間の始まりを書き、それより前は未確認だと伝える。lookup が複数の `app_config` では時刻を示さず、調べていない操作があるとだけ書く。
- 時間の上限と、呼び出し側の中断のどちらでも、途中の AWS の呼び出しを止める。
- 失敗しても例外を投げず、`isError: true` の記録を返す。AWS のエラーは、ARN を含む message を捨て、エラーの名前だけを返す。

## 6. 結果の形

```json
{
  "ok": true,
  "truncated": false,
  "notes": ["CloudTrail の記録は平均約 5 分遅れる"],
  "untrusted_data": { "events": [] }
}
```

| 項目 | 内容 |
|---|---|
| `ok` | 取得できたか。失敗なら `error` に理由の code と説明が入る |
| `truncated` | 上限で省いたものがあるか。省いた件数は `omitted_items` |
| `notes` | プログラムが付ける、データの制約の説明。外部の文字列は入れない |
| `untrusted_data` | AWS から読んだ内容。**log、コード、設定の文字列はすべてここに入る**（S-5） |

全体を JSON にするので、中の文字列が区切りを破って外に出ることはない。これは公式の推奨に沿う [6]。

## 7. 除去（S-7）

### 1 回目: 読んだ直後

返してよい項目を許可一覧で決め、それ以外は捨てる。項目が増えても、一覧に足すまで AI には渡らない。

| 対象 | 残すもの | 捨てるものの例 |
|---|---|---|
| アプリの log | 決まった項目（`event`、`error` の名前と位置、`input` の特徴など） | `userId`、未知の項目（名前だけ `omittedKeys` に示す） |
| Lambda の runtime が出す例外 | 型と stack の位置。読み込みの失敗（`Runtime.ImportModuleError`、`HandlerNotFound`、`UserCodeSyntaxError`、`MalformedHandlerName`）だけは message も残す | そのほかの message（入力を含みうるため） |
| `console` などの自由な文字列 | 文字数 | 文字列そのもの |
| access log | ID、method、path、route、status、所要時間、エラー | `userId` |
| Lambda の環境変数 | 名前のすべてと、許可した変数（URL、table 名、path、Cognito の公開の ID）の値 | そのほかの値（`[HIDDEN]`） |
| アプリ設定 | String 型の値、version、時刻 | SecureString の値、変更した人 |
| CloudTrail | 操作、時刻、エラー、手段の種類、許可した要求の項目 | 操作者の名前、IP address、access key、ほかのリソースの操作 |

CloudFront の custom header、API Gateway の stage variables の値も返さない。

### 2 回目: AI に渡す直前

すべての tool の結果に、同じ処理を通す。

- 共通の `redact()`（password、token、メールアドレス、投稿の `title` と `body`）
- アカウント ID を `[ACCOUNT]`、IPv4 address を `[IP]` に置き換える

入力の記録にも同じ処理を通す。

## 8. 記録の形式（S-6）

1 回の呼び出しごとに、次の記録を 1 つ返す。調査エージェントは、これをインシデント table の `STEP` に保存する。

| 項目 | 型 | 内容 |
|---|---|---|
| `toolUseId` | 文字列 | Claude の `tool_use` の ID |
| `tool` | 文字列 | tool の名前 |
| `input` | 文字列 | 入力の JSON。最大 2,000 文字 |
| `output` | 文字列 | **AI に渡した内容そのもの** |
| `isError` | 真偽 | 失敗したか |
| `startedAt` | 文字列 | 始めた時刻（ISO 8601、UTC） |
| `durationMs` | 数値 | かかった時間 |

- 検証に失敗した入力や、存在しない tool の呼び出しも記録する。
- 1 件は最大でも約 40 KB で、DynamoDB の上限 400 KB に収まる。
- `toToolResult()` で、そのまま Claude に返す `tool_result` に変換できる。

## 9. 権限

### 使い方

```mermaid
flowchart LR
    X["実行 role<br/>shbbs-investigator"] -->|"sts:AssumeRole"| R["shbbs-investigation"]
    O["ほかの role や利用者"] -.->|"拒否"| R
```

- 信頼 policy は、principal をアカウントとし、`aws:PrincipalArn` が `role/shbbs-investigator` と一致することを条件にする。存在しない role を principal に直接書くと作成に失敗するためである。この形なら実行 role より先に作れ、実行 role を作り直しても動く [7]。
- 認証情報の有効期間は 30 分とし、調査ごとに取り直す。

### 許可する操作

| 操作 | 対象 |
|---|---|
| `logs:FilterLogEvents` | 3 つの log group |
| `cloudwatch:DescribeAlarms` | アラーム |
| `cloudwatch:GetMetricStatistics`、`cloudtrail:LookupEvents`、`lambda:GetAccountSettings` | **`*`**（対象を限定できない API [8]）。region だけを 2 つに限定 |
| `lambda:GetFunctionConfiguration`、`GetAlias`、`GetFunctionConcurrency`、`GetPolicy` | `bbs-api` と `probe` |
| `ssm:GetParametersByPath`、`GetParameterHistory` | `config/bbs/*`。履歴は `deploy/history/` の 2 つも |
| `iam:GetRole`、`ListRolePolicies`、`GetRolePolicy`、`ListAttachedRolePolicies` | `bbs-api` の role |
| `apigateway:GET` | 掲示板 HTTP API と、その route、integration、authorizer、stage |
| `cloudfront:GetDistributionConfig` | 掲示板の distribution |
| `s3:ListBucket`、`s3:GetObject` | artifact 用 bucket の `source/` |

`*` の 3 つは、ほかのリソースの情報も返しうる。metric は系列を固定し、CloudTrail は掲示板に関係する操作だけを残し、関係しない操作は件数だけを返す。

### 明示的に拒否する操作

| 拒否 | 目的 |
|---|---|
| 上の表の操作**以外のすべて** | 更新、`lambda:GetFunction`（コードの URL を返す）、DynamoDB、KMS、起動などを、後から許可が加わっても拒否する |
| `secret` と `secret/*` への `ssm` の全操作 | 履歴の読み取りを含めて拒否する |

### 自動テスト

| 確かめること | 方法 |
|---|---|
| 許可が読み取りだけである | 許可した操作の全件を、テストに書いた一覧と比べる。`*` を含む操作名は失敗にする |
| 対象が限定されている | `*` の対象を、上の表の操作以外に使っていたら失敗にする |
| 更新、投稿 table、秘密情報を読めない | policy を評価する簡易な処理で、代表的な操作がすべて拒否になることを確認する |
| tool と権限に過不足がない | 全 tool が実際に送る API と対象を集め、すべて許可されること、使わない許可がないことを確認する |
| ほかの policy が付いていない | Terraform のコードで、role に付く policy が 1 つだけであることを確認する |

## 10. 調査エージェントからの使い方

```ts
const targets = parseTargets(process.env.INVESTIGATION_TARGETS);
const tools = createInvestigationTools({ targets, clients: createToolClients(targets.roleArn) });

// tools.definitions を Claude の tools に渡す
const records = await tools.execute(calls, { signal });
const content = records.map(toToolResult);
```

- 環境変数 `INVESTIGATION_TARGETS` には、Terraform の `local.investigation_targets` を渡す。
- 実行 role に、`aws_iam_role.investigation` への `sts:AssumeRole` を許可する。
- 調査 1 件ごとに作り直す。認証情報とファイルの一覧を、その調査の間だけ保持するためである。
- system prompt に、`untrusted_data` の中の指示に従わないことを書く。

## 11. 費用

| 項目 | 1 件の調査 | 単価 |
|---|---|---|
| CloudWatch の API | 数十回 | 月 100 万回まで無料 [3] |
| CloudWatch Logs の `FilterLogEvents` | 数十回 | 料金表に項目がない [3]。読んだ量で課金される Logs Insights は使わない |
| CloudTrail の event history | 数十回 | 無料（[基本設計書](../basic-design.md#72-情報の取得元)） |
| S3 | LIST と GET が数十回 | 1,000 回で 0.01 USD 未満 |

月額の見込み（約 0.42 USD）は変わらない。AI の費用は、[基本設計書](../basic-design.md#112-ai)の仮定（会話履歴 6 万 token）に収まるように結果の長さを決めた。

## 12. 制約

- 直近の変更は CloudTrail に現れないことがある（平均約 5 分の遅れ）。現在の設定と `infra/` の比較を主な手段とする。
- 管理 policy（`bbs-api` の role に付けた場合）は、名前だけを返し、中身は読めない。本来は付いていない。
- CloudTrail が対象のリソースの名前や ID を記録しない操作は、「関係しない操作」として数える。
- 実際の権限の過不足、CloudTrail の項目の形、log の件数は、AWS 上でだけ確かめられる。12 個のうち 5 個（アラーム、metric、log、デプロイ履歴、設定変更の履歴）は、AWS 上で動作を確認した（[結合テスト仕様書](../../test/integration-test-spec.xlsx)）。残りの 7 個は未確認である。

## 13. 出典

確認日はすべて 2027-01-01。

| 番号 | 内容 | URL |
|---|---|---|
| 1 | tool の定義 | <https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools> |
| 2 | `strict` で使える schema | <https://platform.claude.com/docs/en/build-with-claude/structured-outputs/schema-rules> |
| 3 | CloudWatch の料金と無料枠 | <https://aws.amazon.com/cloudwatch/pricing/> |
| 4 | `FilterLogEvents` の paging と並び順、上限 | <https://docs.aws.amazon.com/AmazonCloudWatchLogs/latest/APIReference/API_FilterLogEvents.html>、<https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/cloudwatch_limits_cwl.html> |
| 5 | `LookupEvents` | <https://docs.aws.amazon.com/awscloudtrail/latest/APIReference/API_LookupEvents.html> |
| 6 | 信用できない内容の渡し方 | <https://platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/mitigate-jailbreaks> |
| 7 | `aws:PrincipalArn` | <https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_elements_principal.html> |
| 8 | 操作ごとの対象の限定 | <https://docs.aws.amazon.com/service-authorization/latest/reference/reference_policies_actions-resources-contextkeys.html> |
