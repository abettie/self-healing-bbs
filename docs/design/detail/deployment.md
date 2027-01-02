# 詳細設計書: デプロイ

| 項目 | 内容 |
|---|---|
| 作成日 | 2026-12-28 |
| 対象 | GitHub Actions によるデプロイ、直前の version に戻す手段、そのための AWS の権限と設定 |
| 対応する要求 | H-4、F-1、I-6、N-6 |
| 前提 | [基本設計書](../basic-design.md) 7.2、8 章、9 章 |
| 手順書 | [AWS 環境の構築手順](../../runbook/aws-setup.md) 7 章（最初のデプロイ）、[デプロイの運用手順](../../runbook/deploy.md)（日常の操作） |

## 1. 要点

- `master` へのマージ後、同じ workflow の中で CI が成功したときだけ、自動でデプロイする。
- CI で確認した build の成果物を、そのまま配置する。デプロイの job では build し直さない。
- 途中で失敗しても、同じ run を再実行すれば残りが完了する。
- 戻した後は**自動デプロイが止まり**、修正を `master` に入れて手動で実行すると再開する。
- 対象は、Terraform が `deploy/target/*` に登録したものだけである。

## 2. 構成

```mermaid
flowchart LR
    subgraph GH["GitHub Actions"]
        CI["CI workflow<br/>app / infra / changes"] -->|成功| DP["deploy job"]
        RB["Rollback workflow<br/>（手動）"]
    end
    subgraph AWS["AWS"]
        R["role shbbs-deploy"]
        T["SSM<br/>deploy/target/*"]
        H["SSM<br/>deploy/history/*"]
        A[("artifact S3<br/>source/{commit}/")]
        L["Lambda<br/>version と alias live"]
        W[("画面の S3")]
        C["CloudFront"]
    end
    DP -->|OIDC| R
    RB -->|OIDC| R
    R --> T
    R --> H
    R --> A
    R --> L
    R --> W
    R --> C
```

| 場所 | 内容 |
|---|---|
| `.github/workflows/ci.yml` | チェック、デプロイの要否の判定、デプロイ |
| `.github/workflows/rollback.yml` | Lambda を前の version に戻す |
| `scripts/deploy/` | デプロイと rollback の処理（TypeScript。Node.js で直接実行する）、変更の有無の判定 |
| `infra/deploy.tf` | OIDC provider、role、artifact 用の bucket、`deploy/target/*`、`deploy/history/*` |

## 3. デプロイが動く条件

```mermaid
flowchart TD
    S["master への push<br/>または手動実行"] --> E{"DEPLOY_ENABLED<br/>が true"}
    E -->|いいえ| X["デプロイしない<br/>（job は skip。CI は成功のまま）"]
    E -->|はい| C{"CI の app と infra<br/>が成功"}
    C -->|いいえ| F["デプロイしない（CI の失敗）"]
    C -->|はい| D{"手動実行、または<br/>文書以外の変更がある"}
    D -->|いいえ| X
    D -->|はい| N{"master に、より新しい<br/>変更がある"}
    N -->|はい| Y["その commit のデプロイに任せて終わる"]
    N -->|いいえ| H{"直前の操作が rollback で、<br/>手動実行ではない"}
    H -->|はい| Z["警告を出して終わる"]
    H -->|いいえ| G["デプロイする"]
```

- 「文書」は `docs/`、`.claude/`、すべての `*.md` である。それ以外が 1 つでも変わればデプロイする。比較の元の commit が分からないときも、デプロイする側に倒す。
- PR、fork、`records/**` では、`master` ではないため動かない。
- 「より新しい変更」の確認により、続けてマージしたときの追い越しと、古い run の再実行によって古いコードに戻ることを防ぐ。
- デプロイと rollback は同じ concurrency group に入れ、同時に動かさない。`queue: max` を付け、待っている rollback が後のデプロイに押し出されて取り消されることを防ぐ [1]。
- 手動実行も CI workflow から行う。CI を通さずにデプロイする経路は作らない。

## 4. デプロイの処理

```mermaid
sequenceDiagram
    participant D as deploy job
    participant P as SSM
    participant A as artifact S3
    participant L as Lambda
    participant W as 画面の S3
    participant C as CloudFront

    D->>P: deploy/target/* と履歴を読む
    D->>D: 成果物がそろっているか確認
    D->>A: source/{commit}/ にソースコードを複製
    loop 関数ごと
        D->>L: $LATEST のコードを更新
        D->>L: version を発行し、有効になるまで待つ
    end
    loop 関数ごと
        D->>L: alias live を新しい version に向ける
        D->>P: deploy/history/{app} に記録
    end
    loop 画面ごと
        D->>W: assets/ → その他 → config.json → index.html
        D->>C: assets/ 以外の cache を無効化
    end
```

### Lambda

- 全関数の version を発行し終えてから、alias の切り替えを始める。発行に失敗したときに、一部の関数だけが新しくなることを防ぐ。
- zip は、中身が同じなら同じ bytes になるように作る。コードも設定も前の version から変わっていなければ、Lambda は新しい version を発行しない [2]。この場合、切り替えも記録も行わない（画面だけの変更で「直前の version」がずれるのを防ぐ）。
- Terraform で設定を変えた後に手動実行すると、コードが同じでも設定が違うため新しい version になり、`live` に反映される。

### 画面

| ファイル | `Cache-Control` |
|---|---|
| `assets/` 以下（名前に hash が付く） | `public, max-age=31536000, immutable` |
| `index.html`、`config.json`、その他 | `no-cache` |

- `index.html` を最後に置く。途中で失敗しても、`index.html` が存在しない asset を指すことはない。
- **古い asset は消さない**。更新の前から画面を開いている利用者が、後から読み込んでも失敗しない。溜まる量は 1 回で数百 KB 程度である。
- `config.json` は `deploy/target/web/{app}` の値から作る。
- CloudFront の cache policy は最小の保持時間が 1 秒なので、`no-cache` のファイルも最長 1 秒は cache される。

### ソースコードの複製

- `apps/`、`packages/`、`infra/` の、git で管理しているファイルを、1 ファイル 1 object で置く。調査エージェントは、履歴の `commit` を使って `source/{commit}/{path}` を読む。
- コードを切り替える前に置くので、稼働中の version のコードは必ず読める。
- 期限による削除は設定しない。稼働中の version のコードが消えるのを防ぐためである。1 回の量は 1 MB 前後で、費用は無視できる。

## 5. デプロイ履歴

`/self-healing-bbs/deploy/history/{app}` に、最後の操作を JSON で上書きする。過去の値は `GetParameterHistory` で読める（最新 100 件）。

| 項目 | 内容 |
|---|---|
| `operation` | `deploy` または `rollback` |
| `version` | 操作の後に `live` が指す version |
| `previousVersion` | 操作の前に `live` が指していた version。無ければ `null` |
| `commit` | `version` のコードの commit。`rollback` で記録が見つからなければ `null` |
| `at` | 時刻（ISO 8601、UTC） |

- `{app}` は `apps/` の directory 名（例: `bbs-api`）である。
- 最初の値は、Terraform が作る `{}`（履歴なし）である。parameter を Terraform で作るのは、`terraform destroy` で消えるようにするためである（I-7）。
- コードが変わらなかったデプロイは記録しない。`commit` は「その version を発行した commit」で、`master` の最新とは限らない。

## 6. 途中で失敗したとき

| 失敗した場所 | 利用者から見える状態 | 残る状態 |
|---|---|---|
| CI、認証、target の読み取り、成果物の確認 | 前のまま | 変化なし |
| ソースコードの複製 | 前のまま | 使われない複製の一部 |
| コードの更新、version の発行 | 前のまま（初回だけは下記） | `$LATEST` や、使われない version |
| alias の切り替え（関数が複数のとき） | 切り替えの済んだ関数だけ新しい | 済んだ関数の履歴は記録済み |
| 履歴の記録 | その関数は新しい | 履歴だけが古い |
| 画面の配置 | API は新しく、画面は前のまま、または片方だけ新しい | 新しい asset の一部 |
| cache の無効化 | 新しい（最長 1 秒の遅れ） | favicon などが古いことがある |

- どの場合も自動では戻さない。Actions で失敗した job を再実行すると、済んだ部分は同じ結果になり、残りが完了する。履歴だけが欠けた場合も、直前の version を正しく補って記録する。
- alias が切り替わった後に問題が見つかった場合は、rollback を行う。
- API は、古い画面から呼ばれることがある。画面と API を同時に変えるときは、古い画面でも動く変更にする。

### 初回

apply の直後、`live` は仮のコードの `$LATEST` を指す。最初のデプロイでは、コードを更新した時点で `live` にも反映され、続けて version 1 に切り替わる。戻せる version はないため、`previousVersion` は `null` になる。

## 7. 戻す（rollback）

```mermaid
stateDiagram-v2
    state "自動デプロイが有効" as AUTO
    state "自動デプロイが停止" as HOLD
    [*] --> AUTO
    AUTO --> AUTO: マージで自動デプロイ
    AUTO --> HOLD: Rollback workflow
    HOLD --> HOLD: マージ（警告だけを出す）
    HOLD --> AUTO: CI workflow を手動実行（最新の master をデプロイ）
```

- `live` を前の version に向け直し、履歴に `rollback` を記録する。build を伴わない。
- **履歴の最後が `rollback` の間、自動デプロイは全体を止める**。`master` には不具合のあるコードが残っているため、無関係なマージで元に戻るのを防ぐ。停止の状態は履歴から判断し、別の設定は持たない。
- 戻し先を省略すると、履歴の `previousVersion` を使う。続けて 2 回戻すと不具合のある version に進んでしまうため、直前の操作が rollback のときは version の指定を必須にする。
- version は設定も固定するので、環境変数や memory も当時の値に戻る。
- 対象は Lambda だけである。**画面を戻すときは、変更を revert してマージする**。画面の不具合で API が止まることはなく、revert の自動デプロイで足りる。
- `DEPLOY_ENABLED` が未設定でも実行できる。デプロイを止めている間にも戻せるようにするためである。

## 8. 権限

### 信頼する範囲

role `shbbs-deploy` の信頼 policy は、次の 2 つの完全一致だけを許可する。

| claim | 値 |
|---|---|
| `aud` | `sts.amazonaws.com` |
| `sub` | `repo:abettie@3390178/self-healing-bbs@1515032673:ref:refs/heads/master` |

- 数字は owner と repository の ID（公開情報）で、名前を再利用した別の repository を除外する [3]。この repository が新形式を使うことは、GitHub の API でも確認した。
- job に `environment` を付けると `sub` が変わり、認証に失敗する。
- `id-token: write` は deploy と rollback の job だけに付ける。PR と fork では `sub` が一致しない。
- **`pull_request_target`、`workflow_run`、`issue_comment` を使う workflow を追加しない**。これらは既定 branch の ref で動く [4] ため、外部の人が起こした event でも `sub` が `master` と同じになる。
- デプロイの job では、依存 package の install script を実行しない（`npm ci --ignore-scripts`）。cache も使わない。

### role の権限

| 対象 | 操作 |
|---|---|
| `deploy/target/*` | 読み取り |
| `deploy/history/{app}` | 読み取り、履歴の読み取り、書き込み |
| 対象の Lambda | コードの更新、version の発行、設定と alias の読み取り、alias の更新 |
| artifact 用 bucket の `source/*`、画面の bucket | 書き込みだけ |
| 2 つの distribution | cache の無効化 |

IAM の変更、`secret/*`、Lambda の設定の変更、ファイルの削除はできない。

### 公開される log

- role の ARN は GitHub の secret に置く。アカウント ID は mask する。
- `deploy/target/*` から読んだ bucket 名や ID は、読んだ直後に mask する。
- AWS のエラーは、message に ARN が入るため、処理の名前、エラーの種類、HTTP status だけを出す。詳細は CloudTrail で確認する。

## 9. 対象の追加（フェーズ 2）

`infra/deploy.tf` の `deploy_lambdas` に 1 行を足す。key は `apps/` の directory 名とし、`npm run build` で `apps/{app}/dist/index.mjs` ができるようにする。target、履歴、権限はこの map から作られ、workflow と script の変更は要らない。

- コードだけがマージされ、apply の前で target がない app は、対象外として無視する。
- target があるのに成果物がない場合は、何も変えずに失敗する。
- **マージすると、apply より先にコードがデプロイされる**。既存の関数が新しいリソースや環境変数を必要とする変更では、先に Terraform だけをマージして apply するか、`DEPLOY_ENABLED` を一時的に外す。

## 10. テスト

| 対象 | 方法 |
|---|---|
| デプロイ、rollback、失敗後の再実行 | `scripts/deploy/` の単体テスト（AWS は mock） |
| script の通しの動作 | 手元の AWS の模擬 server（moto）に対して、初回、2 回目、rollback、停止、再開を実行（作成時に実施） |
| 変更の有無の判定 | 一時的な git repository を使う単体テスト |
| Terraform | `npm run check:infra` |
| workflow の構文 | `actionlint`（作成時に実施。1.7.12 は `queue` に未対応で、その 2 件だけを指摘する） |
| OIDC の認証、権限の過不足、実際の配信 | AWS 上で確認した（[結合テスト仕様書](../../test/integration-test-spec.xlsx)） |

## 11. 出典

確認日はすべて 2026-12-28。

| 番号 | 内容 | URL |
|---|---|---|
| 1 | concurrency と `queue` | <https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency> |
| 2 | Lambda の `PublishVersion` | <https://docs.aws.amazon.com/lambda/latest/api/API_PublishVersion.html> |
| 3 | GitHub Actions の OIDC の `sub` | <https://docs.github.com/en/actions/reference/security/oidc> |
| 4 | event ごとの `GITHUB_REF` | <https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows> |
