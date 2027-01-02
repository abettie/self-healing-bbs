# 詳細設計書: Terraform の土台と画面の配信基盤

| 項目 | 内容 |
|---|---|
| 作成日 | 2026-12-28 |
| 対象 | `infra/` の共通設定、2 つの画面の配信、予算の通知、秘密情報の入れ物 |
| 対応する要求 | I-1〜I-7、N-1、N-2、N-3、N-6 |
| 前提 | [基本設計書](../basic-design.md) 2 章、3 章、8 章、9 章 |
| 適用の手順 | [AWS 環境の構築手順](../../runbook/aws-setup.md) |

API と認証は[認証と API の骨格](auth-and-api.md)を参照。デプロイ用の権限は[デプロイ](deployment.md)を参照。

## 1. 構成

```mermaid
flowchart LR
    B["ブラウザ"] -->|HTTPS| CF
    R["Route 53<br/>A / AAAA alias"] -.->|名前解決| CF

    subgraph SITE["infra/modules/site（ドメインごとに 1 組）"]
        CF["CloudFront"]
        FN["CloudFront Function<br/>画面遷移の書き換え"]
        ACM["ACM 証明書<br/>us-east-1"]
        S3[("S3 非公開<br/>ap-northeast-1")]
        CF --- FN
        CF --- ACM
        CF -->|"既定の path（OAC で署名）"| S3
    end

    CF -->|"/api/*"| API["HTTP API"]
```

2 つの画面は同じ構成なので、module `infra/modules/site` を 2 回使う。

| module | ドメイン | リソース名の接頭辞 |
|---|---|---|
| `bbs_site` | `bbs.sandbox01.makedara.work` | `shbbs-bbs` |
| `admin_site` | `bbs-admin.sandbox01.makedara.work` | `shbbs-admin` |

### ファイル

| ファイル | 内容 |
|---|---|
| `versions.tf`、`providers.tf`、`backend.tf` | Terraform と provider の version、共通の tag、state の保存先 |
| `locals.tf`、`variables.tf`、`outputs.tf` | 共通の値、利用者が渡す値、出力 |
| `dns.tf` | 既存の hosted zone の参照 |
| `sites.tf`、`modules/site/` | 画面の配信 |
| `budget.tf` | 予算の通知 |
| `secrets.tf` | 秘密情報の入れ物 |

## 2. Terraform の共通設定

| 項目 | 決定 |
|---|---|
| provider | `hashicorp/aws` の 6.75 以降の 6 系。`.terraform.lock.hcl` を commit して version を固定する |
| `us-east-1` の扱い | 証明書のリソースに `region` を指定する。provider 6 系の機能で、別名の provider が要らない |
| state | S3 backend。bucket 名だけを git 管理外の `backend.hcl` で渡す |
| 利用者が渡す値 | `budget_notification_email` だけ。git 管理外の `terraform.tfvars` に書く |
| hosted zone | **data source で参照するだけ**とし、zone と NS 委譲のリソースは定義しない。`destroy` をしても zone は残る |

## 3. 画面の配信

### リクエストの処理

```mermaid
sequenceDiagram
    actor U as ブラウザ
    participant C as CloudFront
    participant F as CloudFront Function
    participant S as S3

    U->>C: GET /threads/abc
    alt HTTP の場合
        C-->>U: 301（HTTPS へ転送）
    else HTTPS の場合
        C->>F: viewer request
        Note over F: 最後の区切りに「.」が無ければ<br/>/index.html に書き換える
        F-->>C: /index.html
        C->>S: 署名付きの要求（OAC）
        S-->>C: index.html
        C-->>U: 200
    end
```

| path の例 | 転送先の S3 の object |
|---|---|
| `/`、`/threads/abc` | `/index.html` |
| `/assets/index-abc.js`、`/config.json` | そのまま |

- 画面の URL の最後の区切りには `.` を使えない。画面を作るタスク（T06、T07）は、URL に ID を使う場合も `.` を含めない。
- 存在しないファイルへの要求は、404 ではなく **403** になる。S3 は、一覧の権限（`s3:ListBucket`）がない相手に object の有無を知らせないためである。
- `custom_error_response` は使わない。distribution 全体に効き、API の 403 / 404 まで画面に置き換えて障害を隠すためである。

### 設定

| 項目 | 値 |
|---|---|
| S3 | public access をすべて遮断。bucket policy は、対応する distribution からの `s3:GetObject` だけを許可し、HTTPS 以外を拒否する |
| TLS | 1.2 以上（`TLSv1.2_2021`） |
| HTTP | 画面は HTTPS に転送、API は HTTPS だけを受け付ける |
| cache | 画面は `Managed-CachingOptimized`、API は `Managed-CachingDisabled` |
| response header | 画面は専用の policy（HSTS、Content-Security-Policy など）、API は `Managed-SecurityHeadersPolicy` |
| 配信の範囲 | `PriceClass_200`（日本を含む） |

- `Cache-Control` を持たない object は、CloudFront に 24 時間 cache される。`index.html` と `config.json` は、[デプロイ](deployment.md)の処理が `Cache-Control: no-cache` を付けて配置する。
- Content-Security-Policy の内容と理由は[ユーザサービス画面](bbs-web.md)の 5 章を参照。

### API の経路の追加

module の変数 `api_routes` に、評価する順に並べて渡す。掲示板の画面は `/api/*` だけを、管理画面は次の 2 つを渡す。

```hcl
module "admin_site" {
  # ...
  api_routes = [
    { path_pattern = "/api/ops/*", domain_name = "（管理 HTTP API の host 名）" },
    { path_pattern = "/api/*", domain_name = "（掲示板 HTTP API の host 名）" },
  ]
}
```

- **狭い path を先に置く**。CloudFront は上から順に評価し、最初に一致したものを使う。
- `domain_name` に `https://` を含めない。`aws_apigatewayv2_api` の `api_endpoint` は含むため、取り除いて渡す。
- path はそのまま API に届く。HTTP API の route は `/api/` から始まる形で定義し、stage は `$default` を使う（stage 名が path に入らないようにするため）。
- 利用者の `Authorization` を含む header、cookie、query string は API に渡る。`Host` だけは API のものに置き換わる。

## 4. 証明書と DNS

証明書はドメインごとに発行し、DNS で検証する。distribution は検証の完了を待ってから作る。既存の hosted zone に追加するのは、ドメインごとに次の 3 レコードだけである。

| レコード | 用途 |
|---|---|
| CNAME | 証明書の検証と自動更新 |
| A、AAAA（alias） | CloudFront への転送 |

同じ名前のレコードが既にある場合は、上書きせずに apply が失敗する。

## 5. 予算の通知

月 1.5 USD（プロジェクト自体の目安の 1 USD と、既存の hosted zone の 0.50 USD）の予算を作り、次の時点でメールを送る。

| 種類 | しきい値 |
|---|---|
| 実績 | 50%、80%、100% |
| 予測 | 100% |

- 対象は tag `Project=self-healing-bbs` の費用だけとする。**cost allocation tag を有効にするまで、対象の費用は 0 と計算され、通知は届かない**。
- 対象には hosted zone と state 用の bucket も含める。どちらも Terraform の管理外なので、tag は手動で付ける。
- 請求データの更新は 1 日 1 回以上で、すぐには通知されない。予測の通知には、約 5 週間分の利用実績が必要である [1]。
- 通知であり、利用を止める機能ではない。

## 6. 秘密情報の入れ物

```mermaid
sequenceDiagram
    actor U as ユーザー
    participant T as Terraform
    participant P as Parameter Store
    participant S as state

    U->>T: 初回の apply
    T->>P: 仮の値で SecureString を作る（value_wo）
    T->>S: 名前などだけを保存（値は保存しない）
    U->>P: CLI で本物の値に上書き
    U->>T: 2 回目以降の apply
    Note over T,P: すべての変更を無視するため、<br/>本物の値は変わらない
```

| parameter | 値を登録する時期 |
|---|---|
| `/self-healing-bbs/secret/probe-credentials` | UW-4 |
| `/self-healing-bbs/secret/claude-api-key` | UW-6 |

- `value_wo` は、値を state にも plan にも残さない。
- `lifecycle.ignore_changes = all` とする。provider（6.75.0）は、説明文など tag 以外の属性が変わると、値を含めて parameter を書き直す。**属性を後から変えると本物の値が失われるおそれがある**ため、すべての変更を無視する。
- 属性を変えたい場合は、parameter を作り直し、値を登録し直す。

## 7. 削除

`terraform destroy` で、hosted zone と state 用の bucket を除くすべてを削除できる。

- 画面の bucket は `force_destroy = true` とし、中身があっても削除できる。中身は build で再生成できるため、versioning は使わない。
- 後続タスクが作る bucket、log group、table にも、削除を妨げる設定（deletion protection など）を付けない。

## 8. テスト

| 対象 | 方法 |
|---|---|
| Terraform | `npm run check:infra`（`fmt`、`validate`） |
| 画面遷移の書き換え | `infra/modules/site/spa-rewrite.test.ts` |
| 実際の動作 | 構築手順の「確認」。AWS 上で確認した（[結合テスト仕様書](../../test/integration-test-spec.xlsx)） |

## 9. 出典

確認日は 2026-12-28。

| 番号 | 内容 | URL |
|---|---|---|
| 1 | AWS Budgets の更新頻度と予測 | <https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-best-practices.html> |
| 2 | S3 と OAC | <https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-s3.html> |
| 3 | API Gateway に渡す header の policy | <https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/using-managed-origin-request-policies.html> |
| 4 | provider の `aws_ssm_parameter` の実装 | <https://github.com/hashicorp/terraform-provider-aws/blob/v6.75.0/internal/service/ssm/parameter.go> |
