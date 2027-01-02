# Cognito とのやり取り

この掲示板のログインと認可は、Amazon Cognito（AWS の利用者管理サービス）を使います。この解説では、画面と API が Cognito とどうやり取りするかを、source の順に説明します。

## 1. 最初に押さえること

- ログイン用の自前の server はありません。browser が Cognito を直接呼びます。
- ログインに成功すると、Cognito が token（身分を証明する文字列）を発行します。画面は API を呼ぶたびに token を添えます。
- API は token の署名を自分で検証します。要求のたびに Cognito へ問い合わせることはしません。
- そのため、権限の変更やログアウトの後も、発行済みの token は最長 1 時間使えます。
- 画面の権限判定は表示のためです。実際に操作を止めるのは API です。

## 2. 全体像

```mermaid
flowchart LR
    B["browser（画面）"]
    C["Cognito user pool"]
    CF["CloudFront"]
    GW["HTTP API と JWT authorizer"]
    L["Lambda（bbs-api、ops-api）"]

    B -->|"1. ログイン、token の更新、ログアウト"| C
    B -->|"2. /api/* と access token"| CF
    CF --> GW
    GW -->|"3. 検証済みの claims"| L
    C -.->|"公開鍵"| GW
```

| 登場人物 | 役割 |
|---|---|
| browser（画面） | React の静的ファイルを動かします。Amplify を使って Cognito を呼びます |
| Amplify | AWS が提供する library です。ここでは認証の部分（`aws-amplify/auth`）を使います |
| Cognito | 利用者と password を管理し、token を発行します |
| CloudFront | 画面と `/api/*` を同じドメインで配ります |
| JWT authorizer | HTTP API（API Gateway の一種）の機能です。token を検証します |
| Lambda | token の中身を読み、操作してよいかを判断します |

- 画面と API が同じドメインなので、CORS（別ドメインを呼ぶための許可設定）は不要です。`Authorization` header は API にそのまま渡ります。
- ユーザ画面では `/api/*` が `bbs-api` に届きます。管理画面では `/api/ops/*` が `ops-api`、残りの `/api/*` が `bbs-api` に届きます。
- Cognito の画面（Hosted UI）や、OAuth の redirect は使いません。ログイン画面は自分たちで作っています。
- `aws-amplify/auth` を呼ぶのは [auth.ts](../../packages/web-shared/src/auth.ts) だけです。

## 3. 用語

| 用語 | 意味 |
|---|---|
| user pool | 利用者の名簿です。このプロジェクトでは 1 つです |
| app client | user pool を使うアプリの登録です。ID と、許可する認証方法を持ちます |
| group | 利用者の分類です。`admin` に入っている人が管理者です |
| JWT | 署名の付いた JSON を 1 本の文字列にした token の形式です |
| claim | JWT の中の項目です |
| access token | API を呼ぶための token です。有効期間は 1 時間です |
| ID token | 利用者が誰かを表す token です。有効期間は 1 時間です。API には送りません |
| refresh token | 新しい access token をもらうための token です。有効期間は 1 日です |
| SRP | password そのものを送らずに、知っていることを証明する方式です |
| scope | token で何ができるかを表す文字列です |

app client は 3 つあり、どれも client secret（アプリ用の秘密の値）を持ちません。

| app client | 使う場所 | 認証方法 |
|---|---|---|
| bbs-web | ユーザ画面 | SRP と refresh token |
| admin-web | 管理画面 | SRP と refresh token |
| probe | 外形監視 | `ADMIN_USER_PASSWORD_AUTH`（9 章） |

アカウントは管理者が作ります。自己登録と MFA（多要素認証）はありません。仮パスワードの期限は 7 日です。設定は [cognito.tf](../../infra/cognito.tf) にあります。

### access token の中身

次はダミーの例です。実際にはこの JSON が encode され、署名が付きます。

```json
{
  "sub": "00000000-0000-0000-0000-000000000000",
  "username": "example-user",
  "cognito:groups": ["admin"],
  "token_use": "access",
  "scope": "aws.cognito.signin.user.admin",
  "client_id": "exampleclientid",
  "iss": "https://cognito-idp.<region>.amazonaws.com/<user pool ID>",
  "exp": 1900000000
}
```

`sub` は利用者ごとの固定の ID、`iss` は発行元、`exp` は期限です。

JWT は **署名付きですが、暗号化はされていません**。token を手に入れた人は中身を読めます。一方、書き換えると署名が合わなくなるので、API が改ざんを見つけて拒否できます。

## 4. フロントエンド

### 起動と config.json

画面は起動すると `/config.json` を読み、user pool ID と client ID を Amplify に設定します（[config.ts](../../packages/web-shared/src/config.ts)、`configureAuth`）。

この 2 つは秘密の値ではありません。browser が Cognito を呼ぶために必要で、誰でも読めます。値は repository に書かず、デプロイ時にファイルを作ります。

### ログイン

Amplify の既定の方式 `USER_SRP_AUTH` を使います。入力欄はメールアドレスです（user pool の設定では username でもログインできます）。

```mermaid
sequenceDiagram
    participant U as 利用者
    participant A as 画面（Amplify）
    participant C as Cognito

    U->>A: メールアドレスと password を入力
    A->>C: InitiateAuth（メールアドレスと SRP の計算値）
    C-->>A: PASSWORD_VERIFIER の challenge
    A->>C: RespondToAuthChallenge（知っていることの証明）
    alt 通常
        C-->>A: access token、ID token、refresh token
    else 仮パスワードでの初回
        C-->>A: NEW_PASSWORD_REQUIRED
        A-->>U: 新しいパスワードの画面
        U->>A: 新しいパスワードを入力
        A->>C: RespondToAuthChallenge（新しいパスワード）
        C-->>A: 3 つの token
    end
```

challenge は、Cognito が「次にこれに答えてください」と返す問いです。SRP では、ログイン時の password は Cognito に送られません。

### 初回のパスワード変更

仮パスワードで初めてログインすると、`signIn` の結果が「新しいパスワードが必要」になります。画面は入力欄を出し、`confirmSignIn` を呼びます（`submitNewPassword`）。

このときの新しいパスワードは SRP ではなく、TLS（HTTPS の暗号化）の中で Cognito に送ります。どちらの場合も、自分たちの API は password を受け取りません。

### token の保管と自動更新

3 つの token は `sessionStorage` に保管します。browser の tab ごとの保存領域です。再読み込みでは残り、tab を閉じると消えます。Amplify の既定は、閉じても残る `localStorage` なので、変更しています。

`sessionStorage` は画面の script から読めます。不正な script が入ると token を読まれるため、CSP（読み込める script と通信先を制限する header）で、script の混入と外部への送信を防ぎます。

更新は timer ではなく、**API を呼ぶときに** 行います。`request()` は毎回 `getSession()` を呼び、その中で Amplify の `fetchAuthSession` が期限を確かめます。

```mermaid
flowchart TD
    S["API を呼ぶ"] --> E{"token は期限内か"}
    E -->|"はい（通信しない）"| SEND["access token を付けて送る"]
    E -->|いいえ| R["GetTokensFromRefreshToken で Cognito に更新を頼む"]
    R -->|成功| SEND
    R -->|"NotAuthorizedException など"| LOGIN["ログイン画面"]
    R -->|通信の失敗| ERR["通信エラーを表示（ログインは保つ）"]
```

- 期限の判定には 5 秒の余裕があります。
- 更新しても refresh token の期限は延びません。ログインから 1 日たつと更新できなくなり、手元の access token が切れた時点で再ログインになります。

### API への付け方

[request.ts](../../packages/web-shared/src/request.ts) が、すべての API 呼び出しに header を付けます。送るのは access token だけです。

```ts
Authorization: `Bearer ${token}`,
```

- `401`（認証できない）が返ると、token を強制的に更新して 1 回だけ送り直します。再び `401` ならログイン画面に移ります。
- `403`（権限がない）はログインを保ったまま、エラーを表示します。

### ログアウト

`signOut` は Cognito の `RevokeToken` で refresh token を無効にし、保管した token を消します。通信に失敗しても、手元の token は消します。

ただし、発行済みの access token は期限まで（最長 1 時間）API で有効なままです。理由は 6 章で説明します。

### 管理画面の adminOnly

管理画面は `<AuthProvider adminOnly>` を使います（[auth-provider.tsx](../../packages/web-shared/src/auth-provider.tsx)）。次のときに、access token の `cognito:groups` に `admin` があるかを確かめます。

- ログインしたとき
- 初回のパスワード変更の後
- 起動（再読み込み）したとき

`admin` がなければ `signOut` し、権限がないという案内を出します。管理の画面は一度も描画しません。API を呼ぶたびの確認はしません。

## 5. バックエンド

### API 呼び出しの流れ

```mermaid
sequenceDiagram
    participant A as 画面
    participant G as HTTP API（JWT authorizer）
    participant L as Lambda
    participant D as DynamoDB

    A->>G: 要求と access token（CloudFront 経由）
    alt token が不正
        G-->>A: 401 または 403
    else 正しい
        G->>L: 要求と claims
        alt 権限がない
            L-->>A: 403
        else 権限がある
            L->>D: 読み書き
            D-->>L: 結果
            L-->>A: 応答
        end
    end
```

図の「権限がない」は、管理者の判定の場合です。`bbs-api` の削除だけは、後で説明するとおり、DynamoDB への書き込みの条件として本人かどうかを判定します。

### JWT authorizer が確かめること

`bbs-api` と `ops-api` の HTTP API に、それぞれ authorizer があります（[bbs-api.tf](../../infra/bbs-api.tf)、[ops-api.tf](../../infra/ops-api.tf)）。

| 確認 | 内容 | 不合格のとき |
|---|---|---|
| 署名 | Cognito が発行し、改ざんされていないか | 401 |
| `iss` | この user pool が発行したか | 401 |
| `exp` | 期限内か | 401 |
| app client | `client_id` が許可した一覧にあるか | 401 |
| scope | `aws.cognito.signin.user.admin` があるか | 403 |

- 設定の `audience` は、token の宛先を限る項目です。access token には宛先の claim `aud` がないため、`client_id` と比べます。
- `bbs-api` は 3 つの client すべてを許可します。`ops-api` は admin-web だけなので、ユーザ画面で得た token は、管理者のものでも 401 になります。
- scope の名前には `admin` がありますが、**管理者という意味ではありません**。Hosted UI を通さず、SDK や Amplify でログインした全員の access token に入ります。
- ID token にはこの scope がないので、API では使えません。

### Lambda が確かめること

Lambda は署名を再検証せず、authorizer が渡した claims を使います。[auth.ts](../../packages/shared/src/api/auth.ts) の `parseUser` が次を確かめます。

- `token_use` が `access` であること
- `sub` と `username` があること

満たさなければ `401` です。`isAdmin` は、`cognito:groups` に `admin` が完全一致で含まれるかで決まります。

### requireAdmin と「本人か管理者」

| API | 判定 |
|---|---|
| `ops-api` のすべての経路 | `requireAdmin`。管理者でなければ 403 |
| `bbs-api` の閲覧と投稿 | ログインしていれば誰でも可 |
| `bbs-api` の削除 | 投稿した本人か、管理者 |

`requireAdmin` は [app.ts](../../packages/shared/src/api/app.ts) にあります。`bbs-api` は使いません。

削除は [post-store.ts](../../apps/bbs-api/src/post-store.ts) の `ownedBy` が条件を作ります。DynamoDB の条件付き書き込み（条件を満たすときだけ実行する書き込み）で、投稿の `authorId` と利用者の `sub` を比べます。管理者は投稿の存在だけが条件です。条件が合わない場合、投稿があれば `403`、なければ `404` です。

応答の `canDelete` は、画面が削除ボタンを出すかを決めるための値です。

## 6. 要求ごとに Cognito に問い合わせるのか

**問い合わせません。**

authorizer は、署名を確かめる公開鍵の一覧（JWKS）を、`iss` の URL から取得して cache します。AWS の文書では、cache は最大 2 時間です。検証は API Gateway の中で行います。

Lambda にも Cognito を呼ぶコードはなく、`bbs-api` と `ops-api` の IAM role（AWS の操作の権限）にも Cognito の権限はありません。Cognito と通信するのは、画面（ログイン、更新、ログアウト）と、probe のログインです。

この方式では、次の操作をしても、発行済みの access token は最長 1 時間有効です。

| 操作 | 次の token 更新で起こること |
|---|---|
| group `admin` から外す | 新しい token に変更が反映されます |
| アカウントを無効にする | 更新に失敗します |
| ログアウトする | その refresh token では更新できません |

## 7. 画面の判定は安全の境界ではない

browser の中のコードと値は、利用者が書き換えられます。`adminOnly`、`isAdmin`、`canDelete` は、使えない画面やボタンを出さないためのものです。

画面を通さずに API を直接呼んでも、authorizer と Lambda が確認します。権限を変えるコードを書くときは、API の側で止まることを確かめてください。

## 8. 失敗したとき

| 状況 | 返すもの | status | 画面の動き |
|---|---|---|---|
| メールアドレスか password の誤り | Cognito | 400 | ログイン画面に理由を表示 |
| 新しいパスワードが規則に合わない | Cognito | 400 | 規則を表示 |
| 新しいパスワードの手続きの期限切れ | Cognito | 400 | 最初からやり直すよう表示 |
| refresh token の期限切れ、無効 | Cognito | 400 | ログイン画面 |
| 起動時の通信の失敗 | なし | なし | 起動できない画面と再試行 |
| API 呼び出し前の更新で通信の失敗 | なし | なし | 通信エラー。ログインは保つ |
| access token が不正、期限切れ | authorizer | 401 | 更新して 1 回送り直し、だめならログイン画面 |
| scope がない（ID token など） | authorizer | 403 | 権限がないと表示 |
| claims が不足 | Lambda | 401 | 更新して 1 回送り直し、だめならログイン画面 |
| 管理者でない、本人でない | Lambda | 403 | 権限がないと表示 |

Cognito のエラー名と画面の文言の対応は、[auth.ts](../../packages/web-shared/src/auth.ts) の `MESSAGES` などにあります。

## 9. 外形監視（probe）だけは別の方法

probe は、1 分ごとに掲示板の動作を確かめる Lambda です。browser ではないため、Amplify を使いません。

AWS の API `AdminInitiateAuth`（方式は `ADMIN_USER_PASSWORD_AUTH`）で、username と password を Cognito に送ります（[login.ts](../../apps/probe/src/login.ts)）。この API は IAM の権限がないと呼べません。画面の app client では、この方式を許可していません。

得た access token で `bbs-api` を呼ぶところは、画面と同じです。

## 10. どのファイルを読めばよいか

| ファイル | 役割 |
|---|---|
| [infra/cognito.tf](../../infra/cognito.tf) | user pool、group、app client |
| [web-shared/src/auth.ts](../../packages/web-shared/src/auth.ts) | Amplify の呼び出し、token の保管と取得 |
| [web-shared/src/auth-provider.tsx](../../packages/web-shared/src/auth-provider.tsx) | 起動、ログイン状態、`adminOnly` |
| [web-shared/src/login-screens.tsx](../../packages/web-shared/src/login-screens.tsx) | ログインと初回パスワード変更の画面 |
| [web-shared/src/request.ts](../../packages/web-shared/src/request.ts) | API への token の付与、401 と 403 の扱い |
| [infra/bbs-api.tf](../../infra/bbs-api.tf)、[infra/ops-api.tf](../../infra/ops-api.tf) | JWT authorizer |
| [shared/src/api/auth.ts](../../packages/shared/src/api/auth.ts) | claims から利用者を作る |
| [shared/src/api/app.ts](../../packages/shared/src/api/app.ts) | 認証の確認、`requireAdmin`、エラー応答 |
| [apps/bbs-api/src/post-store.ts](../../apps/bbs-api/src/post-store.ts) | 本人か管理者の削除条件 |
| [apps/probe/src/login.ts](../../apps/probe/src/login.ts) | probe のログイン |

初めて読むときは、次の順がおすすめです。

1. `cognito.tf` で設定を知る
2. `auth.ts`、`auth-provider.tsx`、`request.ts` で画面の流れを追う
3. `bbs-api.tf` の authorizer を読む
4. `shared/src/api/` と `post-store.ts` で権限の判定を読む

設計の詳細は、次の設計書にあります。

- [認証と API の骨格](../design/detail/auth-and-api.md)
- [ユーザ画面](../design/detail/bbs-web.md)
- [管理画面](../design/detail/admin-web.md)
- [投稿の API](../design/detail/posts-api.md)
- [管理 API](../design/detail/ops-console.md)
