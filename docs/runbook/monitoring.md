# 監視の開始と運用の手順

外形監視とアラームを動かし始めるときと、止めるときの手順である。**フェーズ 2 を始めるときは、1 章の後、[フェーズ 2 の開始手順](phase2-start.md)を使う**。2 章は、監視を止めた後に再開するときに使う。

仕組みは[詳細設計書](../design/detail/monitoring.md)を参照。

| やりたいこと | 章 |
|---|---|
| 外形監視用アカウントを登録する（[タスク一覧](../tasks.md)の UW-4） | 1 |
| 監視を再開する | 2 |
| アラームの原因を調べる | 3 |
| 監視を止める | 4 |

監視は、変数 `monitoring_enabled` を有効にするまで動かない。それまでに `terraform apply` をしても問題はない。

コマンドはすべて、repository の直下で実行する。出力にはアカウント ID などが含まれることがあるため、Issue や PR に貼らない。

## 1. 外形監視用アカウントを登録する

[AWS 環境の構築手順](aws-setup.md)の 4 章（初回の apply）が済んでいることが前提である。

次のブロックを、**1 つの terminal でまとめて実行する**。password は自動で作られ、画面にも履歴にも残らない。人が控える必要はない。

```bash
(
  set -euo pipefail
  umask 077
  INPUT=$(mktemp)            # password を渡すための一時ファイル。終わると消える
  trap 'rm -f "$INPUT"' EXIT
  POOL_ID=$(terraform -chdir=infra output -raw cognito_user_pool_id)
  PROBE_PASSWORD="Aa1$(openssl rand -hex 24)"
  export POOL_ID PROBE_PASSWORD PROBE_USER=probe AWS_REGION=ap-northeast-1

  # アカウントを作る（既にあれば、そのまま使う）
  aws cognito-idp admin-get-user --user-pool-id "$POOL_ID" --username "$PROBE_USER" >/dev/null 2>&1 ||
    aws cognito-idp admin-create-user --user-pool-id "$POOL_ID" --username "$PROBE_USER" \
      --message-action SUPPRESS >/dev/null

  # password を設定する
  jq -n '{UserPoolId: env.POOL_ID, Username: env.PROBE_USER, Password: env.PROBE_PASSWORD, Permanent: true}' > "$INPUT"
  aws cognito-idp admin-set-user-password --cli-input-json "file://$INPUT"

  # 同じ値を SSM に登録する
  jq -n '{Name: "/self-healing-bbs/secret/probe-credentials", Type: "SecureString", Overwrite: true,
          Value: ({username: env.PROBE_USER, password: env.PROBE_PASSWORD} | tojson)}' > "$INPUT"
  aws ssm put-parameter --cli-input-json "file://$INPUT" >/dev/null

  echo "登録しました"
)
```

「登録しました」と表示されれば完了である。途中で失敗した場合は、原因を直してもう 1 度実行する。

- このアカウントを group `admin` に**入れない**。
- username の `probe` は、監視の投稿の投稿者名として、投稿が消えるまでの間だけ一覧に表示される。
- password を変えたいときも、同じブロックを実行する。監視には最長 10 分で反映される。それまでの間は、外形監視が失敗することがある。

## 2. 監視を有効にする

### 2.1 準備を確認する

次の 3 つを、この順に済ませておく。

1. 監視と `incident-handler` を含む最新の `master` での `terraform apply`（監視は無効のまま）
2. CI workflow の手動実行（[デプロイの運用手順](deploy.md) 1 章）
3. 1 章のアカウントの登録

`probe` と `incident-handler` がデプロイ済みであることを確認する。

```bash
for name in shbbs-probe shbbs-incident-handler; do
  aws lambda get-alias --region ap-northeast-1 --function-name "$name" --name live \
    --query FunctionVersion --output text
done
```

どちらも `1` などの数字なら正しい。`$LATEST` の場合は未デプロイなので、上の 2 を行う。

### 2.2 手動で 1 回実行する

```bash
RESULT=$(mktemp)
aws lambda invoke --region ap-northeast-1 --function-name shbbs-probe --qualifier live \
  --query FunctionError --output text "$RESULT"
cat "$RESULT"; echo; rm "$RESULT"
```

1 行目に `None`、2 行目に `{"ok":true}` が表示されれば成功である。1 行目は異常終了の有無（`None` は異常なし）、2 行目は `probe` の結果を表す。`errorMessage` が表示された場合は、`Probe failed at` に続く段階を 3 章の表で調べる。**成功するまで先に進まない**。

1 章の前に実行して `credentials` で失敗した場合は、1 章の後も最長 10 分は同じ失敗が続く（古い値を記憶しているため）。時間をおいて、もう 1 度実行する。

### 2.3 有効にする

`infra/terraform.tfvars` を次のようにする（行がなければ足す）。

```hcl
monitoring_enabled = true
```

変更の内容を確認する。

```bash
terraform -chdir=infra plan -out=tfplan
```

`Plan: 5 to add, 1 to change, 0 to destroy.` となり、追加がアラーム 5 個、変更が `aws_scheduler_schedule.probe` だけなら正しい。

続けて適用する。直前に手動で 1 回実行し、結果が CloudWatch に届くのを待つことで、開始直後の誤報を防ぐ。

```bash
RESULT=$(mktemp)
aws lambda invoke --region ap-northeast-1 --function-name shbbs-probe --qualifier live \
  --query FunctionError --output text "$RESULT"
cat "$RESULT"; echo; rm "$RESULT"
```

2.2 と同じ 2 行が表示されたら、次を実行する。異なる場合は、適用せずに 3 章で調べる。

```bash
sleep 90
terraform -chdir=infra apply tfplan
rm infra/tfplan
```

### 2.4 確認する

5 分ほど待ってから、アラームの状態を見る。

```bash
aws cloudwatch describe-alarms --region ap-northeast-1 --alarm-name-prefix shbbs- \
  --query 'MetricAlarms[].[AlarmName,StateValue]' --output text
```

7 個とも `OK` なら完了である。`shbbs-probe-failure` だけが `ALARM` の場合は、さらに 5 分待っても戻らなければ 3 章で調べる。

## 3. アラームの原因を調べる

| アラーム | 意味 |
|---|---|
| `shbbs-bbs-api-5xx` | 掲示板 API が 5xx を返した |
| `shbbs-bbs-api-errors` | `bbs-api` が異常終了した、または timeout した |
| `shbbs-bbs-api-throttles` | `bbs-api` が同時実行数の上限に達した |
| `shbbs-dynamodb-errors` | 投稿 table の操作に失敗した |
| `shbbs-probe-failure` | 外形監視が失敗した、または動いていない |
| `shbbs-incident-handler-errors` | 障害の記録の処理が失敗した。掲示板の障害ではない。`/aws/lambda/shbbs-incident-handler` の log を見る |
| `shbbs-investigator-errors` | AI の調査が失敗した。掲示板の障害ではない。[調査エージェントの手順書](investigator.md) 4 章を見る |

外形監視がどの段階で失敗したかは、次のコマンドで分かる（直近 30 分）。

```bash
aws logs tail /aws/lambda/shbbs-probe --region ap-northeast-1 --since 30m --format short \
  --filter-pattern '{ $.event = "probe_failed" }'
```

| `stage` | 主な原因と対応 |
|---|---|
| `credentials` | 認証情報が未登録か、形が違う。1 章を行う |
| `login` | password の不一致、アカウントの無効化。1 章をやり直すと直ることが多い |
| `list`、`create`、`detail`、`delete` | 掲示板の障害。`status` を確認し、`apiRequestId` で `/aws/apigateway/shbbs-bbs-api` の log を探す |
| `cleanup` | 前回の監視の投稿を消せない。掲示板の削除の障害 |

何も表示されず、`shbbs-probe-failure` が `ALARM` のままなら、`probe` が起動していない。監視が有効か、`probe` の同時実行数が 0 になっていないかを確認する。

題名が「【自動監視】」で始まる投稿が一覧に残っている場合は、外形監視が回復すれば自動で消える。急ぐときは、管理画面から削除してよい。

## 4. 監視を止める

`infra/terraform.tfvars` の `monitoring_enabled` を `false` にし、`plan` と `apply` を行う。上の表のうち、`shbbs-incident-handler-errors` と `shbbs-investigator-errors` を除くアラーム 5 個が削除され、外形監視の定期実行が止まる。未解決のインシデントがあれば、5 分ほどで「監視の停止」として完了になる。再開するときは 2.2 から行う。
