# 詳細設計書: 管理画面（インシデント、自動調査の停止）

| 項目 | 内容 |
|---|---|
| 作成日 | 2027-01-01 |
| 対象 | 管理 API（`ops-api`）、インシデントの一覧と詳細、自動調査の切り替え |
| 対応する要求 | A-1、A-3、A-4、A-5、S-6、S-8、N-6 |
| 前提 | [基本設計書](../basic-design.md) 3〜6 章、[管理画面（ログイン、投稿管理）](admin-web.md)、[インシデント](incident.md)、[調査エージェント](investigator.md) |

復旧の操作とユーザの管理は作らない。記録は読むだけで、書き換える手段もない。

## 1. 要点

- 管理 API は、掲示板の API、Lambda、table を使わない。掲示板が止まっていても、インシデントの閲覧と自動調査の切り替えができる。
- すべての経路で、API が管理者かどうかを確かめる。画面の判定には頼らない。
- `ops-api` が書けるのは自動調査の設定だけである。インシデントの記録を書き換えられないことを、IAM でも強制する。
- 記録には外部の文字列が混ざる。すべて文字として表示し、link や HTML にしない。
- 自動調査を**止める操作は必ず通す**。有効にする操作は、見ていた状態から変わっていれば断る。
- 追加の費用は月 0.01 USD 未満である。

## 2. 構成

```mermaid
flowchart LR
    M["管理者"] --> CF["CloudFront<br/>bbs-admin ドメイン"]
    CF -->|"1. /api/ops/*"| A2
    CF -->|"2. /api/*"| A1["掲示板 HTTP API<br/>（投稿管理だけが使う）"]
    CF -->|"3. 既定"| S[("管理画面 S3")]
    subgraph OPS["管理 API"]
        A2["管理 HTTP API<br/>JWT authorizer"] -->|"alias live"| L["ops-api Lambda"]
    end
    L -->|"読み取り、設定だけ書き込み"| D[("インシデント table")]
    IH["incident-handler"] --> D
    IV["investigator"] --> D
```

| 場所 | 内容 |
|---|---|
| `apps/ops-api/` | 管理 API |
| `packages/incident-store/` | `createIncidentAdminStore()`（読み取りと設定の変更）、画面と共有する応答の型 |
| `apps/admin-web/` | 画面 |
| `infra/ops-api.tf`、`infra/sites.tf` | HTTP API、Lambda、権限、CloudFront の経路 |

`/api/ops/*` を転送するのは管理画面のドメインだけである。掲示板のドメインでは掲示板 API に届き、404 になる。

## 3. 認証と認可

```mermaid
flowchart TD
    R["/api/ops/* への要求"] --> A{"HTTP API<br/>署名、期限は正しく、<br/>管理画面の app client か"}
    A -->|いいえ| E1["401"]
    A -->|はい| B{"HTTP API<br/>scope があるか"}
    B -->|"いいえ（ID token）"| E2["403"]
    B -->|はい| C{"Lambda<br/>access token か"}
    C -->|いいえ| E3["401"]
    C -->|はい| D{"Lambda<br/>group admin か"}
    D -->|いいえ| E4["403"]
    D -->|はい| F["処理"]
```

- 管理者の確認は、個々の経路ではなく全体に 1 か所で付ける。存在しない path も対象にし、付け忘れを防ぐ。
- 掲示板の画面や外形監視の app client で得た token は、管理者のものでも受け付けない。
- token の形と group の判定は[認証と API の骨格](auth-and-api.md#4-認証と認可) 4 章と同じである。

## 4. API

| method と path | 内容 |
|---|---|
| `GET /api/ops/incidents?cursor=` | 一覧。新しい順に 20 件 |
| `GET /api/ops/incidents/{incidentId}` | インシデント、検知と回復の履歴（新しい 100 件）、調査結果 |
| `GET /api/ops/incidents/{incidentId}/steps?cursor=` | 調査の過程。番号順に 20 件 |
| `GET /api/ops/investigation` | 自動調査の設定と、今月の AI の費用 |
| `PUT /api/ops/investigation` | 設定の変更。`{"enabled":true,"version":3}` か `{"enabled":false}` |

- 調査の過程を分けるのは、応答の上限（6 MB [1]）のためである。tool の結果は 1 回で最大 10,000 文字、1 件の調査で最大 120 回になりうる。
- エラーの形は[認証と API の骨格](auth-and-api.md#エラー応答)と同じである。インシデントがないときの code は `incident_not_found` とし、経路がない 404 と区別する。
- 応答の型は `packages/incident-store` の `types.ts` に置き、画面は型だけを読み込む。

## 5. 自動調査の切り替え

### 設定の item

| 項目 | 内容 |
|---|---|
| `pk` / `sk` | `SETTINGS` / `INVESTIGATION` |
| `enabled` | 有効なら `true`。item がないときは無効（初期値） |
| `version` | 変更のたびに 1 増える |
| `updatedAt`、`updatedBy` | 最後に変更した時刻と、人の username |

当初は `CONTROL` の中に置く予定だったが、専用の partition に分けた。IAM で絞れるのは partition key だけで [2]、`CONTROL` への書き込みを許すと、最新のインシデントや費用の積算も書き換えられるためである。まだ誰も書いていない item なので、移行は要らない。

`updatedBy` は token から取り、画面が送った名前は使わない。変更は log（`investigation_setting_changed`）にも残す。

### 同時に変更した場合

```mermaid
sequenceDiagram
    actor A as 管理者 A
    actor B as 管理者 B
    participant O as ops-api
    participant D as インシデント table

    Note over A,B: 2 人とも「無効、version 3」を見ている
    A->>O: 有効にする（version 3）
    O->>D: version が 3 なら書く
    D-->>A: 有効、version 4
    A->>O: 無効にする
    O->>D: 条件なしで書く
    D-->>A: 無効、version 5
    B->>O: 有効にする（version 3）
    O->>D: version が 3 なら書く
    D-->>O: 条件に合わない
    O-->>B: 409。最新の状態を取り直して示す
```

| 操作 | 条件 | 理由 |
|---|---|---|
| 無効にする | なし | 止める操作は、ほかの変更と重なっても通す |
| 有効にする | 見ていた `version` と同じ | ほかの人が止めた直後に、気づかず有効に戻すことを防ぐ |

画面は、成功しても失敗しても状態を取り直す。通信が切れて結果が分からないときも、実際の状態を見て判断できる。

### 切り替えの効き方

| 対象 | 有効にしたとき | 無効にしたとき |
|---|---|---|
| これから検知する障害 | 調査する | 調査しない。検知と通知は続く |
| 作成済みのインシデント | **調査しない** | - |
| 開始待ちの調査 | - | 開始の時点で見送る |
| 実行中の調査 | - | 止まらない（最長 10 分） |

画面にもこの内容を示し、切り替える前に確認を求める。

### 今月の AI の費用

費用の積算（`USAGE#{年月}`）と上限を、切り替えと同じ画面に示す。月の上限に達していると、有効でも調査されないためである。月は UTC で区切る。調査中のものと、途中で止まったものは 1 件 1 USD として数えている。

## 6. 画面

```mermaid
stateDiagram-v2
    state "ログイン" as Login
    state "管理画面" as SignedIn {
        state "投稿管理 /threads" as Threads
        state "インシデント一覧 /incidents" as List
        state "インシデント詳細 /incidents/{incidentId}" as Detail
        state "自動調査 /investigation" as Control
        [*] --> Threads
        Threads --> List: メニュー
        List --> Detail
        Detail --> List
        List --> Control: メニュー
    }
    [*] --> Login
    Login --> SignedIn: 管理者。開こうとした URL の画面を出す
```

- Slack の通知の link は `/incidents/{incidentId}` を開く。未ログインならログイン画面を出し、URL は変えないので、ログインや初回のパスワード変更の後にそのまま目的の画面になる。
- `/` の移動先は投稿管理のままとする。Terraform の適用の前でも、ログイン直後に使える画面が出るようにするためである。
- 自動では更新しない。「最新の状態に更新」で取り直す。

### インシデント詳細

| 節 | 内容 |
|---|---|
| 概要 | 状態、発生、終了、継続時間、検知した内容、検知から調査終了までの時間 |
| 検知と回復の履歴 | アラームごとの時刻と状態 |
| 自動調査 | 調査の状態、見送りや失敗や上限の理由、model、所要時間、AI の費用 |
| 調査結果 | 結論、確度、概要、影響、推定原因、根拠、推奨する対応（手順とコマンド）、調べた範囲、分からなかったこと |
| 調査の過程 | すべての tool 呼び出しの入力、結果、時刻、所要時間、成否 |

### 誤解を防ぐ表示

| 場合 | 表示 |
|---|---|
| 手動の確認 | 「手動の確認（障害ではない）」とし、検知、終了、継続時間を出さない |
| 監視の停止で終了 | 「回復は未確認」と添える |
| 費用がない | 理由で分ける。調査を始めていない: なし、調査中: 終了後に確定、強制終了: 不明（月の費用には 1 USD として数えている） |
| 調査結果がない | 行っていない、調査中、失敗した、記録が見つからない、を区別する |
| 上限に達した | 「途中まで」と、達した上限 |
| 継続中 | 経過時間を計算せず「継続中」とする |

### 外部の文字列

記録には、log やコードに由来する、第三者の文字列が含まれうる（S-5）。

- React の文字として出し、HTML や link に変えない。スマートフォンが電話番号などを自動で link にする機能も止める。
- CSP により、仮に混ざっても script は動かない。
- `suspicious_instructions` が `true` なら、調査結果が誘導された可能性があることを、結果より先に警告する。
- `sanitized` が `true` なら、文字列を取り除いたことを示す。
- 調査の過程には、外部の文字列を含むので書かれた指示に従わないよう注意を付ける。JSON は読みやすく字下げするが、値は変えない。

## 7. 掲示板からの独立（A-5、S-8）

| 対象 | 方法 |
|---|---|
| API | HTTP API、Lambda、role、log をすべて分ける。環境変数は `INCIDENTS_TABLE_NAME` だけ |
| 権限 | 投稿 table の権限を持たない |
| 画面 | ログインは Cognito と `config.json` だけで済む。投稿管理の失敗は、その画面に留まる |
| テスト | 掲示板 API をすべて 503 にして、ほかの画面が使えることを確かめる。コードと Terraform に掲示板への参照がないことも確かめる |

Lambda の同時実行数とユーザの管理（Cognito）は共有のままである（[基本設計書](../basic-design.md#共有が残る要素) 3 章）。

### `ops-api` の権限

| 操作 | 対象 |
|---|---|
| `GetItem`、`Query` | インシデント table |
| `Query` | 一覧用の index |
| `UpdateItem` | インシデント table のうち、`pk` が `SETTINGS` の item だけ |
| log の書き込み | 自分の log group |

timeout は 10 秒、memory は 256 MB である。HTTP API の throttling は毎秒 10、burst 5、log の保持は 14 日とする。

`ops-api` の失敗を知らせるアラームは作らない。利用は管理者の操作だけで、失敗は画面にエラー ID とともに出るためである。

## 8. 適用の順序と影響

マージすると、画面のコードが先にデプロイされる。Terraform の適用は後になる。

| 時点 | インシデント、自動調査の画面 | ログイン、投稿管理 |
|---|---|---|
| マージの後、apply の前 | `/api/ops/*` が掲示板 API に届き 404。「管理 API を利用できません」と理由を示す | 変わらない |
| apply の後、デプロイの前 | 仮のコードが 503 を返す。同じ表示 | 変わらない |
| CI workflow の手動実行の後 | 使える | 変わらない |

### 稼働中の画面への影響

- 置き換えになる既存のリソースはない。管理画面の distribution に origin と経路を 1 つずつ足す更新と、デプロイ用 role の権限の追加だけで、ほかは新規である。掲示板の distribution は変わらない。
- CloudFront は、edge ごとに新しい設定へ切り替わるまで、前の設定で配信を続ける [3]。画面と投稿管理は止まらない。反映の途中は edge によって `/api/ops/*` の届き先が違い、上の 404 の表示になることがある。
- 新しい経路は先頭に入るが、一致するのは `/api/ops/*` だけで、投稿管理が使う `/api/threads*` には影響しない。
- 設定の item の場所の変更は、`incident-handler` と `investigator` にも同じデプロイで反映される。item がまだないので、前後とも「無効」のままである。

## 9. 費用

単価は[基本設計書](../basic-design.md#11-費用の試算) 11 章と同じである。

| 項目 | 月間の量（多めの見込み） | 月額（USD） |
|---|---|---|
| HTTP API | 1,000 回 | 0.002 未満 |
| DynamoDB の読み取り | 1,000 回、1 回あたり最大 50 RRU 程度 | 0.01 未満 |
| Lambda、CloudFront、log | 無料枠の範囲 | 0 |

定期的に動く処理はなく、使わない月は 0 である。合計の見込みは約 0.42 USD のままである。

## 10. テスト

| 対象 | 方法 |
|---|---|
| 未認証、ID token、一般ユーザの拒否 | HTTP API の event を渡す単体テスト。全経路で、table を 1 度も読まないことも確かめる |
| 読み取り、設定の変更、競合 | 実際の AWS SDK に偽の応答を返す単体テスト |
| 権限と独立性 | Terraform とコードを読む単体テスト |
| 各画面、外部の文字列、未ログインからの移動、掲示板の停止中、apply の前 | jsdom で画面を操作する。API は MSW で mock にする |
| CSP の下での表示、スマートフォンの幅、配色 | 開発時に、偽の Cognito と API を使い Chromium で確認した（CI には入れない） |
| authorizer、IAM の条件、CloudFront の経路 | AWS 上で確認した（[結合テスト仕様書](../../test/integration-test-spec.xlsx)） |

## 11. 出典

確認日はすべて 2027-01-01。

| 番号 | 内容 | URL |
|---|---|---|
| 1 | Lambda の応答の上限 | <https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html> |
| 2 | DynamoDB の IAM の条件（`dynamodb:LeadingKeys`） | <https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/specifying-conditions.html> |
| 3 | CloudFront の設定の更新と反映 | <https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/HowToUpdateDistribution.html> |
