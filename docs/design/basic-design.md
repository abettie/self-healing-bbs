# 基本設計書

| 項目 | 内容 |
|---|---|
| 作成日 | 2026-12-28 |
| 対象 | [要求定義](../requirements.md)の 7 章「インフラ要求」、8 章「構成案」と、複数の機能に共通する方式 |
| 範囲外 | 機能ごとの詳細（`docs/design/detail/` に、実装する PR で追加する） |

U-1、H-1、N-1 などの ID は、要求定義と[タスク一覧](../tasks.md)の番号である。料金と仕様は 2026-12-28 に公式情報で確認し、[出典](#15-出典)に `[番号]` で示した。

## 1. 要点

- 掲示板と調査基盤は、API Gateway、Lambda、DynamoDB、IAM role をすべて分ける。共有するのは Cognito と、アカウント単位の Lambda 同時実行数だけである。
- AI は Lambda 上で動かし、読み取り専用の role で情報を集める。記録と通知は AI ではなくプログラムが行う。
- インフラは Terraform（ユーザーが apply）、アプリのコードは GitHub Actions（`master` へのマージで自動）が管理する。
- 月額の見込みは、AWS が約 0.42 USD（既存の hosted zone を除く）、AI が上限 5 USD である（[11 章](#11-費用の試算)）。
- Lambda の同時実行数の上限 10 のままで成り立つ設計とした。上限の引き上げも申請する（[10 章](#10-lambda-の同時実行数の上限-10-への対応)）。

### 要求定義 8 章の「案」の確定結果

| 案 | 結果 | 確定した内容と理由 |
|---|---|---|
| 認証: Cognito（Lite または Essentials） | 確定 | **Lite**。必要なのは password でのログインだけ。両 plan とも月 10,000 MAU まで無期限で無料 [1] |
| データ: DynamoDB on-demand | 確定 | table は投稿用とインシデント用の 2 つ |
| 外形監視: EventBridge Scheduler + Lambda | 確定 | 1 分間隔。Scheduler は月 1,400 万回まで無料 [2] |
| 秘密情報・設定: SSM Parameter Store | 確定 | Standard tier。デプロイ履歴の記録にも使う |
| 調査エージェント: Lambda + Claude の tool use | 確定 | tool の実行は、読み取り専用の role に切り替えて行う |
| AI モデル: Claude Opus 5.6 | 確定 | 疎通確認は Haiku 5.5。費用を抑えるため prompt caching を必須とする |
| API Gateway | 確定 | **HTTP API** を 2 つ。REST API の約 3 割の単価で、JWT の検証機能を持つ |
| 管理画面の API は管理 Lambda | **変更** | 投稿の削除は掲示板 API、インシデントは管理 API に分ける。管理 API が投稿 table に依存しないようにするため（S-8、A-5） |
| 通知: エージェント失敗時は CloudWatch から | **変更** | Lambda の失敗を EventBridge で受け、SNS 経由で通知する経路を加える。Lambda を起動できない場合にも届くようにするため（S-9） |

## 2. 全体構成

```mermaid
flowchart TB
    U["一般ユーザ"] --> CF1
    M["管理者"] --> CF2

    subgraph EDGE["配信（CloudFront）"]
        CF1["bbs ドメイン"]
        CF2["bbs-admin ドメイン"]
    end

    CF1 -->|既定| S1[("画面 S3")]
    CF2 -->|既定| S2[("管理画面 S3")]
    COG["Cognito<br/>（共有）"]

    subgraph BBS["掲示板（調査の対象）"]
        A1["掲示板 HTTP API"] --> L1["bbs-api Lambda"]
        L1 --> D1[("投稿 table")]
        L1 --> P1["SSM: アプリ設定"]
    end

    subgraph OPS["調査基盤（掲示板から独立）"]
        SC["Scheduler<br/>1 分間隔"] --> PR["probe Lambda"]
        CW["CloudWatch Alarms"] --> EB["EventBridge"]
        EB --> IH["incident-handler Lambda"]
        SC2["Scheduler<br/>5 分間隔"] -->|照合| IH
        IH -->|非同期起動| IV["investigator Lambda"]
        IH --> D2[("インシデント table")]
        IV --> D2
        A2["管理 HTTP API"] --> L2["ops-api Lambda"]
        L2 --> D2
        ART[("artifact S3<br/>ソースコード")]
    end

    CF1 -->|"/api/*"| A1
    CF2 -->|"/api/*"| A1
    CF2 -->|"/api/ops/*"| A2
    PR -->|公開 URL を確認| CF1
    PR -.->|Errors| CW
    A1 -.->|5xx| CW
    L1 -.->|Errors、Throttles、log| CW
    IV <-->|HTTPS| LLM["Claude API"]
    IV -.->|読み取り専用 role| BBS
    IV -.->|読み取り専用 role| ART
    IH --> SL["Slack"]
    IV --> SL
    IH -.->|失敗| FB["EventBridge + SNS<br/>（Lambda を使わない経路）"]
    IV -.->|失敗| FB
    FB --> SL
```

すべての Lambda は VPC の外に置く。NAT Gateway が不要になり、待機費用がかからない。

### Lambda の一覧

runtime は `nodejs24.x`（サポート期限は 2028-04-30 [3]）、architecture は arm64 とする。

| 関数 | 役割 | 起動元 | timeout | memory |
|---|---|---|---|---|
| `bbs-api` | 掲示板 API | 掲示板 HTTP API | 5 秒 | 256 MB |
| `probe` | 外形監視 | Scheduler | 30 秒 | 256 MB |
| `incident-handler` | 検知の受信、集約、回復判定、通知 | EventBridge、Scheduler（5 分ごとの照合） | 30 秒 | 256 MB |
| `investigator` | AI による調査、記録、報告 | `incident-handler`、手動 | 11 分 | 512 MB |
| `ops-api` | インシデントの閲覧、自動調査の切り替え | 管理 HTTP API | 10 秒 | 256 MB |

memory と timeout は初期値であり、各タスクで見直してよい。ただし `bbs-api` の timeout は、同時実行数を使い切らないために短く保つ。

### 命名

- リソース名の接頭辞は `shbbs-`、SSM の path は `/self-healing-bbs/` で始める。
- すべてのリソースに tag `Project=self-healing-bbs` を付ける（provider の `default_tags`）。
- S3 の bucket 名は、Terraform の `bucket_prefix` で一意にする。実名は repository に書かない。

## 3. 掲示板と調査基盤の分離

| 要素 | 分離の方法 |
|---|---|
| API Gateway | 掲示板用と管理用で別の HTTP API にする。掲示板側の設定不備（F-7）が管理画面に影響しない |
| Lambda | 関数も IAM role も分ける |
| DynamoDB | table を分ける。管理 API の role には投稿 table の権限を与えない |
| 画面 | CloudFront と S3 を 2 組に分ける |
| 監視 | `probe` は公開 URL から利用者と同じ経路で確認し、掲示板の内部を参照しない |
| ソースコード | S3 に複製した物を読む。調査時に GitHub に依存しない |

### 管理画面の API の振り分け

CloudFront の path で振り分ける。両方とも同じドメインなので、CORS の設定は不要である。

| ドメイン | path（上から順に評価） | 転送先 |
|---|---|---|
| `bbs-admin` | `/api/ops/*` | 管理 HTTP API → `ops-api` |
| `bbs-admin` | `/api/*` | 掲示板 HTTP API → `bbs-api` |
| `bbs-admin` | 既定 | 管理画面 S3 |
| `bbs` | `/api/*` | 掲示板 HTTP API → `bbs-api` |
| `bbs` | 既定 | ユーザ画面 S3 |

掲示板 API が停止すると、管理画面では投稿管理だけが使えなくなり、インシデントの閲覧と自動調査の切り替えは使える（A-5）。管理画面は、投稿管理の API が失敗してもほかの画面を表示できる作りにする。

SPA の画面遷移は、既定の path だけに付けた CloudFront Functions で `index.html` に書き換えて実現する。distribution 全体に効く custom error response は、**API の 403 / 404 まで画面に置き換えて障害を隠すため使わない**。

### 共有が残る要素

| 要素 | 影響 | 扱い |
|---|---|---|
| Cognito | 停止すると、掲示板と管理画面の両方にログインできない | AWS 自体の障害は対象外（要求定義 2 章）なので許容する。検知、調査、Slack 通知は続く |
| Lambda の同時実行数 | 掲示板が使い切ると、調査基盤も起動できない | [10 章](#10-lambda-の同時実行数の上限-10-への対応) |

## 4. 認証と認可

user pool は 1 つとし、管理者は group `admin` で区別する。

| 項目 | 決定 |
|---|---|
| 自己登録 | 無効。アカウントは管理者が AWS コンソールで発行する（U-2） |
| ログイン | メールアドレスを **alias** として使う（U-1） |
| username | 発行時に決める公開用の表示名（例: `user01`）。**メールアドレスを含めない**。発行後は変更できない [4] |
| app client | ユーザ画面、管理画面、外形監視の 3 つ |
| 認証 flow | 画面は SRP。外形監視は、IAM 権限が必要な `ADMIN_USER_PASSWORD_AUTH` |
| API に渡す token | **access token だけ**。ID token はメールアドレスを含むため受け付けない（S-7） |
| 画面での token の保管 | `sessionStorage`。理由は[詳細設計書](detail/bbs-web.md)を参照 |

メールアドレスで alias ログインするため、発行時に email を検証済みにする（[手順](../runbook/aws-setup.md) 8 章）。設定の詳細は[詳細設計書](detail/auth-and-api.md)を参照。

認可は 2 段階で行う。

1. HTTP API の JWT authorizer が、署名、発行元、期限、app client を検証する。route に scope `aws.cognito.signin.user.admin` を必須とし、scope を持たない ID token を拒否する [5]。
2. Lambda が、access token であること、group（管理者か）、投稿者（本人か）を検証する。

管理画面も access token の group を見て、管理者以外にはログイン画面を出す。これは表示の出し分けで、認可は上の 2 段階で行う（[詳細設計書](detail/admin-web.md)）。

管理 API は、管理画面の app client だけを受け付け、さらに `ops-api` が group `admin` を確認する（[詳細設計書](detail/ops-console.md)）。

```mermaid
sequenceDiagram
    actor U as 利用者
    participant W as 画面
    participant C as Cognito
    participant G as HTTP API
    participant L as bbs-api
    participant D as 投稿 table

    U->>W: メールアドレスと password
    W->>C: SRP でログイン
    C-->>W: access token
    W->>G: /api/* に access token を付けて要求
    G->>G: JWT と scope を検証
    alt 検証に失敗
        G-->>W: 401 または 403
    else 検証に成功
        G->>L: claims を渡して起動
        L->>L: group と投稿者を検証
        L->>D: 読み書き
        L-->>W: 結果
    end
```

## 5. データモデル

どちらの table も single-table design とし、partition key は `pk`、sort key は `sk` とする（図では `partitionKey`、`sortKey` と表す）。

### 5.1 投稿 table

```mermaid
erDiagram
    THREAD ||--o{ REPLY : "持つ"
    THREAD {
        string partitionKey "THREAD#threadId"
        string sortKey "META"
        string title
        string body
        string authorId "Cognito の sub"
        string authorName "Cognito の username"
        string createdAt
        string updatedAt "返信で更新"
        string gsi1pk "THREADS（固定）"
        string gsi1sk "updatedAt#threadId"
    }
    REPLY {
        string partitionKey "THREAD#threadId"
        string sortKey "REPLY#replyId（UUIDv7）"
        string body
        string authorId
        string authorName
        string createdAt
    }
```

- 一覧（更新順）は GSI1 の降順、詳細は partition の Query で取得する。
- 返信の追加とスレッドの `updatedAt` の更新は、1 つの transaction で行う。
- スレッドを削除すると、その返信もすべて削除する。先にスレッドを見えなくしてから、返信、スレッドの順に消す。
- 詳細は[詳細設計書](detail/posts-api.md)を参照。

### 5.2 インシデント table

```mermaid
erDiagram
    INCIDENT ||--|{ ALARM_EVENT : "検知・回復の履歴"
    INCIDENT ||--o{ STEP : "調査の過程"
    INCIDENT ||--o| REPORT : "調査結果"
    CONTROL ||--o| INCIDENT : "最新の 1 件を指す"
    INCIDENT {
        string partitionKey "INC#incidentId"
        string sortKey "META"
        string status "OPEN / RESOLVED"
        string investigation "調査の状態"
        string skipReason "調査しない理由"
        list alarmNames "集約したアラーム"
        string openedAt
        string resolvedAt
        string resolution "RECOVERED / MONITORING_STOPPED"
        number costUsd
        string model
        string trigger "MANUAL（手動の確認だけ）"
        string limit "達した上限"
        string failureReason "調査の失敗の理由"
        string gsi1pk "INCIDENTS（固定）"
        string gsi1sk "openedAt#incidentId"
        number expiresAt "TTL: 90 日後"
    }
    ALARM_EVENT {
        string sortKey "ALARM#時刻#アラーム名"
        string state "ALARM / OK"
    }
    STEP {
        string sortKey "STEP#連番"
        string tool
        string input
        string output "AI に渡した内容"
        boolean isError
        string startedAt
        number durationMs
    }
    REPORT {
        string sortKey "REPORT"
        string verdict "特定・不明・回復済み・異常なし"
        string confidence "確度"
        string summary "概要"
        string impact "影響"
        string cause "推定原因"
        list evidence "根拠"
        list actions "推奨する対応と手順"
        string checked "調べた範囲"
        string unresolved "分からなかったこと"
    }
    CONTROL {
        string partitionKey "CONTROL"
        string sortKey "LATEST / TASK#ID / ACTIVE#ID / USAGE#年月"
        string incidentId "最新のインシデント"
        number version "排他制御"
        string kind "通知や調査への引き渡し"
        number deadline "調査の期限"
        number spentMicroUsd "月の AI 費用"
    }
    SETTINGS {
        string partitionKey "SETTINGS"
        string sortKey "INVESTIGATION"
        boolean enabled "自動調査の有効・無効"
        number version "同時の変更の検出"
        string updatedAt
        string updatedBy "変更した人の username"
    }
```

- `INCIDENT` に属する item はすべて `pk` を共有し、`expiresAt` で 90 日後に削除する。
- `CONTROL` の `LATEST` は最新のインシデントを示す。`version` を条件に更新することで、インシデントの重複とエージェントの多重起動を防ぐ（H-3）。
- `SETTINGS` は管理画面だけが書く。IAM で書き込み先を絞れるように、partition を分ける。
- 通知と調査の依頼は、インシデントの更新と同じ transaction で `TASK` に書く。途中で失敗しても残り、次の実行が引き渡す。
- 詳細は[詳細設計書](detail/incident.md)を参照。
- DynamoDB の item は 400 KB が上限なので、tool の結果は切り詰めてから AI に渡し、渡した内容をそのまま記録する（S-6）。

## 6. 検知から報告まで

### 6.1 アラーム

すべて標準解像度、期間 1 分、1 回の超過で発報とする。6 だけは、通知が繰り返されないよう、直近 15 分に 1 回でも超過があれば発報の状態を保つ。

| # | アラーム | metric | データがないとき | 主に検知する障害 |
|---|---|---|---|---|
| 1 | API の 5xx | 掲示板 HTTP API の `5xx` | 正常 | F-1、F-2、F-3、F-4、F-6 |
| 2 | Lambda のエラー | `bbs-api` の `Errors` | 正常 | F-1 |
| 3 | Lambda の throttle | `bbs-api` の `Throttles` | 正常 | F-3 |
| 4 | DynamoDB のエラー | log の metric filter（custom metric） | 正常 | F-4 |
| 5 | 外形監視の失敗 | `probe` の `Errors` | **異常** | すべて。特に F-7 |
| 6 | 受信処理の失敗 | `incident-handler` の `Errors` | 正常 | 調査基盤の障害 |
| 7 | 調査の失敗 | `investigator` の `Errors` | 正常 | 調査基盤の障害 |

- 1〜5 を EventBridge 経由で `incident-handler` に渡す。6 と 7 はインシデントにせず、[6.4](#64-エージェントを経由しない通知s-9) の経路で通知する。
- 4 を log から作るのは、DynamoDB の標準 metric では権限不足（F-4）を table 単位で検知できないためである。`bbs-api` は、DynamoDB の失敗を決まった形の log に出す。
- 5 は、確認に失敗した `probe` が例外を投げて `Errors` を増やす。custom metric が不要で、`probe` が動かない場合も「データなし＝異常」で検知できる。

#### 外形監視

1 分ごとに、ログイン、一覧、スレッドの作成、詳細、削除を行う。API の呼び出しは 1 回あたり 4 つとし、返信は自動テストで確認する（返信まで含めると費用が約 0.28 USD 増えるため）。

- Cognito の認証情報は実行環境に cache し、KMS の無料枠（月 2 万回）に収める。
- Scheduler と Lambda の retry は 0 回にする。通信の一時的な失敗は、`probe` の中で 1 回だけやり直す。
- 削除に失敗して残った投稿は、次回の実行で片付ける。片付けられない間は新しい投稿を作らず、残りが増え続けないようにする。
- 定期実行とアラームは、変数で有効にするまで動かさない（既定は無効）。認証情報の登録とデプロイの前に apply しても、誤検知しないようにするためである。

検知時間の見込みは、次回の外形監視まで最大 1 分、metric の集計期間が最大 1 分、評価の遅れが約 1 分で、目標の 3 分にほぼ収まる。`probe` 自体が動かない場合だけは、さらに数分遅れる。検知時間は未実測である（障害を注入しないため）。詳細は[詳細設計書](detail/monitoring.md)を参照。

### 6.2 全体の流れ

```mermaid
sequenceDiagram
    participant CW as CloudWatch Alarms
    participant IH as incident-handler
    participant DB as インシデント table
    participant IV as investigator
    participant AI as Claude API
    participant SL as Slack
    actor H as 管理者

    CW->>IH: ALARM（EventBridge 経由）
    IH->>DB: 未解決のインシデントを確認
    alt 未解決がある、または短時間の再発
        IH->>DB: 既存のインシデントに追記（再発は通知する）
    else 新規
        IH->>DB: インシデントを作成
        IH->>SL: 検知を通知
        Note over IH,IV: 自動調査が無効なら起動せず、ここで終わる
        IH->>IV: 非同期で起動
        IV->>DB: 自動調査の設定と費用の上限を確認
        loop 時間と費用の上限まで
            IV->>AI: これまでの結果を送る
            AI-->>IV: tool の呼び出し
            IV->>IV: 読み取り専用 role で実行
            IV->>DB: 入力、結果、時刻を記録
        end
        AI-->>IV: 調査結果
        IV->>DB: 調査結果と費用を記録
        IV->>SL: 調査結果を通知
    end
    H->>H: 報告を読んで復旧作業
    CW->>IH: OK（EventBridge 経由）
    IH->>CW: 1〜5 の現在の状態を確認
    IH->>DB: すべて OK なら完了にする
    IH->>SL: 回復を通知
```

event の取りこぼしや途中の失敗に備え、`incident-handler` は 5 分ごとにもアラームの状態と照合し、作成、完了、引き渡しの続きを行う。

### 6.3 インシデントの状態

「障害が続いているか」と「調査がどこまで進んだか」は独立に変わるため、2 つの状態に分ける。調査中に自然回復した場合（F-5）も矛盾なく表せる。

障害の状態（`status`）:

```mermaid
stateDiagram-v2
    [*] --> OPEN: アラーム発生
    OPEN --> OPEN: 別のアラームを集約
    OPEN --> RESOLVED: 1〜5 のアラームがすべて OK、または監視の停止
    RESOLVED --> OPEN: 短時間に再発（再調査しない）
    RESOLVED --> [*]: 90 日後に削除
```

調査の状態（`investigation`）:

```mermaid
stateDiagram-v2
    [*] --> PENDING: インシデント作成
    PENDING --> SKIPPED: 自動調査が無効、または月の費用の上限
    PENDING --> RUNNING: 調査開始
    RUNNING --> COMPLETED: 調査結果を報告
    RUNNING --> PARTIAL: 時間、費用、往復の上限（途中までの結果を報告）
    RUNNING --> FAILED: エラー
    PENDING --> FAILED: 起動できない
    SKIPPED --> [*]
    COMPLETED --> [*]
    PARTIAL --> [*]
    FAILED --> [*]
```

- 対象のシステムは 1 つなので、同時に未解決にするインシデントは 1 件とする。
- 完了から 30 分以内に同じアラームが発報したら、再発とみなして既存のインシデントを再開する。5 分以内なら、別のアラームでも再開する。それ以外は新規とする。
- 監視を無効にしてアラームがなくなったときも完了にするが、回復とは区別して記録する。
- `investigator` が強制終了すると `RUNNING` のまま残る。開始から 15 分を過ぎた `RUNNING` と、作成から 15 分を過ぎた `PENDING` は、`incident-handler` が `FAILED` にする。

### 6.4 エージェントを経由しない通知（S-9）

```mermaid
flowchart LR
    IH["incident-handler"] -->|起動できない| D["Lambda の<br/>on-failure destination"]
    IV["investigator"] -->|起動できない| D
    IH -->|エラー| AL["アラーム 6"]
    IV -->|エラー| AL7["アラーム 7"]
    D --> EB["EventBridge rule<br/>（文面を整形）"]
    AL --> EB
    AL7 --> EB
    EB --> SNS["SNS topic"]
    SNS --> Q["Amazon Q Developer<br/>in chat applications"]
    Q --> S["Slack"]
```

- この経路では **Lambda を使わない**。同時実行数を使い切った状況でも届くようにするためである。
- 両関数の非同期起動は、event の有効期間を 5 分とする。retry は、`investigator` が 0 回、`incident-handler` が 2 回である（何度実行しても結果が同じになるように作り、一時的な失敗から自動で立ち直らせるため）。throttle された event は有効期間内で自動的に再試行され、期限が切れると on-failure destination に渡る [6]。
- 関数のエラーはアラームが、起動の失敗は on-failure destination が受け持つ。同じ失敗を二重に通知しない。
- 連携には Amazon Q Developer in chat applications（旧 AWS Chatbot）を使う。SNS を Slack に中継し、Slack の token を保管せずに済む。アラームと Lambda の失敗の event は、EventBridge の input transformer で custom notification の形式 [7] に整形する。
- 検知、調査結果、回復の通知も、プログラムが同じ SNS topic に送る。文面、上限、Slack 側の権限は[詳細設計書](detail/notification.md)を参照。

## 7. 調査エージェント

### 7.1 権限の分離

```mermaid
flowchart LR
    subgraph F["investigator Lambda"]
        P["プログラム"]
        T["tool の実行部"]
    end
    P -->|実行 role| K["Claude の API key"]
    P -->|実行 role| D[("インシデント table")]
    P -->|AssumeRole| R["読み取り専用 role"]
    R --> T
    T --> X["掲示板の log、metric、設定、<br/>履歴、ソースコード"]
```

- tool は、実行 role ではなく**読み取り専用 role** の一時的な認証情報だけを使う（S-1）。
- 読み取り専用 role（`shbbs-investigation`）では、投稿 table の中身、`/self-healing-bbs/secret/*`、すべての更新操作を明示的に拒否する。許可した読み取り以外をすべて拒否する書き方にし、後から許可が加わっても更新できないようにする。
- `lambda:GetFunction` はコードの download URL を返すため許可せず、`GetFunctionConfiguration` を使う。`ssm:GetParameterHistory` は `GetParameter` とは別の権限で値を返す [8] ため、秘密情報の path では両方を拒否する。
- tool の仕様、権限の一覧、結果の上限は[詳細設計書](detail/investigation-tools.md)を参照。

### 7.2 情報の取得元

| 調べる内容 | 取得元 | 主な用途 |
|---|---|---|
| log | CloudWatch Logs（`bbs-api`、HTTP API の access log、`probe`） | 全障害 |
| metric とアラーム | CloudWatch | 全障害 |
| Lambda の設定 | `GetFunctionConfiguration`、`GetAlias`、`GetFunctionConcurrency`、`GetAccountSettings`（同時実行数の上限）、`GetPolicy`（起動の許可） | F-1、F-3、F-7 |
| アプリ設定と変更履歴 | SSM `config/*` の値と `GetParameterHistory`（最新 100 version） | F-2 |
| デプロイ履歴 | SSM `deploy/history/*` の `GetParameterHistory` | F-1 |
| IAM role の権限 | `bbs-api` の role の policy | F-4 |
| API Gateway と CloudFront の設定 | 掲示板 HTTP API の route、integration、authorizer、stage と、掲示板の distribution の経路 | F-7 |
| 設定変更の操作履歴 | CloudTrail の event history（無料、90 日） | F-3、F-4、F-7 |
| アプリと Terraform のコード | artifact S3 の `source/{commit}/` | F-1、F-4、F-6、F-7 |

- CloudTrail に記録されるまで平均で約 5 分かかる [9]。**直近の変更は CloudTrail に現れないことがある**ため、現在の設定と Terraform のコードの比較を主な手段とし、CloudTrail は変更時刻と操作を補う目的で使う。tool の結果にもこの遅れを明記する。
- IAM の変更は `us-east-1` の CloudTrail に記録される [9]。東京だけを検索すると F-4 の変更を見落とす。
- CloudTrail の event には操作者名、IP address、アカウント ID が含まれるため、AI に渡す前に除く。
- AI は投稿の中身を読めない。F-6 を調査できるよう、`bbs-api` は、例外が起きたときに本文そのものではなく、項目名、文字数、文字種などの特徴を log に出す。

### 7.3 Claude API の使い方

| 項目 | 決定 |
|---|---|
| model | `claude-opus-5-6`。疎通確認では `claude-haiku-5-5` |
| 呼び出し | Anthropic の TypeScript SDK で、tool use の loop を自作する。1 回ごとに費用、時間、記録を制御するため |
| 調査結果 | tool ではなく structured outputs で受け取り、プログラムが記録と通知を行う（H-9） |
| prompt caching | **必須**。会話履歴を毎回送るため、使わないと費用が 2 倍以上になる（[11.2](#112-ai)） |
| 時間の上限 | 7 分で調査を打ち切り、10 分までに報告と記録を終える |
| 費用の上限 | 1 件 1 USD。呼び出す前に最悪の場合の費用を計算し、超えうるなら呼び出さない。月 5 USD は、開始時に 1 USD を予約し、終了時に実費に直す |

Opus 5.6 の利用上の注意 [10]:

- 送信データの 30 日間保持が必要で、満たさない organization からの要求は 400 になる。
- 会話履歴を後から編集すると 400 になる。古い tool の結果を削らず、最初から短く切り詰める。
- `tool_choice` で tool を強制できない。
- `stop_reason` が `refusal` や `schema_enforcement_failed` の場合は、調査結果として扱わない。

処理の流れ、上限の計算、報告の形式は[詳細設計書](detail/investigator.md)を参照。

### 7.4 prompt injection への対策（S-5）

- 影響の上限は権限で決まる。指示に従わされても、AI には読み取り以外の手段がない。
- log などの外部のデータは tool の結果としてだけ渡し、system prompt には含めない。結果の JSON では `untrusted_data` に入れ、プログラムが書いた部分と区別する。
- 推奨する対応は、AI が種類と値を選び、手順とコマンドはプログラムが付ける。値は tool の結果と照合し、URL やコマンドらしい文字列は取り除く。
- Slack に送る前に、メンション、リンク、書式の記号を全角に置き換えて無効にする。

## 8. 設定と秘密情報

| path（`/self-healing-bbs/` 以下） | 型 | 内容 | 値を書く人 | 読める主体 |
|---|---|---|---|---|
| `config/bbs/*` | String | アプリ設定（文字数の上限など） | 初期値は Terraform、変更は人 | `bbs-api`、読み取り専用 role |
| `deploy/target/*` | String | CI が使うリソース名 | Terraform | CI |
| `deploy/history/*` | String | デプロイ履歴 | 入れ物は Terraform、値は CI | CI、読み取り専用 role |
| `secret/probe-credentials` | SecureString | 外形監視用アカウント | 人 | `probe` |
| `secret/claude-api-key` | SecureString | Claude の API key | 人 | `investigator` の実行 role |

### アプリ設定（F-2）

- `bbs-api` は設定を実行時に読み、60 秒間 cache する。環境変数には置かない。環境変数は Lambda の version に固定され、変更にデプロイが必要になるためである。
- 変更は AWS コンソールか CLI で行い、Parameter Store が自動で履歴を残す。Terraform は `ignore_changes` で値の変更を無視し、apply で巻き戻さない。

### 秘密情報の登録

1. T03 の Terraform が、`value_wo`（write-only argument）を使って仮の値の SecureString を作る。write-only argument の値は state に保存されない [11]。
2. ユーザーが CLI で本物の値に上書きする。Terraform は本物の値を state に保存せず、`lifecycle.ignore_changes = all` により上書きもしない。

この方式により、次の 2 点が決まる。

- 登録はフェーズ 1 の apply（UW-2）の後ならいつでもよい。**UW-4〜UW-6 を済ませてからフェーズ 2 の apply（UW-7）を行う**。外形監視は、認証情報の登録とデプロイの後に、変数 `monitoring_enabled` で有効にする（[手順書](../runbook/phase2-start.md)）。
- parameter は Terraform の管理下にあるため、`terraform destroy` で秘密情報も削除される（I-7）。

自動調査の設定（インシデント table の `SETTINGS`）は、初期値を「無効」とする。UW-7 の後、疎通確認（[手順書](../runbook/phase2-start.md)）が成功してから、管理画面で有効にする。手動の疎通確認は、無効のままでも動く。

## 9. Terraform とデプロイ

### 9.1 役割分担

| 対象 | 管理者 | 実行 |
|---|---|---|
| リソース、IAM、Lambda の設定（memory、timeout、環境変数） | Terraform | ユーザーが `apply` |
| Lambda のコード、version、alias の向き先 | GitHub Actions | `master` へのマージで自動 |
| 画面のファイル、ソースコードの複製 | GitHub Actions | 同上 |

衝突を避ける方式:

- Terraform は、Lambda を仮のコードで作る。以後のコードの変更は `lifecycle.ignore_changes` で無視し、`publish` は使わない。
- 全関数に alias `live` を作り、API Gateway、Scheduler、EventBridge などの呼び出し元は必ず `live` を指す。alias は最初 `$LATEST` を指し、向き先の変更は Terraform の `ignore_changes` の対象とする。
- Lambda の version は、コードだけでなく設定も固定する [12]。**Terraform で Lambda の設定を変えても、次のデプロイまで `live` には反映されない**。`apply` の後は、デプロイの workflow を手動で実行する。

### 9.2 デプロイの流れ

```mermaid
sequenceDiagram
    participant G as GitHub Actions
    participant A as AWS（OIDC / SSM）
    participant S as artifact S3
    participant L as Lambda
    participant W as 画面の S3 と CloudFront

    G->>G: 静的チェック、テスト、build
    Note over G: 文書だけの変更なら、ここで終わる
    G->>A: OIDC で一時的な認証情報を取得
    G->>A: deploy/target/* を読む
    G->>S: source/{commit}/ にコードを複製
    G->>L: コードを更新し、version を発行
    G->>L: alias live を新しい version に向ける
    G->>A: deploy/history/{app} に履歴を書く
    G->>W: 画面を配置し、cache を無効化
```

- **履歴の正本は `deploy/history/*`** とし、version、直前の version、commit、時刻、操作（deploy / rollback）を JSON で書く。更新のたびに Parameter Store が過去の値を保持するため、専用の table は要らない。CloudTrail と違い、書いた直後から読める。
- 戻す手順は、`live` を直前の version に向け直すだけである。rollback 用の workflow を手動で実行し、同じ履歴に残す。対象は Lambda だけで、画面は変更を revert してマージする。
- 戻した後は、`master` に残る不具合が次のマージで再び反映されないよう、自動デプロイを止める。修正をマージした後の手動実行で再開する。
- 途中で失敗したときの状態など、詳細は[詳細設計書](detail/deployment.md)を参照。
- stack trace から TypeScript の行が分かるよう、source map を有効にする。

### 9.3 GitHub Actions の権限

| 項目 | 決定 |
|---|---|
| 認証 | OIDC。長期の access key は作らない |
| 信頼する範囲 | この repository の `master` だけ。`pull_request` からは認証できない |
| 権限 | 対象の Lambda、S3、CloudFront、SSM の `deploy/*` だけ。IAM の変更と `secret/*` は不可 |
| GitHub に登録する値 | role の ARN（secret）と、デプロイの有効化（variable `DEPLOY_ENABLED`） |

- この repository の OIDC の subject は、owner と repository の ID を含む新しい形式（`repo:OWNER@OWNER-ID/REPO@REPO-ID:ref:refs/heads/master`）である。2026-07-15 より後に作られた repository の既定であり [13]、**従来の形式で信頼 policy を書くと認証に失敗する**。
- GitHub の OIDC provider は、AWS アカウントに同じ URL で 1 つしか作れない。対象のアカウントでは未作成なので、Terraform で作る（`infra/deploy.tf`）。
- Actions の log は公開される。アカウント ID を mask し、AWS CLI の応答を log に出さない。
- `DEPLOY_ENABLED` は、フェーズ 1 の apply が終わるまで設定しない。設定するまで、デプロイの job は何もせずに終わる。
- フェーズ 2 の関数は、UW-7 の前にコードだけがマージされる。デプロイは `deploy/target/*` にある対象だけに行う。

### 9.4 state

| 項目 | 決定 |
|---|---|
| 保存先 | 本プロジェクト専用の S3 bucket。初回だけユーザーが[構築手順](../runbook/aws-setup.md)に従って CLI で作る |
| bucket の設定 | versioning 有効、public access をすべて遮断、暗号化は S3 の既定 |
| lock | S3 backend の `use_lockfile = true`。DynamoDB による lock は非推奨である [14] |
| bucket 名の指定 | git 管理外の `backend.hcl` に書き、`terraform init -backend-config` で渡す。repository には見本だけを置く |
| 削除 | Terraform の管理外なので、`terraform destroy` の後に手で消す |

Terraform は手元の 1.14 系に合わせる（write-only argument には 1.11 以上が必要 [11]）。root module は 1 つとし、環境も 1 つだけとする（I-2）。

### 9.5 予算の通知

AWS Budgets で月 1.5 USD の予算を作り、超過前にメールで知らせる。内訳は、プロジェクト自体の目安の 1 USD と、既存の hosted zone の 0.50 USD である。通知だけの budget は無料である [15]。通知先は git 管理外の変数で渡す。対象は tag `Project` の付いた費用だけとする。tag で絞り込むには cost allocation tag の有効化が必要なので、手順書に含める。

- hosted zone と state 用の bucket は Terraform の管理外なので、tag は手動で付ける。
- 見込みは約 0.95 USD（[11.1](#111-aws東京リージョン月額) の約 0.45 USD と hosted zone の 0.50 USD）で、上限の約 63% である。実績 50% の通知は、平常時にも届く見込みである。

## 10. Lambda の同時実行数の上限 10 への対応

### 10.1 確認した制約

| 内容 | 出典 |
|---|---|
| 既定の上限は 1,000 だが、新しいアカウントでは小さく、利用状況に応じて自動で引き上げられる。引き上げの申請もできる | [16] |
| 関数ごとの上限（reserved concurrency）は、予約していない分を 100 以上残す必要がある。**上限 10 では、正の値を設定できない** | [17] |
| reserved concurrency を 0 にすると、その関数は完全に止まる。非同期起動の event は、再試行されず on-failure destination に渡る | [6][17] |
| reserved concurrency に追加料金はかからない | [17] |

上限 10 のアカウントで 0 を設定できるかは、公式文書に明記がない。利用者の報告にあるエラーは「予約していない分が最小値 10 を下回る」というもので、何も予約しない 0 は設定できると考えられるが、未確認である。

### 10.2 F-3 の扱い

2026-12-28 に、次のとおり決定した。

- 規定値は「reserved concurrency を**設定しない**」とする。誤って 0 などを設定した状態を F-3 とし、復旧手順は「設定を削除する」とする。
- あわせて、同時実行数の上限を 1,000 に引き上げる申請をユーザーが行う（無料）。

この前提なら要求の文面を変えずに済み、申請の結果を待たずに進められる。F-3 は障害を注入せず mock で確認する（要求定義 5.6）ため、上限 10 のままでも全タスクを完了できる。引き上げを申請するのは、次に述べる S-8 への影響を根本から解消できるためである。

検討したほかの案は、承認まで F-3 の前提が決まらない「引き上げ後に関数ごとの規定値を決める」と、検証できる障害が減る「F-3 を想定障害から外す」である。

### 10.3 掲示板と調査基盤が 10 を共有する影響

通常時は、掲示板が 1〜2、外形監視が 1、インシデント対応時の調査基盤が 2〜3 で、10 に収まる。問題になるのは、`bbs-api` が timeout まで待つ障害や大量のアクセスで、掲示板が 10 を使い切った場合である。

| 要求 | 影響 | 対策 |
|---|---|---|
| S-8 | `probe` や `incident-handler` を起動できず、検知と調査が遅れる | `bbs-api` の timeout を 5 秒にし、掲示板 HTTP API の stage に throttling（初期値: 毎秒 10、burst 5）を設定する。非同期起動は自動で再試行される |
| S-8 | `probe` が動かない | アラーム 5 が「データなし＝異常」で検知する。アラームの評価に Lambda は使わない |
| S-9 | 失敗の通知も Lambda なら届かない | [6.4](#64-エージェントを経由しない通知s-9) の経路は Lambda を使わない |
| A-5 | 管理画面の API も throttle される | 混雑が収まれば回復する。上限 10 の間は許容する |

API Gateway の throttling は目標値であり、厳密な上限ではない [18]。したがって、**上限 10 の間は、掲示板が調査基盤を圧迫する可能性が残る**。残る影響は「検知と調査の遅れ」であり、通知が失われることは避けられる。

引き上げが承認されたら、`bbs-api` に reserved concurrency を設定して掲示板の使用量を制限する。このために、Terraform の変数を既定値「設定しない」で用意しておく。設定した場合は、その値が F-3 の規定値になる。

## 11. 費用の試算

### 11.1 AWS（東京リージョン、月額）

前提: 外形監視は 1 分間隔で月 43,800 回（730 時間）、API の呼び出しは月 175,200 回。人の利用は数人で、無視できる量とする。単価は AWS Price List [19] による。

| 項目 | 月間の量 | 単価 | 無料枠 | 月額（USD） |
|---|---|---|---|---|
| API Gateway（HTTP API） | 17.5 万回 | 1.29 / 100 万回 | 見込まない | 0.23 |
| DynamoDB 書き込み | 17.5 万 WRU | 0.715 / 100 万 | なし（on-demand） | 0.13 |
| DynamoDB 読み取り | 13.1 万 RRU | 0.1425 / 100 万 | なし（on-demand） | 0.02 |
| S3（画面、コード） | 1 GB 未満、PUT 数千回 | 0.025 / GB、0.0047 / 1,000 回 | 見込まない | 0.04 |
| CloudWatch アラーム | 7 | 0.10 / 個 | 10 個 | 0 |
| CloudWatch custom metric | 1 | 0.30 / 個 | 10 個 | 0 |
| CloudWatch Logs | 約 0.4 GB | 取り込み 0.76 / GB | 5 GB | 0 |
| Lambda | 約 22 万回、約 4.2 万 GB 秒 | 0.20 / 100 万回、0.0000133 / GB 秒 | 100 万回、40 万 GB 秒 | 0 |
| CloudFront | 約 18 万回 | - | 1,000 万回、1 TB | 0 |
| Cognito、Scheduler、SNS、Amazon Q Developer、KMS、SSM、Budgets | 無料の範囲 | - | - | 0 |
| **合計** | | | | **約 0.42** |

- CloudWatch の無料枠は、標準解像度のアラーム 10、custom metric 10、log 5 GB、API 100 万回である [20]。標準の metric は無料だが、`GetMetricData` は常に課金されるため、tool では `GetMetricStatistics` を使う。
- **無料枠はアカウント全体で共有される**。対象のアカウントでは、ほかの用途に使っていない（2026-12-28 確認）。仮に使い切っていると、アラーム 0.70、custom metric 0.30、log 約 0.30、Lambda 約 0.60 が加わり、約 2.3 USD となって目安の 1 USD を超える。今後ほかの用途で使う場合は、外形監視の間隔を延ばすなどの見直しが必要である。
- アラームを増やせるのは残り 3 個までである。composite alarm（1 個 0.50 USD）と、高解像度のアラームは使わない。
- 外形監視の API 呼び出しを 1 回増やすと、API Gateway だけで月に約 0.06 USD 増える。
- 表には既存の hosted zone の費用を含めない。別に月 0.50 USD がかかり、予算では数える（[9.5](#95-予算の通知)）。

実測からの見積もりは次のとおりである。2027-01-02 の 1 時間の metric では、外形監視 1 回あたり API 4 回、DynamoDB の書き込み 5、読み取り約 3.5 で、月額は約 0.45 USD となる。表の見込み（書き込み 4）との差は小さく、目安の 1 USD に収まる。請求額ではない。

### 11.2 AI

Claude Opus 5.6 の単価（100 万 token あたり）は、入力 4、cache 書き込み 5、cache 読み取り 0.20、出力 20 USD である [21]。

1 件の調査で、tool の呼び出しを 8 往復、会話履歴を最大 4.2 万 token、出力を 8,000 token と仮定する（根拠は[詳細設計書](detail/investigator.md#5-費用の見積もり)）。

| 内訳 | 計算 | USD |
|---|---|---|
| cache 書き込み | 4.2 万 × 5 / 100 万 | 0.21 |
| cache 読み取り | 平均 2.4 万 × 8 回 × 0.20 / 100 万 | 0.04 |
| 出力（thinking を含む） | 8,000 × 20 / 100 万 | 0.16 |
| **合計** | | **約 0.4** |

- 要求定義の概算（約 0.6 USD）より少なく、月 5 USD なら約 10 件に相当する。
- cache を使わないと、入力だけで約 20 万 × 4 / 100 万 = 0.8 USD となり、1 件の上限に近づく。
- 上限を確実に守るため、会話履歴がおよそ 5 万 token を超えると報告に移る。tool の結果を短くすることが、費用の管理で最も重要である。
- 疎通確認（Haiku 5.5）は、1 回 0.02 USD 以下である。

## 12. ログ

- すべての Lambda は JSON 形式の構造化 log を出し、保持期間は 14 日とする。log group は Terraform で作る。
- 掲示板 HTTP API の access log を有効にする。Lambda に届かない障害（F-7）の主な手がかりになる。
- password、token、メールアドレス、投稿の本文は log に出さない（S-7）。利用者は Cognito の `sub` で表す。共通の logger に除去の処理を入れ、AI に渡す前にも同じ処理を通す。
- 例外の message は入力の一部を含むことがあるため、log に出さない。例外の名前と stack の位置、入力の特徴（文字数、文字種など）を出す。形は[詳細設計書](detail/auth-and-api.md)で決める。

## 13. directory 構成

npm workspaces を使う TypeScript の monorepo とする。

```text
.
├── apps/
│   ├── bbs-web/            # ユーザサービス画面（React + Vite）
│   ├── admin-web/          # 管理画面（React + Vite）
│   ├── bbs-api/            # 掲示板 API
│   ├── probe/              # 外形監視
│   ├── incident-handler/   # 検知の受信、集約、回復判定
│   ├── investigator/       # 調査エージェント
│   └── ops-api/            # 管理 API
├── packages/
│   ├── shared/             # logger、個人情報の除去、API の土台（認証、エラー応答）
│   ├── web-shared/         # 画面の共通部分（ログイン、API client、投稿の表示、基本の style）
│   ├── incident-store/     # インシデント table の読み書き
│   ├── investigation-tools/ # 調査用 tool（読み取り専用）
│   └── notifier/           # Slack 通知
├── infra/                  # Terraform（root module は 1 つ、領域ごとにファイルを分ける）
│   └── modules/            # site（画面の配信一式）、lambda（関数、role、log group、alias の一式）
├── scripts/                # build とデプロイ
├── .github/workflows/      # CI、デプロイ、rollback
└── docs/                   # 設計書、テスト仕様書、手順書（runbook/）
```

- `apps/` 同士は参照しない。共有する処理は `packages/` に置く。
- `packages/incident-store` は、`bbs-api` と `probe` から参照しない。
- 画面は、Cognito の ID などを `config.json` から実行時に読む。このファイルは、デプロイ時に CI が `deploy/target/*` から作る。

## 14. 未決事項

残っている未決事項はない。次の事項は、ユーザーの回答で確定した（日付のないものは 2026-12-28）。

| 内容 | 決定 |
|---|---|
| F-3 の前提 | 規定値を「設定しない」とし、上限の引き上げも申請する（[10.2](#102-f-3-の扱い)） |
| CloudWatch などの無料枠 | 同じアカウントのほかの用途では使っていない。[11 章](#11-費用の試算)の試算のまま進める |
| GitHub の OIDC provider | 未作成。Terraform で作る（`infra/deploy.tf`） |
| Slack の連携方式（2027-01-01） | Amazon Q Developer in chat applications。channel の ID は変数で渡す |

## 15. 出典

確認日は、7 が 2027-01-01、ほかは 2026-12-28。

| 番号 | 内容 | URL |
|---|---|---|
| 1 | Cognito の料金と無料枠 | <https://aws.amazon.com/cognito/pricing/> |
| 2 | EventBridge の料金と無料枠 | <https://aws.amazon.com/eventbridge/pricing/> |
| 3 | Lambda の runtime | <https://docs.aws.amazon.com/lambda/latest/dg/lambda-runtimes.html> |
| 4 | Cognito の username と alias | <https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-settings-attributes.html> |
| 5 | HTTP API の JWT authorizer | <https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-jwt-authorizer.html> |
| 6 | Lambda の非同期起動の再試行、失敗時の送信先 | <https://docs.aws.amazon.com/lambda/latest/dg/invocation-async-error-handling.html>、<https://docs.aws.amazon.com/lambda/latest/dg/invocation-async-retain-records.html> |
| 7 | Amazon Q Developer in chat applications の custom notification | <https://docs.aws.amazon.com/chatbot/latest/adminguide/custom-notifs.html> |
| 8 | Parameter Store の履歴 | <https://docs.aws.amazon.com/systems-manager/latest/APIReference/API_GetParameterHistory.html>、<https://docs.aws.amazon.com/systems-manager/latest/userguide/sysman-paramstore-versions.html> |
| 9 | CloudTrail の event history、記録の遅れ、global service | <https://docs.aws.amazon.com/awscloudtrail/latest/userguide/view-cloudtrail-events.html>、<https://docs.aws.amazon.com/awscloudtrail/latest/userguide/how-cloudtrail-works.html>、<https://docs.aws.amazon.com/awscloudtrail/latest/userguide/cloudtrail-concepts.html> |
| 10 | Claude Opus 5.6 の仕様 | <https://platform.claude.com/docs/en/models/opus-5-6/whats-new-opus-5-6> |
| 11 | Terraform の `aws_ssm_parameter`（`value_wo`） | <https://github.com/hashicorp/terraform-provider-aws/blob/main/website/docs/r/ssm_parameter.html.markdown> |
| 12 | Lambda の version | <https://docs.aws.amazon.com/lambda/latest/dg/configuration-versions.html> |
| 13 | GitHub Actions の OIDC | <https://docs.github.com/en/actions/reference/security/oidc> |
| 14 | Terraform の S3 backend | <https://developer.hashicorp.com/terraform/language/backend/s3> |
| 15 | AWS Budgets の料金 | <https://aws.amazon.com/aws-cost-management/aws-budgets/pricing/> |
| 16 | Lambda の quota | <https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html> |
| 17 | reserved concurrency | <https://docs.aws.amazon.com/lambda/latest/dg/configuration-concurrency.html>、<https://docs.aws.amazon.com/lambda/latest/api/API_PutFunctionConcurrency.html> |
| 18 | HTTP API の throttling | <https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-throttling.html> |
| 19 | 東京リージョンの単価（AWS Price List） | `https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/{サービス名}/current/ap-northeast-1/index.json` |
| 20 | CloudWatch、Lambda、CloudFront の無料枠 | <https://aws.amazon.com/cloudwatch/pricing/>、<https://aws.amazon.com/lambda/pricing/>、<https://aws.amazon.com/cloudfront/pricing/pay-as-you-go/> |
| 21 | Claude API の料金 | <https://platform.claude.com/docs/en/about-claude/pricing> |
