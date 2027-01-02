# AWS 環境の構築手順

AWS 環境を最初に作るときの手順である。上から順に実行する。設計は[詳細設計書](../design/detail/web-delivery.md)を参照。

| 段階 | 章 | 時期 |
|---|---|---|
| 準備（[タスク一覧](../tasks.md)の UW-1） | 1〜3 | 初回の apply まで |
| 初回の apply（UW-2） | 4〜5 | 準備の後 |
| アプリのデプロイ（UW-2） | 7 | apply の後、続けて |
| アカウントの発行（UW-3） | 8 | デプロイの後、続けて |
| 予算の通知の有効化（UW-10） | 6 | apply の翌日以降（6 章だけは後回しにする） |
| フェーズ 2 の準備（UW-4、UW-5、UW-6） | [監視](monitoring.md) 1 章、[Slack](slack.md) 1〜2 章、[調査エージェント](investigator.md) 1〜2 章 | フェーズ 2 の開始まで |
| フェーズ 2 の開始（UW-7、UW-13） | **[フェーズ 2 の開始手順](phase2-start.md)** | 準備の後 |

初日は 1〜5 章、7 章、8 章の順に進める。費用は、フェーズ 2 まで含めて月 1 USD 未満（既存の hosted zone の費用を除く）の見込みで（[基本設計書](../design/basic-design.md) 11 章）、apply した時から発生し始める。2 章の bucket の費用はごくわずかである。

## 1. 前提の確認

次が必要である。

- Terraform 1.14 系、AWS CLI v2
- 対象の AWS アカウントの管理者権限（IAM、CloudFront、Budgets なども操作するため）

repository の直下で、最新の `master` にしてから、対象のアカウントにログインしていることを確認する。profile を使っている場合は、先に `export AWS_PROFILE=（profile 名）` を実行する。

```bash
git switch master && git pull
terraform version
aws sts get-caller-identity
```

`Account` が意図したアカウントであることを、必ず確かめる。続けて、hosted zone が見えることを確認する。

```bash
aws route53 list-hosted-zones-by-name --dns-name sandbox01.makedara.work --max-items 1 \
  --query 'HostedZones[].[Name,Config.PrivateZone]' --output text
```

`sandbox01.makedara.work.  False` と表示されれば正しい。

hosted zone の費用も予算で数えるため、tag を付ける。Terraform の管理外なので手動で行う。**直前の確認で名前が正しいことを確かめてから**実行する（一致する zone がないと、次の zone が返るため）。ほかの tag は残る。

```bash
ZONE_ID=$(aws route53 list-hosted-zones-by-name --dns-name sandbox01.makedara.work --max-items 1 \
  --query 'HostedZones[0].Id' --output text)
ZONE_ID=${ZONE_ID##*/}   # 先頭の /hostedzone/ を除く

aws route53 change-tags-for-resource --resource-type hostedzone --resource-id "$ZONE_ID" \
  --add-tags Key=Project,Value=self-healing-bbs

# 確認
aws route53 list-tags-for-resource --resource-type hostedzone --resource-id "$ZONE_ID"
```

> この手順書のコマンドは、アカウント ID や bucket 名を表示することがある。repository は公開されているため、出力を Issue や PR に貼らない。

## 2. state 用の bucket を作る

Terraform の state を保存する bucket を作る。初回に 1 度だけ行う。**2 つのブロックは同じ terminal で続けて実行する**。

```bash
TFSTATE_BUCKET="shbbs-tfstate-$(openssl rand -hex 6)"
echo "$TFSTATE_BUCKET"

aws s3api create-bucket --bucket "$TFSTATE_BUCKET" --region ap-northeast-1 \
  --create-bucket-configuration LocationConstraint=ap-northeast-1
```

```bash
# 公開の遮断
aws s3api put-public-access-block --bucket "$TFSTATE_BUCKET" \
  --public-access-block-configuration \
  BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true

# versioning（state を壊したときに戻せるようにする）
aws s3api put-bucket-versioning --bucket "$TFSTATE_BUCKET" \
  --versioning-configuration Status=Enabled

# 暗号化
aws s3api put-bucket-encryption --bucket "$TFSTATE_BUCKET" \
  --server-side-encryption-configuration \
  '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'

# 費用を予算で数えるための tag（Terraform の管理外なので手動で付ける。既存の bucket では tag 全体が置き換わる）
aws s3api put-bucket-tagging --bucket "$TFSTATE_BUCKET" \
  --tagging 'TagSet=[{Key=Project,Value=self-healing-bbs}]'

# bucket 名を Terraform に渡すファイルを作る
echo "bucket = \"$TFSTATE_BUCKET\"" > infra/backend.hcl
```

設定を確認する。

```bash
aws s3api get-public-access-block --bucket "$TFSTATE_BUCKET"
aws s3api get-bucket-versioning --bucket "$TFSTATE_BUCKET"
aws s3api get-bucket-encryption --bucket "$TFSTATE_BUCKET"
aws s3api get-bucket-tagging --bucket "$TFSTATE_BUCKET"
```

4 つの `Block` / `Ignore` / `Restrict` がすべて `true`、versioning が `Enabled`、暗号化が `AES256`、tag の `Project` が `self-healing-bbs` なら正しい。

## 3. 変数の値を用意する

```bash
cp infra/terraform.tfvars.example infra/terraform.tfvars
```

`infra/terraform.tfvars` を開き、値を書き換える。

| 変数 | 値 |
|---|---|
| `budget_notification_email` | 予算の通知を受け取るメールアドレス |

`monitoring_enabled` と `slack_notification` は書かない。通知は [Slack の手順書](slack.md) 2 章、監視は[フェーズ 2 の開始手順](phase2-start.md)で設定する。

2 つのファイルが git の管理外であることを確認する。2 行とも表示されれば正しい。

```bash
git check-ignore infra/backend.hcl infra/terraform.tfvars
```

## 4. 初回の apply

1 章の `git pull` とログインの確認を済ませておく。**ここから費用が発生する**（すべて削除する方法は 10 章）。

```bash
terraform -chdir=infra init -backend-config=backend.hcl
terraform -chdir=infra plan -out=tfplan
```

plan の結果で、次を確認する。

- `Plan: N to add, 0 to change, 0 to destroy.` となっている（変更と削除が 0）
- `aws_route53_zone` を**作る、変える、消す**という表示がない（`data.aws_route53_zone` の読み取りは正しい）

問題がなければ適用する。CloudFront と証明書の作成を含むため、10〜20 分ほどかかることがある。

```bash
terraform -chdir=infra apply tfplan
rm infra/tfplan
```

途中で失敗した場合は、原因を直してから `plan` と `apply` をやり直す。作成済みのリソースは引き継がれる。

## 5. 確認

```bash
terraform -chdir=infra plan
```

`No changes.` と表示されることを確認する。続けて、2 つの画面の状態を確認する。

```bash
for host in bbs bbs-admin; do
  curl -sS -o /dev/null -w "$host https: %{http_code}\n" "https://$host.sandbox01.makedara.work/"
  curl -sS -o /dev/null -w "$host http:  %{http_code}\n" "http://$host.sandbox01.makedara.work/"
done
```

| 要求 | 正しい結果 |
|---|---|
| HTTPS | **403**（画面のファイルをまだ配置していないため。デプロイの後は 200） |
| HTTP | 301（HTTPS へ転送） |

証明書や名前解決のエラーが出なければ、配信の基盤はできている。

API が、認証のない要求を拒否することも確認する。

```bash
for host in bbs bbs-admin; do
  curl -sS -w " $host: %{http_code}\n" "https://$host.sandbox01.makedara.work/api/me"
done
```

2 つとも `{"message":"Unauthorized"}` と **401** になれば正しい。

## 6. 予算の通知を有効にする

予算の上限は月 1.5 USD（プロジェクト自体の目安の 1 USD と、既存の hosted zone の 0.50 USD）で、tag `Project` の付いた費用だけを数える。tag を有効にするまでは費用が 0 と計算され、**通知は届かない**。tag は、リソースを作ってから一覧に現れるまで最大 24 時間かかるため、apply の翌日以降に行う。

1. AWS コンソールで [Cost allocation tags](https://console.aws.amazon.com/billing/home#/tags) を開く。
2. 「User-defined cost allocation tags」で `Project` を選び、「Activate」を押す。
3. さらに翌日以降、[Budgets](https://console.aws.amazon.com/billing/home#/budgets) で予算の実績が表示されることを確認する。

AWS Organizations を使っている場合、tag の有効化（手順 1・2）は支払いを管理する管理アカウントで行い、実績の確認（手順 3）は対象のアカウントで行う。ほかのアカウントで有効化の画面を操作すると、「アクセスが拒否されました」「コスト配分タグは、支払いアカウントレベルで管理されます」と表示される。

費用の見込みは約 0.95 USD（上限の約 63%）なので、実績 50%（0.75 USD）の通知は平常時にも届く見込みで、対応は不要である。80%（1.2 USD）以上の通知が届いたら、費用の内訳を確認する。

## 7. アプリのデプロイ

GitHub Actions が AWS にデプロイできるようにし、最初のデプロイを行う。

### 7.1 role の ARN を登録する

登録する値を表示する。

```bash
terraform -chdir=infra output -raw deploy_role_arn; echo
```

1. GitHub の [Actions secrets](https://github.com/abettie/self-healing-bbs/settings/secrets/actions) を開く（Settings → Secrets and variables → Actions → Secrets）。
2. 「New repository secret」を押し、次を入力して「Add secret」を押す。

| 項目 | 値 |
|---|---|
| Name | `DEPLOY_ROLE_ARN` |
| Secret | 上で表示した値（`arn:` から始まる 1 行） |

値にはアカウント ID が含まれる。variable ではなく **secret** に登録する。

### 7.2 デプロイを有効にする

1. 同じ画面の [Variables](https://github.com/abettie/self-healing-bbs/settings/variables/actions) を開く。
2. 「New repository variable」を押し、Name に `DEPLOY_ENABLED`、Value に `true` を入力して「Add variable」を押す。

以後、`master` へのマージで自動的にデプロイされる。

### 7.3 最初のデプロイを実行する

1. GitHub の [CI workflow](https://github.com/abettie/self-healing-bbs/actions/workflows/ci.yml) を開く。
2. 「Run workflow」を押し、branch が `master` であることを確認して、緑の「Run workflow」を押す。
3. 一覧に現れた実行を開き、`app`、`infra`、`changes`、`deploy` の 4 つが緑になるまで待つ。

`deploy` が skip された場合は、7.2 の名前と値を確認して、もう 1 度実行する。失敗した場合は[デプロイの運用手順](deploy.md)の「失敗したとき」を参照。

### 7.4 確認する

```bash
for host in bbs bbs-admin; do
  curl -sS -o /dev/null -w "$host 画面:   %{http_code}\n" "https://$host.sandbox01.makedara.work/"
  curl -sS -o /dev/null -w "$host 設定:   %{http_code}\n" "https://$host.sandbox01.makedara.work/config.json"
  curl -sS -o /dev/null -w "$host API:    %{http_code}\n" "https://$host.sandbox01.makedara.work/api/me"
done
aws lambda get-alias --region ap-northeast-1 --function-name shbbs-bbs-api --name live \
  --query FunctionVersion --output text
terraform -chdir=infra plan
```

| 対象 | 正しい結果 |
|---|---|
| 画面、設定 | 200 |
| API | 401（ログインしていないため） |
| `live` の version | `1` などの数字（`$LATEST` ではない） |
| `plan` | `No changes.`（デプロイによる変化を Terraform が戻そうとしない） |

以後のデプロイと、前の version に戻す方法は[デプロイの運用手順](deploy.md)を参照。

## 8. アカウントを発行する

掲示板には登録画面がなく、アカウントは AWS コンソールで発行する。検証用として次の 3 つを作る。

| User name | Email address | group |
|---|---|---|
| `user01` | `user01@example.com` | なし |
| `user02` | `user02@example.com` | なし |
| `admin01` | `admin01@example.com` | `admin` |

> - **実在する個人の氏名やメールアドレスは使わない**。`example.com` は例示用のドメインで、メールは誰にも届かない。
> - User name は、投稿者の名前として利用者全員に表示される。後から変更できない。

### ユーザを作る

1. AWS コンソールの[東京リージョンの Cognito](https://ap-northeast-1.console.aws.amazon.com/cognito/v2/idp/user-pools?region=ap-northeast-1) で、user pool `shbbs-users` を開く。
2. 「Users」→「Create user」を押す。
3. 次のとおり入力し、「Create user」を押す。

| 項目 | 値 |
|---|---|
| Invitation message | **Don't send an invitation** |
| User name | 上の表の値 |
| Email address | 上の表の値 |
| Mark email address as verified | **チェックを入れる** |
| Temporary password | 「Set a password」を選び、仮の password を入力する |

- password は 12 文字以上で、英大文字、英小文字、数字をすべて含める。ほかのサービスと同じものは使わない。
- 「Mark email address as verified」を忘れると、**メールアドレスでログインできない**。作成後でも、ユーザの画面の「User attributes」→「Edit」で検証済みにできる。

### 管理者にする

1. 「Users」で `admin01` を開く。
2. 「Group memberships」の「Add user to group」で `admin` を選び、追加する。

group の変更は、次にログインしたときから有効になる。

### 初回のログイン

作ったアカウントで、次の画面にログインできることを確認する。

| 画面 | アカウント | 確認すること |
|---|---|---|
| <https://bbs.sandbox01.makedara.work/> | `user01`、`user02` | スレッドの一覧が表示される |
| <https://bbs-admin.sandbox01.makedara.work/> | `admin01` | 投稿の管理画面が表示される |

作った直後の状態は「Force change password」で、最初のログインで本番の password に変更する。仮の password の期限は 7 日で、過ぎたらユーザを削除して作り直す。

password を忘れた場合、メールでの再設定はできない。ユーザの画面の「Actions」→「Reset password」は使わず、次のコマンドで設定し直す。値は画面と履歴に残さないよう、入力を求める形にしている。

```bash
POOL_ID=$(terraform -chdir=infra output -raw cognito_user_pool_id)
read -rs -p "新しい password: " NEW_PASSWORD && echo
aws cognito-idp admin-set-user-password --region ap-northeast-1 \
  --user-pool-id "$POOL_ID" --username user01 --password "$NEW_PASSWORD" --permanent
unset NEW_PASSWORD
```

### 無効にする

「Users」で対象を開き、「Actions」→「Disable user access」を押す。ログイン中の利用者が API を使えなくなるまで、最大 1 時間かかる。

## 9. つまずきやすい点

| 症状 | 原因と対応 |
|---|---|
| `init` で `Backend initialization required` や bucket 名の入力を求められる | `-backend-config=backend.hcl` を付けて実行する |
| `init` で `Backend configuration changed` | `backend.hcl` の bucket 名が前回と違う。正しい名前に直し、`-reconfigure` を付けて実行する |
| `plan` で変数の値を求められる | `infra/terraform.tfvars` がない。3 章を行う |
| `no matching Route 53 Hosted Zone found` | 別のアカウントにログインしている。1 章の確認を行う |
| `Error acquiring the state lock` | ほかの terminal で実行中でないか確認する。中断した実行が残っているだけなら、表示された ID で `terraform -chdir=infra force-unlock （ID）` を実行する |
| 証明書の検証が終わらない | NS 委譲を確認する。`dig +short NS sandbox01.makedara.work` が hosted zone の NS と一致するか比べる |
| `CNAMEAlreadyExists` | 同じドメインを使う別の distribution がある。そちらの設定を外す |
| OIDC provider が `EntityAlreadyExists` で失敗する | GitHub 用の OIDC provider がアカウントに既にある。消さずに、AI に「既存の OIDC provider を使う形に変更する」よう依頼する |
| レコードが `already exists` で失敗する | 同じ名前のレコードを手で作っている。不要なことを確かめて削除し、やり直す |
| 正しい password なのにメールアドレスでログインできない | email が検証済みになっていない。8 章の「ユーザを作る」を確認する |
| ログインできるが API が 503 を返す | アプリが未デプロイで、仮のコードが動いている。7 章を行う |
| apply の直後に名前解決できない | DNS の反映待ち。数分待つ |
| `Saved plan is stale` | plan の後に state が変わった。`plan` からやり直す |

## 10. すべて削除する

先に、GitHub の variable `DEPLOY_ENABLED` と secret `DEPLOY_ROLE_ARN` を削除する。残っていると、次のマージでデプロイが失敗する。

`terraform destroy` で、本プロジェクトのリソースを、**秘密情報と投稿データを含めてすべて**削除する。元には戻せない。既存の hosted zone は残る。GitHub の OIDC provider も削除されるため、同じアカウントのほかの用途で使い始めていないか確かめる。CloudFront の削除に時間がかかる。Slack の workspace の認可だけは残るので、[Slack の手順書](slack.md) 4 章で取り消す。

```bash
terraform -chdir=infra init -backend-config=backend.hcl
terraform -chdir=infra destroy
```

最後に、state 用の bucket を削除する。AWS コンソールの S3 で `infra/backend.hcl` に書いた bucket を選び、「空にする」を実行してから「削除」を行う。versioning が有効なため、CLI の `aws s3 rb --force` では削除できない。
