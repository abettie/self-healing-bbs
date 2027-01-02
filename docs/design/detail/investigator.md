# 詳細設計書: 調査エージェント

| 項目 | 内容 |
|---|---|
| 作成日 | 2027-01-01 |
| 対象 | `investigator` Lambda、アラーム 7、`incident-handler` からの起動、放置された調査の処理 |
| 対応する要求 | H-5、H-7、H-9、S-1、S-2、S-3、S-5、S-6、S-7、S-9、A-4、N-3、N-7、N-9 |
| 前提 | [基本設計書](../basic-design.md) 6〜8 章、[調査用 tool](investigation-tools.md)、[インシデント](incident.md)、[通知](notification.md) |

登録と疎通確認の手順は[手順書](../../runbook/investigator.md)にある。

## 1. 要点

- Claude Opus 5.6 に読み取り専用の tool だけを渡し、原因を調べさせる。記録、通知、上限の管理は、すべてプログラムが行う。
- 1 件のインシデントの調査は 1 回だけである。時間は 10 分、費用は 1 件 1 USD、月 5 USD を超えない。
- 費用は、**呼び出す前に最悪の場合を計算し**、上限を超えうるなら呼び出さない。月の費用は、調査の開始時に 1 USD を予約し、終わったら実費に直す。途中で落ちても数え漏れない。
- 上限に達したら、それまでの情報だけで報告を書かせる。それもできなければ、プログラムが調べた範囲を報告する。
- 復旧のコマンドは AI に書かせない。AI は対応の**種類と値**を選び、手順とコマンドはプログラムが付ける。
- 1 件の費用の見込みは約 0.4 USD である。

## 2. 構成

```mermaid
flowchart LR
    IH["incident-handler"] -->|非同期で起動| IV
    M["管理者（手動）"] --> IV
    subgraph IV["investigator Lambda"]
        H["開始と終了<br/>handler.ts"]
        L["調査の loop と上限<br/>investigate.ts"]
        T["tool の実行<br/>packages/investigation-tools"]
        R["報告の検証<br/>report.ts"]
    end
    IV -->|実行 role| K["SSM<br/>Claude の API key"]
    IV -->|実行 role| D[("インシデント table")]
    IV -->|HTTPS| C["Claude API"]
    T -->|読み取り専用 role| A["掲示板の log、設定、コード"]
    IV -->|SNS| S["Slack"]
    IV -.->|Errors| A7["アラーム 7"]
```

## 3. 処理の流れ

```mermaid
sequenceDiagram
    participant IH as incident-handler
    participant IV as investigator
    participant DB as インシデント table
    participant AI as Claude API
    participant SL as Slack

    IH->>IV: incidentId を渡して非同期で起動
    IV->>DB: インシデントと自動調査の設定を読む
    IV->>DB: 1 つの transaction で PENDING → RUNNING、月の費用に 1 USD を予約
    alt すでに開始済み
        Note over IV: 何もせずに終わる
    else 自動調査が無効、または月の残りが 1 USD 未満
        IV->>DB: SKIPPED と理由、通知の依頼を書く
    else 開始できた
        IV->>IV: API key を SSM から読む
        loop 報告が返るか、上限に達するまで
            IV->>AI: 次の入力の token 数を数える（無料）
            IV->>IV: 時間と費用を確かめる
            IV->>AI: 会話を送る
            AI-->>IV: tool の呼び出し、または報告
            IV->>IV: 読み取り専用 role で tool を実行
            IV->>DB: 入力、結果、時刻を STEP に記録
        end
        opt 上限に達した
            IV->>AI: tool を使わずに、いま報告するよう伝える
            AI-->>IV: 途中までの報告
        end
        IV->>IV: 報告を検証し、手順を付ける
        IV->>DB: 1 つの transaction で、報告、状態、費用の精算を書く
        IV->>SL: 調査結果を通知
    end
```

### 調査の状態

```mermaid
stateDiagram-v2
    [*] --> PENDING: インシデントの作成
    [*] --> SKIPPED: 自動調査が無効、月の上限、未接続
    [*] --> RUNNING: 手動の確認
    PENDING --> RUNNING: 開始（1 つの実行だけが成功する）
    PENDING --> SKIPPED: 開始の時点で無効、または月の上限
    PENDING --> FAILED: 15 分たっても始まらない
    RUNNING --> COMPLETED: 報告できた
    RUNNING --> PARTIAL: 上限に達し、途中までを報告した
    RUNNING --> FAILED: エラー、または開始から 15 分たっても終わらない
```

### 終わり方

| 場合 | 状態 | 利用者への知らせ方 |
|---|---|---|
| 原因を特定、原因不明、回復済み、異常なし | `COMPLETED` | 調査結果の通知。原因不明なら調べた範囲も書く |
| 時間、費用、往復の上限 | `PARTIAL` | 「途中まで」と書いた調査結果の通知 |
| API の失敗、拒否、壊れた応答、記録の失敗 | `FAILED` | 記録した後に例外を投げ、アラーム 7 が知らせる |
| 自動調査が無効、月の上限（検知の時点） | `SKIPPED` | 検知の通知に理由を書く |
| 同上（検知から開始までの間に変わった） | `SKIPPED` | 「調査を行いませんでした」の通知 |
| 起動できない、始まらない | `FAILED` | on-failure destination の通知。15 分後の照合でも知らせる |

- 調査結果の送信だけに失敗した場合は、記録を `COMPLETED` などのまま残し、例外を投げてアラーム 7 で知らせる。
- 始まらなかった調査では通知が 2 つ届くことがある。コードの配置前のように、起動が成功扱いになる場合も漏らさないためである。

### 放置された調査

`PENDING` と `RUNNING` の調査は、`CONTROL` の `ACTIVE#{incidentId}` に期限（15 分後）を持つ。`incident-handler` が毎回これを読み、期限を過ぎたものを `FAILED` にする。強制終了した `RUNNING` はアラーム 7 が知らせるので、ここでは通知しない。月の費用の予約は戻さない（実際の費用が分からないため、多めに数える）。

## 4. 上限

### 時間

Lambda の timeout は 11 分である。開始からの経過時間で区切る。

| 経過 | すること |
|---|---|
| 7 分 | これより後は、新しい調査の往復を始めない。最後の報告に移る |
| 7 分 30 秒 | 実行中の tool を打ち切る |
| 9 分 40 秒 | 実行中の API の呼び出しも打ち切る。報告が得られなければ、プログラムが作る |
| 10 分まで | 記録と通知を終える。11 分の強制終了まで 1 分の余裕がある |

API の 1 回の呼び出しは 2 分で打ち切る。

### 1 件の費用（1 USD）

次の呼び出しの**最悪の費用**は、cache がまったく効かず、出力を `max_tokens` まで使った場合である。

```text
最悪の費用 = 入力 token × 1.05 × cache 書き込みの単価 + max_tokens × 出力の単価
```

入力 token は、token counting API（無料）で毎回数える。この値は推定なので 5% を足す。

| 呼び出し | 行う条件 |
|---|---|
| すべて | 使った費用 + その呼び出しの最悪の費用 ≦ 1 USD |
| 調査の往復 | 上に加え、使った費用 + 往復の見込みの費用 + 最後の報告の最悪の費用 ≦ 1 USD |

2 つ目の条件は、最後の報告を書くための費用を残すためにある。見込みの費用は、前回までの入力を cache から読み、出力を 2,000 token とした値である。この条件により、会話の履歴がおよそ 5 万 token を超えると報告に移る。

実際の費用は応答の `usage` から計算する。応答を得られなかったときは次のように数える。

| 結果 | 数える費用 |
|---|---|
| timeout、接続の失敗、500 番台（529 を除く） | 最悪の費用（処理され、課金された可能性があるため） |
| 400 番台、429、529 | 0（処理されていない） |
| 拒否（`refusal`）などの 200 の応答 | `usage` のとおり |

SDK の自動の再試行は費用を数えられないので止め、同じ条件を確かめながら自分で再試行する（3 回まで。`retry-after` に従う）。

### 月の費用（5 USD）

- `CONTROL` の `USAGE#{年月}` に、整数の micro USD で積算する。月は UTC で区切る。Claude Console の上限も UTC の月初に戻るためである [6]。
- 開始時に「積算が 4 USD 以下なら 1 USD を足す」を条件付きで書く。同時に始まっても、合計は 5 USD を超えない。
- 終了時に、予約と実費の差を、予約した月から引く。失敗した調査も同じである。
- 精算の前に強制終了すると、1 USD のまま残る。多めに数える側なので、上限は守られる。
- `incident-handler` もインシデントの作成時に同じ条件を見る。残りがなければ最初から `SKIPPED`（`MONTHLY_LIMIT`）とし、**検知の通知だけを行う**。通知には「今月の費用の上限に達したため行いません」と書く。
- Claude Console の spend limit（月 5 USD）を二重の備えとする。達すると API が 400 を返し、調査は `FAILED` になる。

### そのほか

| 対象 | 上限 |
|---|---|
| 往復 | 20 回 |
| 1 往復の tool | 6 個。超えた分は実行せず、エラーとして返し、記録する |
| tool の結果 | 1 回 10,000 文字（[調査用 tool](investigation-tools.md)） |
| `max_tokens` | 6,000。切れたときだけ、応答を捨てて 12,000 で 1 度やり直す |

## 5. 費用の見積もり

単価（100 万 token あたり、USD）[1]:

| model | 入力 | cache 書き込み（5 分） | cache 読み取り | 出力 |
|---|---|---|---|---|
| `claude-opus-5-6` | 4 | 5 | 0.20 | 20 |
| `claude-haiku-5-5`（入力 10 万 token 以下） | 0.10 | 0.125 | 0.01 | 0.50 |
| `claude-haiku-5-5`（同 超） | 0.50 | 0.625 | 0.05 | 2.50 |

Opus 5.6 で、固定の部分（system prompt と tool の定義）を 1 万 token、往復を 8 回、1 往復で増える履歴を 4,000 token、出力を合計 8,000 token と仮定する。

| 内訳 | 計算 | USD |
|---|---|---|
| cache 書き込み | 4.2 万 × 5 / 100 万 | 0.21 |
| cache 読み取り | 平均 2.4 万 × 8 回 × 0.20 / 100 万 | 0.04 |
| 出力（thinking を含む） | 8,000 × 20 / 100 万 | 0.16 |
| **合計** | | **約 0.4** |

- 月 5 USD では約 10 件に相当する。1 USD の残りを条件にするため、積算が 4 USD を超えた月は調査しない。
- 固定の部分の 1 万 token は、文字数（約 1.1 万文字、半分が日本語）からの推定である。実測は下の表のとおりである。
- 手動の確認を Haiku 5.5 で行うと、約 0.01 USD である。予約は model によらず 1 USD なので、月の残りが 1 USD 未満だと手動の確認もできない。

疎通確認の実測は次のとおりである。2027-01-02、監視を有効にする前の正常時に行った（[結合テスト仕様書](../../test/integration-test-spec.xlsx)の P2-201、P2-202、P2-204）。

| 項目 | Opus 5.6 | Haiku 5.5 |
|---|---|---|
| 往復 | 3 | 3 |
| cache 書き込み（token） | 12,121 | 9,761 |
| cache 読み取り（token） | 17,029 | 16,661 |
| 出力（token） | 2,142 | 3,345 |
| 所要時間 | 約 24 秒 | 約 24 秒 |
| 費用（USD） | 0.1069 | 0.0031 |
| 判断 | 異常なし | 原因は不明 |

固定の部分と最初の指示は約 7,700 token で、仮定の 1 万より少ない。障害時は往復が増えるので、約 0.4 USD の見込みは変えない。

## 6. Claude API の使い方

公式の TypeScript SDK（`@anthropic-ai/sdk` 1.25）で、loop は自作する。費用、時間、記録を往復ごとに制御するためである。

| 項目 | 設定 | 理由 |
|---|---|---|
| thinking | 指定しない（adaptive） | Opus 5.6 では止められない [2] |
| effort | `medium` を明示 | 両 model の既定値 [2] |
| tool | 読み取り専用の 12 個、`strict: true` | [調査用 tool](investigation-tools.md) |
| `tool_choice` | 指定しない（`auto`） | 強制は 400 になる。変えると cache も無効になる [3] |
| 報告 | `output_config.format`（JSON schema）を、最初から最後まで付ける | 途中で変えると cache が無効になる [3] |
| cache | 自動（top-level）と、system の最後の 2 か所 | 会話が伸びても固定の部分を読める [3] |
| 履歴 | 追記だけ。応答は空の thinking も含めてそのまま返す | 編集すると 400 になる [2] |
| SDK の log | 出さない | 要求の本文が log に残るのを防ぐ |
| `fallbacks` | 使わない | 拒否されたときに別の model で続ける機能（beta）。単価の違う model が混ざり、費用の上限を計算しにくい |

`stop_reason` の扱い:

| 値 | 扱い |
|---|---|
| `tool_use` | tool を実行して続ける。**この値のときだけ** tool を実行する |
| `end_turn` | 最後の text を報告として検証する |
| `schema_enforcement_failed`、`max_tokens`、報告として読めない | 応答を捨て、履歴に入れずに 1 度だけ送り直す。2 度目は失敗とする |
| `refusal` | 失敗とする。分類を log に出す |
| そのほか | 失敗とする |

最後の報告を求める文は、最後の tool の結果と同じ message の末尾に text として足す。system の message を途中に挟む方法は、Haiku 5.5 が無視することがあるため使わない [4]。

## 7. 報告

| 項目 | 内容 |
|---|---|
| `verdict` | `cause_identified`、`cause_unknown`、`recovered`（回復済み、対応は不要）、`no_anomaly`（異常なし） |
| `confidence` | 推定原因の確度。`high`、`medium`、`low`、`none` |
| `summary`、`impact`、`cause` | 概要、影響、推定原因 |
| `evidence` | 根拠。使った tool と、確かめた事実 |
| `actions` | 推奨する対応。種類、対象、値、理由 |
| `checked`、`unresolved` | 調べた範囲、分からなかったこと |
| `suspicious_instructions` | tool の結果に、AI への指示とみられる文字列があったか |

対応の種類ごとに、プログラムが固定の手順とコマンドを付ける。値は、**その調査の tool の結果に実際に現れたものだけ**を使う。

| `kind` | 想定する障害 | 付ける手順 | 値の検証 |
|---|---|---|---|
| `rollback` | F-1 | [デプロイの運用手順](../../runbook/deploy.md) 2 章、修正後は 3 章 | **同じ関数の**デプロイ履歴か Lambda の設定の結果にある version |
| `restore_config` | F-2 | `aws ssm put-parameter` で値を戻す | アプリ設定の結果で**同じ項目の**値か履歴にある、許される範囲の整数 |
| `remove_reserved_concurrency` | F-3 | `aws lambda delete-function-concurrency` | 対象の関数だけ |
| `apply_terraform` | F-4、F-7 | `terraform plan` で差分を確かめてから `apply` | なし |
| `fix_code` | F-6 | 修正を `master` にマージしてデプロイする | なし |
| `check` | 共通 | なし（人が確かめる） | なし |

検証を通らない対応は `check` に変え、値を確かめられなかったことを書く。手順は、すべて人が行う前提の文である。

F-5 は `recovered` とし、対応は「不要」になる。上限に達して AI が報告を書けなかったときは、プログラムが `cause_unknown` の報告を作り、実行した tool の一覧を調べた範囲に書く。

## 8. 安全性

### prompt injection（S-5）

log やコードには、第三者が書いた文字列が混ざりうる。次の層で守る。

| 層 | 方法 |
|---|---|
| 権限 | AI が使えるのは読み取り専用の tool だけで、その role は更新、投稿、秘密情報を拒否する。従わされても何も変えられない |
| 入力 | 外部のデータは tool の結果の `untrusted_data` にだけ入れる [5]。system prompt と最初の message には、プログラムが作った値だけを入れる |
| 指示 | `untrusted_data` の中の指示に従わず、見つけたら報告するよう system prompt に書く |
| 出力の形 | 対応は決まった種類からの選択で、コマンドはプログラムが付ける。値は tool の結果と照合する |
| 出力の文 | 秘密情報、URL、シェルのコマンドらしい文字列を取り除き、取り除いたことを報告に書く。実行していない tool を根拠に挙げていれば、その根拠を除く |
| 通知 | Slack の記号を全角にし、リンクとメンションを無効にする |
| 人 | 復旧は人が行う。不審な指示を見つけた報告には、その旨の注意を付ける |

文章そのものが誤った内容に誘導される可能性は残る。そのため、報告には AI による推定であることと根拠を必ず付ける。

### API key（S-7）

- SSM の SecureString から実行時に読み、memory にだけ置く。環境変数、log、記録、AI への入力には入れない。
- SDK の例外は要求の情報を含みうるので、そのまま投げない。種類、status、request ID だけを log に出す。
- tool 用の role からは読めない（[調査用 tool](investigation-tools.md) の権限の拒否）。

### 実行 role の権限

| 権限 | 対象 |
|---|---|
| `GetItem`、`PutItem`、`UpdateItem`、`DeleteItem` | インシデント table |
| `ssm:GetParameter` | `secret/claude-api-key` だけ |
| `sts:AssumeRole` | 読み取り専用 role |
| `sns:Publish` | 通知用の topic |
| `events:PutEvents` | default の event bus（起動の失敗の記録） |
| log の書き込み | 自分の log group |

## 9. 起動のしかた

| 起動元 | 入力 | 使う model |
|---|---|---|
| `incident-handler` | `{"action":"investigate","incidentId":"…"}` | `claude-opus-5-6` |
| 管理者 | `{"action":"manual","model":"claude-haiku-5-5"}` | `claude-haiku-5-5` か `claude-opus-5-6`。省略時は後者 |

手動の起動は、正常時の疎通確認である。

- **自動調査が無効でも動く**。AWS の権限を持つ管理者の明示的な操作であり、有効にする前に確かめる必要があるためである。
- 上限、記録、通知は自動の調査と同じである。通知の題名は「疎通確認の結果」とする。
- インシデントの一覧に、`trigger = MANUAL`、`status = RESOLVED` の item として残る。`LATEST` は変えないので、集約や再発の判定に影響しない。
- ID は Lambda の request ID である。同じ起動が重複しても、2 度は動かない。
- 結果の要点（状態、ID、費用）を戻り値で返す。

非同期の起動では、再試行を 0 回、event の有効期間を 5 分とする。

## 10. 記録

[インシデント table](incident.md#6-データ) に次を足す。

| item | 主な属性 |
|---|---|
| `INC#{ID}` / `META` | `investigation`、`trigger`、`model`、`investigationStartedAt`、`investigationFinishedAt`、`costUsd`、`limit`（`TIME`、`COST`、`TURNS`）、`failureReason`、`skipReason` |
| `INC#{ID}` / `STEP#{4 桁の連番}` | `tool`、`input`、`output`（AI に渡した内容）、`isError`、`startedAt`、`durationMs` |
| `INC#{ID}` / `REPORT` | 7 章の項目、対応ごとの手順、`sanitized`（取り除いた文字列の有無） |
| `CONTROL` / `USAGE#{年月}` | `spentMicroUsd` |
| `CONTROL` / `ACTIVE#{ID}` | `incidentId`、`deadline` |

インシデントの item は 90 日で消える。`STEP` は 1 往復ごとに書くので、途中で落ちてもそこまでの過程が残る。上限のために実行しなかった呼び出しも、`not_executed` のエラーとして残す。

### log

| `event` | level | 主な項目 |
|---|---|---|
| `investigation_started`、`investigation_finished` | INFO | `incidentId`、`model`、`outcome`、`limit`、`verdict`、`turns`、`costUsd` |
| `investigation_skipped`、`investigation_duplicate` | INFO | `incidentId`、`reason` |
| `claude_call` | INFO | 往復の番号、`stopReason`、token の内訳、`costUsd`、`durationMs` |
| `claude_call_failed` | WARN | `errorName`、`httpStatusCode`、`requestId`、数えた費用 |
| `claude_refused` | WARN | `category` |
| `investigation_failed` | ERROR | `incidentId`、`failureReason`、`costUsd`、`error` |
| `investigation_record_failed`、`report_notification_failed`、`investigator_failed` | ERROR | `incidentId`、`error`（失敗の記録、通知、開始前の処理の失敗） |

prompt、tool の結果、報告の本文は log に出さない。

## 11. 適用の順序

| 時点 | 動作 |
|---|---|
| マージの後、apply の前 | デプロイは、登録のない `investigator` を無視する。`incident-handler` は起動先の環境変数がないので、これまでどおり `NOT_CONNECTED` とする |
| apply の後 | Lambda は仮のコードで、自動調査も無効なので、調査は始まらない |
| その後のデプロイ | 手動の確認ができる。有効にすると自動で調査する |

既存のリソースを置き換える変更はない。

## 12. テスト

| 対象 | 方法 |
|---|---|
| 正常終了、原因不明、時間切れ、費用の上限、停止中、月の上限、API の失敗、拒否、重複した起動 | 偽の Claude API と時計、memory 上の store を使う単体テスト |
| 費用の計算、報告の検証、API key が出ないこと | 単体テスト |
| SDK の要求と例外の扱い | 実際の SDK に偽の応答を返す単体テスト |
| transaction の条件 | 実際の AWS SDK に偽の応答を返す単体テスト |
| 検知から回復までの一連の流れ、想定障害、更新が 0 件であること | [想定障害の自動テスト](failure-scenarios.md) |
| 実際の API での応答、token 数、費用 | 正常時は AWS 上で確認した（[結合テスト仕様書](../../test/integration-test-spec.xlsx)） |
| 障害時の調査の質 | 未確認。実際の障害が起きたときに確かめる |

## 13. 出典

確認日はすべて 2027-01-01。URL は `https://platform.claude.com/docs/en/` 以下。

| 番号 | 内容 | path |
|---|---|---|
| 1 | 料金 | `about-claude/pricing` |
| 2 | Opus 5.6 の仕様 | `models/opus-5-6/whats-new-opus-5-6` |
| 3 | prompt caching | `build-with-claude/prompt-caching` |
| 4 | 会話の途中の system message | `build-with-claude/mid-conversation-system-messages` |
| 5 | prompt injection の対策 | `test-and-evaluate/strengthen-guardrails/mitigate-jailbreaks` |
| 6 | 利用の上限と spend limit | `api/rate-limits` |
| 7 | structured outputs | `build-with-claude/structured-outputs` |
| 8 | token counting | `build-with-claude/token-counting` |
| 9 | エラーと再試行 | `api/errors` |
| 10 | データの保持 | `manage-claude/api-and-data-retention` |

400 番台、429、529 の要求に課金されないという明記は見つからなかった。4 章の扱いは、処理されていないという前提による。月の合計は Claude Console の使用量と突き合わせて確かめる。
