# フェーズ 2 の開始手順

監視、Slack 通知、自動調査を動かし始めるときの手順である（[タスク一覧](../tasks.md)の UW-7 と UW-13）。**このページを上から順に実行すれば終わる**。ほかの手順書は、うまくいかないときだけ開く。

| 章 | 内容 | 変わること |
|---|---|---|
| 1 | 準備の確認 | なし |
| 2 | Terraform の適用（監視は無効のまま） | 通知、調査、管理 API のリソースができる |
| 3 | デプロイ | 新しいコードが動く |
| 4 | デプロイの後の plan | なし（確認だけ） |
| 5 | rollback、停止、再開の確認 | 掲示板 API が一時的に前の version になる |
| 6 | 外形監視の手動実行 | なし（確認だけ） |
| 7 | Slack のテスト送信 | Slack に通知が届く |
| 8 | 調査エージェントの疎通確認 | AI の費用が 0.1〜0.5 USD 程度かかる |
| 9 | 監視の有効化 | 障害の検知と通知が始まる |
| 10 | 自動調査の有効化 | 障害のときに AI が調査する |

この順序には理由がある。監視を先に有効にすると、仮のコードのまま障害を見落としたり、準備の途中で誤報が出たりする。自動調査は、疎通確認が済むまで有効にしない。

**途中でやめてもよい**。どの章の後で止めても、掲示板はそのまま使える。再開するときは、1 章のログインの確認をしてから続きを行う。ただし、5 章だけは最後（5.4）まで続けて行う。途中で止めると、自動デプロイが止まったままになる。

> コマンドの出力には、アカウント ID などが含まれることがある。Issue や PR に貼らない。

## 1. 準備を確認する

次の 3 つが済んでいることを確かめる。

| 作業 | 手順書 |
|---|---|
| 外形監視用アカウントの登録（UW-4） | [監視](monitoring.md) 1 章 |
| Slack の認可、app の招待、変数の設定（UW-5） | [Slack](slack.md) 1〜2 章 |
| Claude の API key の登録（UW-6） | [調査エージェント](investigator.md) 1〜2 章 |

以後のコマンドは、すべて repository の直下で、**管理者権限の profile** を使って実行する。profile を使っている場合は、先に `export AWS_PROFILE=（profile 名）` を実行する。

```bash
git switch master && git pull
aws sts get-caller-identity
grep -E '^ *(slack_notification|monitoring_enabled)' infra/terraform.tfvars
```

- `Account` が意図したアカウントである。
- `slack_notification` の行が表示される。
- `monitoring_enabled` の行は**表示されない**（表示されて `true` なら、その行を消す）。

## 2. Terraform を適用する

```bash
terraform -chdir=infra init -backend-config=backend.hcl
terraform -chdir=infra plan -out=tfplan
```

最後の行の `Plan: … to add, … to change, 0 to destroy.` を見て、次を確認する。

- **`0 to destroy`** である。1 つでも削除や置き換え（`must be replaced`）があれば、適用せずに AI に相談する。
- 追加に `investigator`、`ops`、`notifications`、`slack_channel` を含む名前がある。
- 追加に `aws_cloudwatch_metric_alarm.incident` が**ない**（監視は 9 章で有効にする）。

問題がなければ適用する。CloudFront の設定の変更を含むため、数分かかることがある。

```bash
terraform -chdir=infra apply tfplan
rm infra/tfplan
```

Slack の設定の作成で失敗した場合は、[Slack の手順書](slack.md) 1〜2 章を確かめ、`plan` からやり直す。

## 3. デプロイする

適用した設定は、デプロイするまで反映されない。

1. GitHub の [CI workflow](https://github.com/abettie/self-healing-bbs/actions/workflows/ci.yml) を開く。
2. 「Run workflow」を押し、branch が `master` であることを確認して、緑の「Run workflow」を押す。
3. 一覧に現れた実行を開き、`deploy` が緑になるまで待つ。

5 つの関数がデプロイされたことを確認する。

```bash
for name in bbs-api probe incident-handler investigator ops-api; do
  echo "$name: $(aws lambda get-alias --region ap-northeast-1 --function-name "shbbs-$name" \
    --name live --query FunctionVersion --output text)"
done
```

5 つとも数字なら正しい。`$LATEST` がある場合は、`deploy` の結果を確認し、もう 1 度実行する。

## 4. plan に差分がないことを確認する

結合テスト P1-703 に当たる。

```bash
terraform -chdir=infra plan
```

`No changes.` と表示されれば合格である。差分が出た場合は、適用せずに AI に相談する。

## 5. rollback、停止、再開を確認する

結合テスト P1-704 と P1-705 に当たる。監視を始めた後だと誤報の原因になりうるため、ここで行う。**AI の実装作業や PR のマージが動いていないときに、5.4 まで続けて行う**。

### 5.1 戻す関数を決める

```bash
for app in bbs-api incident-handler; do
  echo "$app: $(aws ssm get-parameter --region ap-northeast-1 \
    --name "/self-healing-bbs/deploy/history/$app" --query Parameter.Value --output text)"
done
```

`bbs-api` の `previousVersion` が数字なら **`bbs-api`**、`null` なら **`incident-handler`** を使う。`version`（今の番号）と `previousVersion`（戻る番号）を控える。

### 5.2 前の version に戻す

1. GitHub の [Rollback workflow](https://github.com/abettie/self-healing-bbs/actions/workflows/rollback.yml) を開き、「Run workflow」を押す。
2. `app` に 5.1 で決めた関数を入れ、`version` は空のまま実行する。
3. 緑になったら、5.1 のコマンドをもう 1 度実行する。`operation` が `rollback` になり、`version` が控えた `previousVersion` と同じなら正しい。
4. [掲示板](https://bbs.sandbox01.makedara.work/)で、一覧の表示と投稿ができることを確かめる。

### 5.3 自動デプロイが止まることを確かめる

過去の自動デプロイをやり直し、反映されないことを見る。新しくマージする必要はない。

1. [CI workflow の一覧](https://github.com/abettie/self-healing-bbs/actions/workflows/ci.yml?query=branch%3Amaster+event%3Apush)を開く。
2. `deploy` が緑の実行（skip ではないもの）のうち、最も新しいものを開く。
3. 右上の「Re-run jobs」→「Re-run all jobs」を押す。
4. 終わったら `deploy` を開き、「**rollback 後のため自動デプロイを止めています**」という警告があることを確かめる。「より新しい commit がある」と出た場合は、開く実行が古い。2 からやり直す。
5. 5.1 のコマンドで、`version` が 5.2 の後から変わっていないことを確かめる。

### 5.4 再開する

1. 3 章と同じ手順で、CI workflow を手動で実行する。
2. 5.1 のコマンドで、`operation` が `deploy` に戻り、`version` が 5.1 で控えた番号か、それより新しい番号になっていれば正しい。
3. 3 章の確認のコマンドで、5 つとも数字であることを確かめる。

## 6. 外形監視を手動で実行する

```bash
RESULT=$(mktemp)
aws lambda invoke --region ap-northeast-1 --function-name shbbs-probe --qualifier live \
  --query FunctionError --output text "$RESULT"
cat "$RESULT"; echo; rm "$RESULT"
```

1 行目に `None`、2 行目に `{"ok":true}` が表示されれば成功である。異なる場合は、[監視の手順書](monitoring.md) 3 章で調べる。成功するまで 9 章に進まない。

## 7. Slack に届くことを確認する

### 7.1 テスト送信

```bash
aws sns publish --region ap-northeast-1 \
  --topic-arn "$(terraform -chdir=infra output -raw notification_topic_arn)" \
  --message '{"version":"1.0","source":"custom","content":{"textType":"client-markdown","title":"通知のテスト","description":"*太字* と改行の確認\n2 行目"},"metadata":{"enableCustomActions":false}}' \
  --query MessageId --output text
```

Slack に「通知のテスト」が届き、「太字」が太く、2 行に分かれて表示されれば成功である。届かない場合は、[Slack の手順書](slack.md) 3.1 の表で調べる。

### 7.2 Slack から更新できないことの確認

Slack の channel で、次の文を送る。存在しない関数を指定しているので、仮に権限があっても影響はない。

```text
@Amazon Q lambda delete-function --function-name shbbs-not-exist --region ap-northeast-1
```

実行の確認を求められたら実行し、**権限がないという内容のエラーになれば正しい**。「関数が見つからない」というエラーの場合は、更新の権限が付いている。[Slack の手順書](slack.md) 4 章で通知を止め、AI に相談する。

## 8. 調査エージェントの疎通を確認する

自動調査は無効のままで行う。

### 8.1 安い model（Haiku）

```bash
RESULT=$(mktemp)
AWS_MAX_ATTEMPTS=1 aws lambda invoke --region ap-northeast-1 \
  --function-name shbbs-investigator --qualifier live \
  --cli-binary-format raw-in-base64-out --cli-read-timeout 700 \
  --payload '{"action":"manual","model":"claude-haiku-5-5"}' \
  --query FunctionError --output text "$RESULT"
cat "$RESULT"; echo; rm "$RESULT"
```

数分かかることがある。次の 3 つがそろえば成功である。

- 1 行目が `None` で、2 行目に `"outcome":"COMPLETED"` がある。
- Slack に「疎通確認の結果が出ました」が届く。
- [管理画面](https://bbs-admin.sandbox01.makedara.work/incidents)の「インシデント」に、手動の確認として表示される。

監視がまだ無効でアラームが存在しないため、報告にそのことが書かれていても問題ない。失敗した場合は、[調査エージェントの手順書](investigator.md) 3.1 の説明と 4 章で調べる。**成功するまで 8.2 に進まない**。

### 8.2 本番の model（Opus）

8.1 の `claude-haiku-5-5` を `claude-opus-5-6` に変えて、もう 1 度実行する。成功の条件は 8.1 と同じである。費用は 0.1〜0.4 USD 程度で、`costUsd` に表示される。

### 8.3 費用を突き合わせる

Claude Console の使用量の画面で、専用の workspace の費用が、2 回の `costUsd` の合計とほぼ同じであることを確かめる。反映に時間がかかる場合は、後で確かめてもよい。

## 9. 監視を有効にする

`infra/terraform.tfvars` に次の 1 行を足す。

```hcl
monitoring_enabled = true
```

変更の内容を確認する。

```bash
terraform -chdir=infra plan -out=tfplan
```

`Plan: 5 to add, 1 to change, 0 to destroy.` となり、追加がアラーム 5 個、変更が `aws_scheduler_schedule.probe` だけなら正しい。

適用の直前に 6 章のコマンドをもう 1 度実行し、同じ 2 行が表示されたら、**続けて**次を実行する。結果が CloudWatch に届くのを待つことで、開始直後の誤報を防ぐ。

```bash
sleep 90
terraform -chdir=infra apply tfplan
rm infra/tfplan
```

5 分ほど待ってから、アラームの状態を見る。

```bash
aws cloudwatch describe-alarms --region ap-northeast-1 --alarm-name-prefix shbbs- \
  --query 'MetricAlarms[].[AlarmName,StateValue]' --output text
```

7 個とも `OK` なら完了である。`shbbs-probe-failure` だけが `ALARM` の場合は、さらに 5 分待つ。戻らなければ[監視の手順書](monitoring.md) 3 章で調べる。

## 10. 自動調査を有効にする

1. [管理画面](https://bbs-admin.sandbox01.makedara.work/investigation)に管理者でログインし、「自動調査」を開く。
2. 「今月の AI の費用」が表示され、8 章の費用が含まれていることを確かめる。
3. 「自動調査を有効にする」を押し、確認の表示で OK を押す。「現在の状態」が「有効」になったことを確かめる。

これで、フェーズ 2 の開始は完了である。終わったことを AI に伝えると、続けて結合テスト（T17）を行う。

止めるときは、自動調査は[調査エージェントの手順書](investigator.md) 5 章、監視は[監視の手順書](monitoring.md) 4 章、通知は [Slack の手順書](slack.md) 4 章を見る。
