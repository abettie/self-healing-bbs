# 詳細設計書: 認証と API の骨格

| 項目 | 内容 |
|---|---|
| 作成日 | 2026-12-28 |
| 対象 | Cognito、掲示板 HTTP API、`bbs-api` の骨格、全 API と Lambda が共通で使う処理 |
| 対応する要求 | U-1、U-2、U-3、A-1、S-7、N-4、N-6、N-11 |
| 前提 | [基本設計書](../basic-design.md) 4 章、8 章、9 章、10 章、12 章 |
| アカウントの発行手順 | [AWS 環境の構築手順](../../runbook/aws-setup.md) 8 章 |

投稿の機能（T05）、画面（T06、T07）、[デプロイ](deployment.md)、[管理 API](ops-console.md)は含まない。

## 1. 構成

```mermaid
flowchart LR
    W["画面"] -->|"SRP でログイン"| COG["Cognito<br/>user pool"]
    W -->|"/api/*<br/>access token"| CF["CloudFront<br/>bbs / bbs-admin"]
    CF --> GW

    subgraph API["掲示板 API"]
        GW["HTTP API<br/>JWT authorizer"] -->|"alias live"| L["bbs-api Lambda"]
        L --> SSM["SSM<br/>config/bbs/*"]
    end

    COG -.->|公開鍵| GW
    GW -.-> LOG1["access log"]
    L -.-> LOG2["Lambda の log"]
```

| 場所 | 内容 |
|---|---|
| `infra/cognito.tf` | user pool、group、app client |
| `infra/bbs-api.tf` | HTTP API、authorizer、経路、access log、アプリ設定、IAM |
| `infra/modules/lambda/` | log group、実行 role、関数、alias の一式。後続の Lambda も使う |
| `packages/shared/` | logger、除去の処理、AWS SDK の設定、DynamoDB の失敗の記録 |
| `packages/shared/src/api/`（`@self-healing-bbs/shared/api`） | API の土台。認証、認可、エラー応答。`ops-api` も使う |
| `apps/bbs-api/` | 掲示板 API |

HTTP の routing は Hono、log は Powertools for AWS Lambda の Logger、設定の取得と cache は同 Parameters を使う。

## 2. Cognito

| 項目 | 値 |
|---|---|
| plan | Lite |
| 自己登録 | 無効（`allow_admin_create_user_only`） |
| ログインに使う名前 | username、または検証済みの email（alias）。大文字と小文字を区別しない |
| password | 12 文字以上、英大文字、英小文字、数字を含む。仮 password の期限は 7 日 |
| password を忘れたとき | 管理者が再設定する（`admin_only`）。検証用のアドレスにはメールが届かないため |
| group | `admin`（管理者） |
| 削除の保護 | なし（`destroy` で消せるようにする） |

email を alias にすると、Cognito はメールアドレスの形をした username を拒否する [1]。投稿に表示する username にメールアドレスが入ることを、設定で防げる。

### app client

| client | 使う場所 | 認証 flow |
|---|---|---|
| `shbbs-bbs-web` | ユーザ画面 | SRP、refresh token |
| `shbbs-admin-web` | 管理画面 | SRP、refresh token |
| `shbbs-probe` | 外形監視 | `ADMIN_USER_PASSWORD_AUTH` |

- secret は持たせない。access token の有効期間は 1 時間、refresh token は 1 日とする。
- 書き込める属性は、使っていない `locale` だけにする。省略すると、利用者が自分の email を書き換えられるためである [1]。
- 権限の変更やアカウントの無効化が API に反映されるまで、最大 1 時間かかる。authorizer は token だけを見て、Cognito に問い合わせないためである。

## 3. HTTP API

| 項目 | 値 |
|---|---|
| 経路 | `ANY /api/{proxy+}` の 1 つだけ。個々の経路は Lambda の中で振り分ける |
| stage | `$default`、自動デプロイ |
| throttling | 毎秒 10、burst 5 |
| CORS | 設定しない（画面と同じドメインのため） |
| 詳細 metric | 無効（追加料金がかかるため）。`5xx` は `ApiId` 単位で取得できる |

- 経路を 1 つにして authorizer を必ず通すことで、認証を付け忘れた経路ができないようにする。
- `/api/` 以外の path は、HTTP API が 404 を返す。
- CloudFront を通らない `execute-api` の URL にも到達できるが、同じ認証がかかる。

## 4. 認証と認可

```mermaid
flowchart TD
    R["要求"] --> A{"HTTP API<br/>署名、発行元、期限、<br/>app client は正しいか"}
    A -->|いいえ| E1["401"]
    A -->|はい| B{"HTTP API<br/>scope があるか"}
    B -->|"いいえ（ID token など）"| E2["403"]
    B -->|はい| C{"Lambda<br/>access token の claims が<br/>そろっているか"}
    C -->|いいえ| E3["401"]
    C -->|はい| D{"管理者だけの<br/>操作か"}
    D -->|いいえ| OK["処理"]
    D -->|はい| F{"group admin に<br/>属するか"}
    F -->|いいえ| E4["403"]
    F -->|はい| OK
```

- 必須の scope は `aws.cognito.signin.user.admin`。SDK でのログインで発行される access token には、この scope だけが入る [2]。ID token には scope がない。
- Lambda は `token_use` が `access` であることも確かめる。authorizer の設定を誤っても、ID token を受け付けないためである。
- 利用者は次の形で扱う。**投稿者の判定には `id`、表示には `name` を使う**。

| 項目 | 元の claim |
|---|---|
| `id` | `sub` |
| `name` | `username` |
| `isAdmin` | `cognito:groups` に `admin` があるか |

`cognito:groups` は、token では配列だが、HTTP API が Lambda に渡す形は公式文書に書かれていない。配列と文字列（`[a b]`、`a,b`）の両方を読めるようにする。判定は完全一致とし、`administrators` などを管理者とみなさない。

### API

| method と path | 権限 | 内容 |
|---|---|---|
| `GET /api/me` | ログイン済み | 自分の `id`、`name`、`isAdmin` を返す。疎通の確認にも使う |

投稿の API は[掲示板 API](posts-api.md)を参照。

### エラー応答

```json
{ "error": { "code": "forbidden", "message": "この操作を行う権限がありません", "requestId": "..." } }
```

| status | code | 場合 |
|---|---|---|
| 400 | `bad_request` | 入力の誤り |
| 401 | `unauthorized` | 認証できない |
| 403 | `forbidden` | 権限がない |
| 404 | `not_found` | 経路や対象がない |
| 500 | `internal_error` | 想定外の例外。原因は応答に含めない |

HTTP API 自身が返す 401、403、404 などは `{"message": "..."}` という別の形になる。画面は status で判断する。

## 5. アプリ設定

| parameter（`/self-healing-bbs/config/bbs/` 以下） | 初期値 | 許す範囲 |
|---|---|---|
| `title-max-length` | 100 | 1〜200 の整数 |
| `body-max-length` | 2000 | 1〜10000 の整数 |

- 使う処理の中で `getSettings()` を呼ぶ。path の下をまとめて取得し、60 秒間 cache する。
- 値がない、または範囲の外なら `AppConfigError` を投げ、500 を返す。**既定値で補わない**。設定の誤り（F-2）を隠さず、検知と調査ができるようにするためである。
- 設定を足すときは、`apps/bbs-api/src/settings.ts` と `infra/bbs-api.tf` の両方に足す。

## 6. log

| log group | 内容 | 保持 |
|---|---|---|
| `/aws/lambda/shbbs-bbs-api` | Lambda の JSON log | 14 日 |
| `/aws/apigateway/shbbs-bbs-api` | HTTP API の access log | 14 日 |

access log には、要求の ID、method、path、status、所要時間、利用者の `sub`、authorizer と integration のエラーを出す。IP address、User-Agent、query string、header は出さない。Lambda に届かなかった要求は、`integrationRequestId` が `-` になる。

### 決まった形の log

log の種類は `event` で区別する。`apiRequestId` は access log の `requestId` と同じ値で、2 つの log をつなぐ。

| `event` | level | 出す場面 | 主な項目 |
|---|---|---|---|
| `dynamodb_error` | ERROR | DynamoDB の操作の失敗 | `operation`、`tableNames`、`errorName`、`httpStatusCode`、`awsRequestId` |
| `request_failed` | ERROR | 想定外の例外で 500 を返すとき | `method`、`path`、`userId`、`error`、`input` |
| `access_denied` | WARN | Lambda が 401 か 403 を返すとき | `method`、`path`、`userId`、`status` |

```json
{
  "level": "ERROR",
  "message": "DynamoDB operation failed",
  "event": "dynamodb_error",
  "operation": "Query",
  "tableNames": ["shbbs-posts"],
  "errorName": "AccessDeniedException",
  "httpStatusCode": 400
}
```

- T10 のアラームは、metric filter `{ $.event = "dynamodb_error" }` で作る。
- DynamoDB の client に `logDynamoDbErrors()` を 1 度組み込めば、すべての操作に効く。SDK の再試行がすべて失敗したときに 1 回だけ出す。
- 条件付き書き込みの不成立（`ConditionalCheckFailedException` と、それだけが理由の transaction の取り消し）と、transaction の競合（`TransactionConflict`）は、正常な処理の一部なので出さない。競合は呼び出し側が再試行し、尽きたら `request_failed` に出る。

### 秘密情報と本文を出さない仕組み

| 対象 | 扱い |
|---|---|
| password、token、`Authorization`、cookie、email などの項目 | 値を `[REDACTED]` に置き換える |
| 文字列の中のメールアドレス、JWT、API key など | 形で見つけて置き換える |
| `title`、`body` の文字列 | 値を `[REDACTED]` に置き換える |
| 例外の message | **出さない**。JSON の解析エラーのように、入力の一部を含むことがあるため。例外の名前と stack の位置だけを出す |

- message を出してよい例外は `SafeError` を継承する。入力や秘密情報を message に入れないことが条件である。
- `request_failed` の `input` には、入力の値の代わりに、項目ごとの型、文字数、行数、文字種（ひらがな、絵文字、制御文字など）を出す。特定のデータで落ちる障害（F-6）の手がかりにする。
- 除去の処理 `redact()` は、調査用の tool（T13）でも使う。

## 7. Lambda

module `infra/modules/lambda` が、log group、実行 role、関数、alias `live` を作る。呼び出し側は role に権限を足す。

| `bbs-api` の設定 | 値 |
|---|---|
| runtime、architecture | `nodejs24.x`、arm64 |
| timeout、memory | 5 秒、256 MB |
| reserved concurrency | 変数 `bbs_api_reserved_concurrency`。**既定は「設定しない」** |
| 権限 | 自分の log group への書き込み、`config/bbs/*` の読み取り、[投稿 table の読み書き](posts-api.md#4-投稿-table) |

AWS SDK の timeout は Lambda の 5 秒より短くし（1 回あたり接続 1 秒、応答 1.5 秒、再試行 1 回）、打ち切られる前に失敗を log に残す。

### コードの管理

```mermaid
sequenceDiagram
    participant T as Terraform（ユーザーが apply）
    participant L as bbs-api
    participant A as alias live
    participant C as CI

    T->>L: 仮のコードで作る
    T->>A: $LATEST に向ける
    Note over L,A: デプロイまで、認証済みの要求に 503 を返す
    C->>L: 本物のコードを配置し、version を発行
    C->>A: 新しい version に向ける
    T->>L: 以後の apply は設定だけを変える
    Note over T,A: コードと alias の向き先の変化は無視する
```

- CI が置く zip の直下に `index.mjs` を入れる（handler は `index.handler`）。`npm run build -w apps/bbs-api` が、source map とともに `apps/bbs-api/dist/` に作る。
- API Gateway は必ず `live` を呼び出す。

## 8. テスト

| 対象 | 方法 |
|---|---|
| 未認証、一般ユーザ、管理者、ID token の判定 | HTTP API の event を渡す単体テスト |
| 応答の形、log に秘密情報と本文が出ないこと | 同上 |
| DynamoDB の失敗の log | 実際の SDK に、偽の応答を返す単体テスト |
| アプリ設定の読み込みと誤り | 単体テスト |
| Terraform | `npm run check:infra` |
| authorizer、ログイン、`cognito:groups` の実際の形 | AWS 上で確認した（[結合テスト仕様書](../../test/integration-test-spec.xlsx)） |

## 9. 出典

確認日は 2026-12-28。

| 番号 | 内容 | URL |
|---|---|---|
| 1 | Cognito の属性、alias、書き込み権限 | <https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-settings-attributes.html> |
| 2 | access token の内容 | <https://docs.aws.amazon.com/cognito/latest/developerguide/amazon-cognito-user-pools-using-the-access-token.html> |
| 3 | HTTP API の JWT authorizer | <https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-jwt-authorizer.html> |
| 4 | access log の変数 | <https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-logging-variables.html> |
| 5 | HTTP API の metric | <https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-metrics.html> |
| 6 | Lambda の JSON log | <https://docs.aws.amazon.com/lambda/latest/dg/nodejs-logging.html> |
| 7 | アカウントの発行 | <https://docs.aws.amazon.com/cognito/latest/developerguide/how-to-create-user-accounts.html> |
