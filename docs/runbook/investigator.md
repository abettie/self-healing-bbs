# 調査エージェントの準備と運用の手順

AI による自動調査に使う API key の登録と、動作の確認の手順である。仕組みは[詳細設計書](../design/detail/investigator.md)を参照。

| 内容 | 章 | 行う時期 |
|---|---|---|
| Claude Console の準備と API key の登録（[タスク一覧](../tasks.md)の UW-6） | 1〜2 | フェーズ 2 の apply（UW-7）まで |
| 疎通確認 | 3 | [フェーズ 2 の開始手順](phase2-start.md) 8 章（UW-7）、key や model を変えた後 |
| 失敗したとき、止めるとき | 4〜5 | 必要なとき |

コマンドは repository の直下で、AWS を操作できる profile を使って実行する。

## 1. Claude Console を準備する

[Claude Console](https://platform.claude.com/) の組織の管理者（admin）で行う。API の利用料は claude.ai の料金とは別で、Console の残高から支払う。残高が 5 USD 以上あることを確認しておく。

### 1.1 専用の workspace を作る

1. [workspace の作成画面](https://platform.claude.com/settings/workspaces/new)を開く。
2. `self-healing-bbs` など、分かりやすい名前で作る。

ほかの用途と費用や上限を分けるためである。

### 1.2 月の上限を 5 USD にする

1. [Spend limits](https://platform.claude.com/spending/spend-limits) を開く。
2. 「Workspace limits」で 1.1 の workspace を選ぶ。
3. 「Monthly spend limit」を **5 USD** にする。

プログラムも月 5 USD を超えないように止まる。この設定は二重の備えである。上限は UTC の月初（日本時間の 1 日 9 時）に戻る。

### 1.3 データの保持を確認する

Claude Opus 5.6 は、送ったデータが 30 日間保持される設定でないと使えない。

- **通常の組織は、何もしなくてよい**。標準の設定で条件を満たす。
- データを保持しない契約（Zero Data Retention）の組織だけは、[Data retention](https://platform.claude.com/data-controls/retention) で 1.1 の workspace を選び、「Standard data retention」にして保存する。

### 1.4 API key を作る

1. [Service accounts](https://platform.claude.com/keys/service-accounts) で service account を作り、1.1 の workspace に追加する。人に結び付かない、プログラム用のアカウントである。
2. [API keys](https://platform.claude.com/keys/api-keys) の「Create key」を押す。ほかの接続方法を勧められたら「Somewhere else」を選ぶ。
3. 次のように設定して作る。

| 項目 | 値 |
|---|---|
| Expires | 検証を終える予定より後の日付。期限が切れると調査が失敗し、Slack に通知が届く |
| Linked account | 1 で作った service account |
| Scope | 1.1 の workspace |

key は 1 度しか表示されない。**画面を閉じずに、続けて 2 章を行う**。file やメモには保存しない。

## 2. API key を AWS に登録する

次のブロックを、**まとめて貼り付けて実行する**。「API key:」と表示されたら key を貼り付けて Enter を押す。入力した key は画面に表示されず、履歴にも残らない。

```bash
(
  set -euo pipefail
  umask 077
  INPUT=$(mktemp)            # key を渡すための一時ファイル。終わると消える
  trap 'rm -f "$INPUT"' EXIT
  read -rsp "API key: " CLAUDE_KEY; echo
  [[ "$CLAUDE_KEY" == sk-ant-* ]] || { echo "key の形式が違います。やり直してください"; exit 1; }
  export CLAUDE_KEY
  jq -n '{Name: "/self-healing-bbs/secret/claude-api-key", Type: "SecureString", Overwrite: true,
          Value: env.CLAUDE_KEY}' > "$INPUT"
  aws ssm put-parameter --region ap-northeast-1 --cli-input-json "file://$INPUT" >/dev/null
  echo "登録しました"
)
```

「登録しました」と表示されれば、UW-6 は完了である。Console の画面を閉じてよい。key を作り直したときも、同じブロックを実行する。実行中の Lambda には最長 5 分で反映される。

## 3. 疎通確認をする

`terraform apply` の後、CI workflow を手動で実行して（[デプロイの運用手順](deploy.md) 1 章）、`investigator` のコードを配置してから行う。自動調査は無効のままでよい。フェーズ 2 の開始では、同じ内容が[開始手順](phase2-start.md) 8 章にある。

### 3.1 安い model で確かめる

```bash
RESULT=$(mktemp)
AWS_MAX_ATTEMPTS=1 aws lambda invoke --region ap-northeast-1 \
  --function-name shbbs-investigator --qualifier live \
  --cli-binary-format raw-in-base64-out --cli-read-timeout 700 \
  --payload '{"action":"manual","model":"claude-haiku-5-5"}' \
  --query FunctionError --output text "$RESULT"
cat "$RESULT"; echo; rm "$RESULT"
```

数分かかることがある。1 行目に `None`、2 行目に `"outcome":"COMPLETED"` を含む結果が表示されれば成功である。費用は約 0.01 USD で、`costUsd` に表示される。

- 2 行目が `null` なら、コードがまだ配置されていない。CI workflow の結果を確認する。
- `"outcome":"SKIPPED"` と `"reason":"MONTHLY_LIMIT"` なら、月の残りが 1 USD 未満である。翌月まで待つ。
- `errorMessage` が表示されたら 4 章で調べる。

Slack に「疎通確認の結果が出ました」が届くことも確かめる。

### 3.2 本番の model で確かめる

3.1 が成功したら、`claude-haiku-5-5` を `claude-opus-5-6` に変えて、もう 1 度実行する。データの保持の条件は、この model でだけ確かめられる。費用は 0.1〜0.4 USD 程度である。

### 3.3 費用を突き合わせる

Claude Console の使用量の画面で、1.1 の workspace の費用が、2 回の `costUsd` の合計とほぼ同じであることを確かめる。

## 4. 失敗したとき

Slack に「AI の調査が失敗しました」と届いたときや、3 章で失敗したときは、CloudWatch Logs の `/aws/lambda/shbbs-investigator` で `investigation_failed` の `failureReason` を見る。

| `failureReason` | 原因と対応 |
|---|---|
| `API_KEY_NOT_REGISTERED` | key が未登録である。2 章を行う |
| `API_AUTHENTICATION` | key が無効か期限切れである。1.4 と 2 章をやり直す |
| `API_BAD_REQUEST` | 1.2 の上限に達したか、1.3 の条件を満たしていない。Console で両方を確認する。問題がなければコードの不具合である |
| `API_BILLING` | Console の残高が足りない。追加する |
| `API_RATE_LIMITED`、`API_UNAVAILABLE` | Claude API の混雑や障害である。[状況](https://status.claude.com/)を確認し、後でやり直す |
| `REFUSED`、`INVALID_RESPONSE` | AI が報告を作れなかった。同じ log の `claude_call` を確認する |
| `INTERNAL_ERROR` | AWS の権限や table の問題である。同じ log の `error` を確認する |

失敗した調査は、自動ではやり直さない。人がインシデントを調べる。

## 5. 止めるとき

- 自動調査を止めるには、管理画面の「自動調査」で無効にする。検知と通知は続く。実行中の調査は止まらず、最長 10 分で終わる。
- 急いで完全に止めるときは、Console の [API keys](https://platform.claude.com/keys/api-keys) で key を無効にする。key が漏れた疑いがあるときも、まずこれを行う。
