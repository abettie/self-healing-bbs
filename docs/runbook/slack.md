# Slack 通知の設定手順

障害の検知、調査結果、回復を Slack に届けるための設定である。上から順に実行する。仕組みは[詳細設計書](../design/detail/notification.md)を参照。

| 段階 | 章 | 時期 |
|---|---|---|
| Slack と AWS の接続、変数の設定（[タスク一覧](../tasks.md)の UW-5） | 1〜2 | フェーズ 2 の apply（UW-7）まで |
| 届くことの確認 | 3 | [フェーズ 2 の開始手順](phase2-start.md) 7 章（UW-7）、設定を変えた後 |
| 通知を止める | 4 | 必要なとき |

Slack の token や password を、AWS や repository に登録する作業はない。

**channel 名、channel ID、workspace ID は、Issue や PR に貼らない**。repository は公開されているためである。

## 1. Slack と AWS をつなぐ

必要なものは、対象の AWS アカウントの管理者権限と、Slack の workspace に app を追加できる権限である。追加に承認が必要な workspace では、Slack の管理者に「Amazon Q Developer」の承認を依頼する。

### 1.1 workspace を認可する

1. 対象の AWS アカウントにログインし、<https://console.aws.amazon.com/chatbot/> を開く（オハイオのリージョンが表示されるのは正しい）。
2. 「Configure a chat client」で **Slack** を選び、**Configure** を押す。
3. Slack の画面に移る。**右上の一覧で、通知先の workspace を選ぶ**。
4. 内容を確認し、**Allow**（許可する）を押す。

AWS の画面に戻り、workspace の名前が表示されれば完了である。**続けて表示される「Configure new channel」は押さない**。channel の設定は Terraform が作る。

### 1.2 channel に app を招待する

Slack で通知先の channel を開き、次の文を送る。

```text
/invite @Amazon Q
```

確認が表示されたら **Invite Them**（招待する）を押す。

## 2. 変数を設定する

1. workspace ID を調べる。repository の直下で実行する。`T` で始まる値が workspace ID である。

   ```bash
   aws chatbot describe-slack-workspaces --region us-east-2 \
     --query 'SlackWorkspaces[].[SlackTeamId,SlackTeamName]' --output text
   ```

2. channel ID を調べる。Slack の左の一覧で channel 名を右クリックし、「リンクをコピー」を選ぶ。URL の末尾の、`C` か `G` で始まる値が channel ID である。
3. `infra/terraform.tfvars` に、調べた値を書き足す。

   ```hcl
   slack_notification = {
     workspace_id = "T0123456789"
     channel_id   = "C0123456789"
   }
   ```

4. git の管理外であることを確認する。file 名が表示されれば正しい。

   ```bash
   git check-ignore infra/terraform.tfvars
   ```

ここまでで UW-5 は完了である。**この時点では apply しない**。[フェーズ 2 の開始手順](phase2-start.md)（UW-7）でまとめて反映する。

## 3. 届くことを確認する

`terraform apply` の後に行う。フェーズ 2 の開始では、同じ内容が[開始手順](phase2-start.md) 7 章にある。

### 3.1 テスト送信

```bash
aws sns publish --region ap-northeast-1 \
  --topic-arn "$(terraform -chdir=infra output -raw notification_topic_arn)" \
  --message '{"version":"1.0","source":"custom","content":{"textType":"client-markdown","title":"通知のテスト","description":"*太字* と改行の確認\n2 行目"},"metadata":{"enableCustomActions":false}}' \
  --query MessageId --output text
```

Slack に「通知のテスト」が届き、「太字」が太く、2 行に分かれて表示されれば成功である。届かない場合は、次を上から確認する。

| 確認すること | 対応 |
|---|---|
| channel に「Amazon Q」が参加しているか | 1.2 を行う |
| channel ID と workspace ID が正しいか | 2 章で直し、`plan` と `apply` を行う |
| `terraform plan` に差分が残っていないか | `apply` を行う |
| topic に登録があるか（下のコマンドで `https` が表示されるか） | 表示されなければ、表示内容を添えて AI に相談する |

```bash
aws sns list-subscriptions-by-topic --region ap-northeast-1 \
  --topic-arn "$(terraform -chdir=infra output -raw notification_topic_arn)" \
  --query 'Subscriptions[].Protocol' --output text
```

### 3.2 更新できないことの確認

Slack の channel で、次の文を送る。存在しない関数を指定しているので、仮に権限があっても影響はない。

```text
@Amazon Q lambda delete-function --function-name shbbs-not-exist --region ap-northeast-1
```

実行の確認を求められたら実行し、**権限がないという内容のエラーになれば正しい**。「関数が見つからない」というエラーの場合は、更新の権限が付いている。4 章で通知を止め、AI に相談する。

### 3.3 検知と回復の通知を有効にする

検知と回復の通知は、`apply` の後に CI workflow を手動で実行する（[デプロイの運用手順](deploy.md) 1 章）と届き始める。フェーズ 2 の開始手順に含まれているので、追加の作業はない。

## 4. 通知を止める

`infra/terraform.tfvars` から `slack_notification` を消し、`plan` と `apply` を行う。channel の設定と、その権限だけが削除される。再開するときは 2 章の 3 から行う。

workspace の認可も取り消す場合は、`apply` の後に 1.1 の画面で workspace を選び、削除する。認可は Terraform の管理外なので、`terraform destroy` では消えない。
