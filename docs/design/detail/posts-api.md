# 詳細設計書: 掲示板 API

| 項目 | 内容 |
|---|---|
| 作成日 | 2026-12-28 |
| 対象 | スレッドと返信の一覧、詳細、作成、削除。投稿 table |
| 対応する要求 | U-3、U-4、U-5、U-6、U-7、A-2、N-1、N-2、N-6 |
| 前提 | [基本設計書](../basic-design.md) 4 章、5.1、8 章、12 章、[認証と API の骨格](auth-and-api.md) |

編集、検索、画像添付、画面（T06、T07）は含まない。認証、エラー応答の形、log の仕組みは[認証と API の骨格](auth-and-api.md)のとおりで、ここでは繰り返さない。

## 1. 構成

```mermaid
flowchart LR
    R["app.ts<br/>経路の登録"] --> P["routes.ts<br/>入力検証、応答の形"]
    P --> S["settings.ts<br/>文字数の上限"]
    P --> T["post-store.ts<br/>読み書き、削除の権限の判定"]
    T --> D[("shbbs-posts")]
    T -.->|失敗| L["dynamodb_error の log"]
```

| 場所 | 内容 |
|---|---|
| `apps/bbs-api/src/routes.ts` | 経路、入力検証、応答の組み立て |
| `apps/bbs-api/src/post-store.ts` | 投稿 table の読み書き |
| `infra/posts-table.tf` | 投稿 table |
| `infra/bbs-api.tf` | table 名の環境変数、table の権限 |

## 2. API

すべてログインが必要（U-3）。管理画面も同じ API を使う（A-2）。

| method と path | 内容 | 成功時 |
|---|---|---|
| `GET /api/threads?cursor=` | スレッドの一覧。更新の新しい順に 20 件ずつ | 200 `{ threads, nextCursor }` |
| `POST /api/threads` | スレッドの作成。入力は `{ title, body }` | 201 `{ thread }` |
| `GET /api/threads/{threadId}?cursor=` | スレッドの詳細と返信。返信は古い順に 50 件ずつ | 200 `{ thread, replies, nextCursor }` |
| `DELETE /api/threads/{threadId}` | スレッドと、そのすべての返信の削除 | 204（本文なし） |
| `POST /api/threads/{threadId}/replies` | 返信の投稿。入力は `{ body }` | 201 `{ reply }` |
| `DELETE /api/threads/{threadId}/replies/{replyId}` | 返信の削除 | 204（本文なし） |

### 応答の項目

| 項目 | 型 | 一覧の `threads` | `thread` | `reply` | 内容 |
|---|---|---|---|---|---|
| `id` | string | あり | あり | あり | UUIDv7 |
| `title` | string | あり | あり | - | 題名 |
| `body` | string | - | あり | あり | 本文。plain text |
| `authorName` | string | あり | あり | あり | 投稿者の表示名 |
| `createdAt` | string | あり | あり | あり | 作成日時（ISO 8601、UTC） |
| `updatedAt` | string | あり | あり | - | 最後に返信が付いた日時。返信がなければ作成日時 |
| `canDelete` | boolean | あり | あり | あり | 要求した利用者が削除できるか |

```json
{
  "thread": {
    "id": "019b6400-0000-7000-8000-000000000001",
    "title": "題名",
    "body": "本文",
    "authorName": "user01",
    "createdAt": "2026-12-28T01:00:00.000Z",
    "updatedAt": "2026-12-28T02:00:00.000Z",
    "canDelete": true
  },
  "replies": [
    {
      "id": "019b6436-ee80-7000-8000-000000000002",
      "body": "返信",
      "authorName": "user02",
      "createdAt": "2026-12-28T02:00:00.000Z",
      "canDelete": false
    }
  ],
  "nextCursor": null
}
```

- `canDelete` は、本人の投稿か、要求した利用者が管理者なら `true`。画面が削除ボタンを出すかの判断に使う。実際の可否は、削除のときに API が改めて判定する。
- 投稿者の `sub` は応答に含めない。

### paging

- `nextCursor` が `null` でなければ、その値を `cursor` に指定して次のページを取る。値は URL encode する。形式は変わりうるので、画面で解釈しない。
- `nextCursor` があっても、次のページが 0 件のことがある。DynamoDB は、残りがなくても続きの位置を返すことがあるためである [2]。
- 1 ページの件数は、上の件数より少ないことがある（1 回の Query は 1 MB まで [2]）。
- ページをめくる間に返信が付いたスレッドは、先頭に移る。前のページと重複したり、めくった範囲に現れなかったりするので、画面は `id` で重複を除く。
- 一覧は、書き込みから少し遅れて反映される（GSI は結果整合）。詳細は常に最新を返す。作成した後は、応答の `thread` を使うか詳細に移ると、遅れの影響を受けない。

## 3. 入力検証

| 対象 | 規則 | 違反したとき |
|---|---|---|
| `title` | 文字列。前後の空白を除いて 1 文字以上、`title-max-length` 文字以下。制御文字（改行、tab を含む）と行の区切り文字（U+2028、U+2029）は不可。**前後の空白を除いて保存する** | 400 |
| `body` | 文字列。空白だけは不可、`body-max-length` 文字以下。改行と tab 以外の制御文字は不可。入力のまま保存する | 400 |
| `title`、`body` 共通 | 対にならない surrogate を含まない（DynamoDB に保存できないため） | 400 |
| 要求の body | `Content-Type: application/json` の JSON object。未知の項目は無視する | 400 |
| `cursor` | API が返した形式 | 400 |
| `threadId`、`replyId` | UUID | 404（存在しない投稿と同じ） |

- 文字数は code point で数える。画面では `[...text].length` で同じ値になる（`text.length` では、多くの絵文字が 2 文字になる）。
- 400 の `code` はすべて `bad_request`。`message` は、違反した項目と上限を示す日本語で、画面にそのまま表示してよい。入力の値は含めない。
- 本文は escape せずに返す。画面は HTML として解釈せず、plain text として表示する（U-7）。
- 文字数の上限は、投稿のたびに `getSettings()` で読む。設定が不正な間（F-2）、投稿は 500 になり、閲覧と削除は続けられる。

## 4. 投稿 table

| 項目 | 値 |
|---|---|
| 名前 | `shbbs-posts` |
| 課金 | on-demand（N-2） |
| GSI | `gsi1`（`gsi1pk`、`gsi1sk`）。一覧に使う項目だけを持ち、`body` は持たない |
| 削除の保護、point-in-time recovery | なし |

| item | `pk` | `sk` | `gsi1pk` | `gsi1sk` |
|---|---|---|---|---|
| スレッド | `THREAD#{threadId}` | `META` | `THREADS` | `{updatedAt}#{threadId}` |
| 返信 | `THREAD#{threadId}` | `REPLY#{replyId}` | - | - |

- ID は UUIDv7 とする。先頭に作成時刻を含むため、`REPLY#{replyId}` の順が投稿順になり、`replyId` だけで削除の対象を特定できる。同じミリ秒の投稿の順序は決まらない。
- 投稿者は `authorId`（`sub`）と `authorName`（投稿時の username）で持つ。
- 削除中のスレッドは `deletedAt` を持つ（次章）。

### 操作

| 処理 | DynamoDB の操作 |
|---|---|
| 一覧 | `gsi1` の Query（降順、`Limit` 20） |
| 詳細 | スレッドの GetItem と返信の Query（`Limit` 50）を並行に行う。どちらも強い整合性の読み取り |
| スレッドの作成 | PutItem |
| 返信 | TransactWriteItems（返信の Put、スレッドの Update） |
| 返信の削除 | 条件付きの DeleteItem |
| スレッドの削除 | 条件付きの UpdateItem、Query、DeleteItem |

`bbs-api` に与える権限は次だけとする。`Scan`、`BatchWriteItem`、table の設定の操作は与えない。transaction の権限は、中の各操作の権限で決まる [3]。

| 対象 | 操作 |
|---|---|
| table | `GetItem`、`Query`、`PutItem`、`UpdateItem`、`DeleteItem` |
| `gsi1` | `Query` |

## 5. 整合性

### 返信

返信の追加と `updatedAt`、`gsi1sk` の更新を 1 つの transaction で行う。スレッドの Update に「存在し、`deletedAt` がない」という条件を付け、削除済みのスレッドへの返信は 404 にする。

- 同じスレッドへの返信が重なると、DynamoDB は後の transaction を `TransactionConflict` で取り消し、SDK は再試行しない [1]。この場合は、日時と ID を作り直して合計 3 回まで試みる（間隔は 50〜150 ミリ秒の乱数）。それでも失敗したら 500 を返す。
- 競合は正常な利用でも起こるので、`dynamodb_error` の log に出さない（アラームの誤報を防ぐ）。再試行が尽きた場合は `request_failed` に出る。
- 応答が届かずに SDK が送り直しても、SDK が付ける token により二重に投稿されない [1]。画面からの二重送信は防げないので、画面が送信中のボタンを無効にする。
- 返信を削除しても `updatedAt` は戻さない。

### スレッドの削除

返信の件数に上限がなく、1 つの transaction（100 操作まで [1]）に収まらないことがあるため、段階に分ける。

```mermaid
stateDiagram-v2
    [*] --> 公開中: 作成
    公開中 --> 公開中: 返信
    公開中 --> 削除中: deletedAt を付け、GSI の key を消す
    削除中 --> 削除中: 返信を消す
    削除中 --> [*]: 最後にスレッドを消す
    note right of 削除中
        一覧、詳細に出ない。
        返信できない（404）。
    end note
```

```mermaid
sequenceDiagram
    participant W as 画面
    participant L as bbs-api
    participant D as 投稿 table

    W->>L: DELETE /api/threads/{threadId}
    L->>D: UpdateItem（条件: 存在し、投稿者が本人。管理者は存在だけ）
    alt 条件が不成立
        D-->>L: 現在の item（なければ空）
        L-->>W: item があり公開中なら 403、それ以外は 404
    else 成立
        Note over D: ここから先、利用者には見えない
        loop 返信がなくなるまで
            L->>D: Query（key だけを 50 件）
            L->>D: DeleteItem を並行に実行
        end
        L->>D: スレッドを DeleteItem
        L-->>W: 204
    end
```

- 最初の更新で、返信との前後関係が決まる。先に返信が成立していれば一緒に消し、後なら返信が 404 になる。
- 途中で失敗すると 500 を返す。この時点で利用者からは見えなくなっている。本人か管理者が同じ要求をもう一度送ると、続きから消す。送らない場合は、見えない item が残るだけで、ほかの処理に影響しない。
- 最初の更新が返信の transaction と競合したら（`TransactionConflictException`）、返信と同じ方法で再試行する。

### 返信の削除

DeleteItem に「存在し、投稿者が本人」（管理者は存在だけ）という条件を付け、判定と削除を 1 回で行う。不成立なら、item があれば 403、なければ 404 とする。

## 6. 認可

| 操作 | 一般ユーザ | 管理者 |
|---|---|---|
| 閲覧、作成、返信 | できる | できる |
| 自分の投稿の削除 | できる | できる |
| 他人の投稿の削除 | 403 | できる |

- 投稿者は `user.id` で判定し、`user.name` は表示にだけ使う。
- 自分のスレッドに付いた他人の返信は、一般ユーザは個別には削除できない。スレッドごと削除すると一緒に消える。

## 7. log

追加の log はない。題名と本文は、どの log にも出さない。

| 場面 | 出る log |
|---|---|
| 権限の欠落（F-4）など、DynamoDB の失敗 | `dynamodb_error` と `request_failed` |
| 特定の入力で起こる例外（F-6） | `request_failed`。`input` に、項目ごとの文字数、行数、文字種を出す |
| 他人の投稿の削除 | `access_denied` |

`path` に `threadId` と `replyId` が入るので、問題の投稿を特定できる。

## 8. テスト

| 対象 | 方法 |
|---|---|
| 正常系、入力エラー、他人の投稿の削除拒否、管理者による削除 | HTTP API の event を渡し、偽の DynamoDB を使う単体テスト |
| 送る操作と条件、競合の再試行、削除の途中の失敗 | 同上 |
| 式の構文、条件と transaction の動作 | 開発時に DynamoDB Local で一度確認した（CI には入れない） |
| IAM の権限、実際の同時実行 | AWS 上で確認した（[結合テスト仕様書](../../test/integration-test-spec.xlsx)） |

## 9. 出典

確認日は 2026-12-28。

| 番号 | 内容 | URL |
|---|---|---|
| 1 | transaction の上限、token、競合 | <https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis.html> |
| 2 | Query の paging | <https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Query.Pagination.html> |
| 3 | transaction の IAM | <https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis-iam.html> |
