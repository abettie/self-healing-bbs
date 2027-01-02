# 詳細設計書: ユーザサービス画面

| 項目 | 内容 |
|---|---|
| 作成日 | 2026-12-28 |
| 対象 | 一般ユーザの画面、管理画面と共通の認証と API client、Content-Security-Policy |
| 対応する要求 | U-1〜U-7 |
| 前提 | [基本設計書](../basic-design.md) 4 章、9 章、13 章、[認証と API の骨格](auth-and-api.md)、[掲示板 API](posts-api.md)、[画面の配信基盤](web-delivery.md) |

自己登録、プロフィール、検索、管理機能、[デプロイ](deployment.md)は含まない。

## 1. 構成

```mermaid
flowchart LR
    subgraph WEB["apps/bbs-web"]
        P["画面<br/>一覧、詳細、作成"]
    end
    subgraph SH["packages/web-shared（管理画面と共通）"]
        L["ログイン画面<br/>AuthProvider"]
        R["request()<br/>token の付与、エラーの変換"]
        A["auth.ts<br/>Amplify を呼ぶ唯一の場所"]
    end
    P --> R
    P --> L
    L --> A
    R --> A
    L -->|起動時| CFG["/config.json"]
    A -->|SRP、更新、失効| COG["Cognito"]
    R -->|"access token"| API["/api/*"]
```

| 使うもの | 用途 |
|---|---|
| React、Vite、React Router | 画面 |
| Amplify（`aws-amplify/auth`） | Cognito へのログイン。AWS の公式 library |
| TanStack Query | 閲覧データの取得、paging、画面を離れた後の応答の破棄 |

`packages/web-shared` は source をそのまま公開し、使う側の Vite が build する。

## 2. 画面

```mermaid
stateDiagram-v2
    state "起動中" as Boot
    state "起動エラー" as BootError
    state "ログイン" as Login
    state "新しいパスワードの設定" as NewPassword
    state "ログアウト中" as SigningOut
    state "ログイン済み" as SignedIn {
        state "一覧 /" as List
        state "作成 /threads/new" as New
        state "詳細 /threads/{threadId}" as Detail
        [*] --> List
        List --> New
        List --> Detail
        New --> Detail: 作成
        Detail --> Detail: 返信、返信の削除
        Detail --> List: スレッドの削除
    }

    [*] --> Boot
    Boot --> BootError: 設定や認証の通信に失敗
    BootError --> Boot: 再試行
    Boot --> SignedIn: token がある
    Boot --> Login: token がない
    Login --> SignedIn: 成功
    Login --> NewPassword: 初回
    NewPassword --> SignedIn: 成功
    NewPassword --> Login: やり直す
    SignedIn --> SigningOut: ログアウト、期限切れ
    SigningOut --> Login: token を消し終えた
```

- ログイン画面に専用の URL はない。未ログインなら、どの URL でもその場にログイン画面を出す。ログインすると、開こうとした画面が表示される。
- ログアウト中は、token を消し終えるまで待つ。待たずにログインすると、新しい token まで消えるためである。
- 該当しない URL では「ページが見つかりません」と表示する。

| 画面 | 内容 |
|---|---|
| 共通 | 見出し、利用者名、ログアウト |
| 一覧 | 題名、投稿者、更新日時。更新順に 20 件ずつ「続きを読み込む」 |
| 作成 | 題名と本文。作成すると詳細に移る |
| 詳細 | 本文、返信（古い順に 50 件ずつ）、返信の入力欄、削除ボタン |

### 表示と操作の決まり

- 題名と本文は React の文字列として描画し、HTML として解釈させない。改行と連続する空白は CSS（`white-space: pre-wrap`）で見せる。URL を link にしない。
- 削除ボタンは応答の `canDelete` で出し分け、押すと確認を求める。管理者には、この画面でも全投稿の削除ボタンが出る。
- 送信中はボタンを無効にし、二重送信を防ぐ。失敗しても入力は消さない。
- 返信後は、読み込み済みの範囲を取得し直す。続きが残っていれば、新しい返信は「続きを読み込む」で現れることを伝える。
- 一覧への反映は少し遅れるため、削除したスレッドは画面側でも一覧から除く。
- 「スレッドを削除しました」の通知は、再読み込みとログインし直しの後には出さない（管理画面も同じ）。
- スレッドの削除が 404 なら、既に消えているので成功と同じに扱う。500 なら画面に残し、もう一度押せるようにする（残りの返信の削除が続く）。
- 文字数の上限を返す API はないので、画面では判定せず、API の 400 の `message` を表示する。

### accessibility

- 入力欄に label を付け、すべて keyboard で操作できる。focus の枠を消さない。
- 画面が変わったら、見出しに focus を移し、文書の title も変える。
- エラーは `role="alert"`、完了や読み込みの通知は `role="status"` で伝える。
- 幅 320px でも横に scroll せずに使える。

## 3. 認証

### token の扱い

| 項目 | 決定 | 理由 |
|---|---|---|
| 保管場所 | `sessionStorage` | 再読み込みではログインを保ち、tab を閉じれば消える。`localStorage` は閉じても残る。memory だけでは、再読み込みのたびにログインが要る |
| API に送るもの | access token だけ | ID token はメールアドレスを含み、API も受け付けない |
| 更新 | Amplify が、期限切れのときに refresh token で更新する。失効などで更新できなければログイン画面に移る | 自作しない。同時の更新も 1 回にまとめられる |
| ログインの最長時間 | 1 日（refresh token の期限） | 更新しても延びない |
| ログアウト | refresh token を失効させ、保管した token を消す。通信に失敗しても消す | 公式の `signOut` の動作 |

- `sessionStorage` も、画面に不正な script が入れば読まれる。`HttpOnly` の cookie なら防げるが、token を中継する server が要り、構成と費用が増える。検証用なので採用せず、HTML を解釈しない表示と CSP（5 章）で script の混入を防ぐ。
- tab ごとにログインが必要になる。
- 発行済みの access token は、ログアウト後も期限（最長 1 時間）まで API で有効である。HTTP API が Cognito に失効を問い合わせないためである。画面からは消えるので、通常の利用では問題にならない。
- password と token は、`console` にも画面のエラーにも出さない。lint で `console` の使用を禁止する。

### API 呼び出しと期限切れ

```mermaid
sequenceDiagram
    participant P as 画面
    participant R as request()
    participant A as Amplify
    participant G as HTTP API

    P->>R: 要求
    R->>A: access token を取得
    Note over A: 期限切れなら更新
    alt 更新できない（期限切れ、失効）
        R-->>P: ログイン画面へ
    else 通信の失敗
        R-->>P: 通信エラー（ログインは保つ）
    else 取得できた
        R->>G: Authorization に付けて送信
        opt 401
            R->>A: 強制的に更新
            R->>G: 1 回だけ送り直す
        end
        alt それでも 401
            R-->>P: ログイン画面へ
        else
            G-->>R: 応答
            R-->>P: 結果かエラー
        end
    end
```

- 401 は処理の前に拒否されているので、投稿を送り直しても重複しない。
- 401 以外は自動で再試行しない。障害を隠さず、二重投稿も防ぐためである。
- 期限切れでログイン画面に移ると、書きかけの入力は失われる。

### ログインのエラー

Cognito の英語の message は表示せず、例外の名前で日本語に変える。アカウントの有無が分かる表示はしない。

| 場合 | 表示 |
|---|---|
| `NotAuthorizedException`、`UserNotFoundException` | メールアドレスかパスワードが違う。仮パスワードの期限切れの可能性と、管理者への連絡も案内する |
| `InvalidPasswordException` | パスワードの条件 |
| `PasswordResetRequiredException`、`RESET_PASSWORD` | 管理者に連絡する |
| `TooManyRequestsException`、`LimitExceededException` | 時間をおいて試す |
| `NetworkError` | 通信できない |
| その他（MFA など、使っていない手順を含む） | ログインできない |

新しいパスワードの設定中に `NotAuthorizedException` になるのは、手続きの期限切れである。最初からやり直すよう案内する。

## 4. API のエラーの表示

status で判断する。HTTP API 自身のエラーは、アプリと形が違うためである。

| 場合 | 表示 |
|---|---|
| 400 | API の `message`。なければ入力の確認を求める |
| 403 | 権限がない |
| 404 | 見つからない（削除された可能性がある） |
| 429 | 混み合っている |
| その他 | サーバーのエラー |
| 通信の失敗、20 秒の timeout | 通信できない。更新の操作なら、処理が完了している可能性も伝える |

- 応答に `requestId` があれば「エラー ID」として表示する。log の `apiRequestId` と同じ値なので、調査で log と結び付けられる。
- 閲覧の失敗には「再試行」を付ける。

## 5. Content-Security-Policy

**設定する**。token が script から読める場所にあり、画面が外部の script や style を使わないため、厳しい policy を低い負担で適用できる。

```text
default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self';
connect-src 'self' https://cognito-idp.ap-northeast-1.amazonaws.com;
base-uri 'none'; form-action 'none'; frame-ancestors 'none'
```

- `infra/modules/site` に専用の response headers policy を作り、2 つの画面に付ける。CloudFront の経路に付けられる policy は 1 つなので、HSTS、`nosniff`、`Referrer-Policy`、`X-Frame-Options` も設定する。`X-Frame-Options` は、CSP に合わせて `DENY` とする。現在の browser が使わない `X-XSS-Protection` は含めない。API の経路は managed policy のままとする。
- 画面に inline の script と style、`data:` の画像、外部の font を足すと動かなくなる。接続先を増やすときは policy も変える。
- form は JavaScript で送信する。`form-action 'none'` により、誤って browser の機能で送信され、password が URL に載ることも防げる。

## 6. `config.json`

環境ごとの値は build に含めず、起動時に `/config.json` を読む。デプロイ時に CI が作る（[デプロイ](deployment.md)）。

```json
{ "userPoolId": "（user pool ID）", "userPoolClientId": "（画面ごとの app client ID）" }
```

- 値は Terraform の output `cognito_user_pool_id` と、`bbs_web_client_id` または `admin_web_client_id` である。秘密ではないが、repository には書かない。
- 値がない、または形が違う場合は、起動エラーを表示する。

## 7. 管理画面との共有

- `AuthProvider` で全体を囲むと、設定の読み込み、ログイン、初回のパスワード変更まで動く。内側では `useAuth()` で利用者名、`signOut`、`request` を使える。管理者だけに限るときは `adminOnly` を付ける。
- 掲示板 API は `useBbsApi()` で呼ぶ。一覧と詳細の取得、続きの読み込み、返信の表示と削除も共有する。
- テストの補助（偽の Amplify、MSW の server、投稿の例）は `@self-healing-bbs/web-shared` の別の入口から使い、build には含めない。

管理画面の設計は[管理画面](admin-web.md)を参照。

## 8. テスト

| 対象 | 方法 |
|---|---|
| ログイン、初回のパスワード変更、ログアウト、期限切れ | jsdom で画面を操作する。Amplify を mock にする |
| 一覧、詳細、作成、返信、削除、エラーの表示、plain text | 同上。API は MSW で mock にする |
| accessibility | axe-core（配色を除く）と、label や role での要素の取得 |
| build | CI の `npm run build` |
| CSP の下での動作、画面幅、実際の Amplify の通信 | 開発時に、偽の Cognito と API を使い Chromium で一度確認した（CI には入れない） |
| 実際の Cognito と CloudFront | AWS 上で確認した（[結合テスト仕様書](../../test/integration-test-spec.xlsx)） |

## 9. 出典

確認日は 2026-12-28。

| 番号 | 内容 | URL |
|---|---|---|
| 1 | Amplify のログインの手順 | <https://docs.amplify.aws/react/build-a-backend/auth/connect-your-frontend/sign-in/> |
| 2 | token の保管場所の変更 | <https://docs.amplify.aws/react/build-a-backend/auth/concepts/tokens-and-credentials/> |
| 3 | session の取得と自動更新 | <https://docs.amplify.aws/react/build-a-backend/auth/connect-your-frontend/manage-user-sessions/> |
| 4 | refresh token | <https://docs.aws.amazon.com/cognito/latest/developerguide/amazon-cognito-user-pools-using-the-refresh-token.html> |
| 5 | browser の storage の注意点 | <https://cheatsheetseries.owasp.org/cheatsheets/HTML5_Security_Cheat_Sheet.html> |
| 6 | managed response headers policy の内容 | <https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/using-managed-response-headers-policies.html> |
