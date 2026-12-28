# デプロイの運用手順

日常のデプロイと、前の version に戻す手順である。最初のデプロイは[AWS 環境の構築手順](aws-setup.md)の 7 章で行う。仕組みは[詳細設計書](../design/detail/deployment.md)を参照。

| やりたいこと | 章 |
|---|---|
| 変更を反映する | 1 |
| API を前の version に戻す | 2 |
| 戻した後に、修正をデプロイする | 3 |
| 画面を前の状態に戻す | 4 |
| デプロイの履歴を見る | 5 |
| 自動デプロイを止める | 6 |

## 1. デプロイする

`master` にマージすると、CI の成功後に自動で反映される。文書だけの変更では動かない。

次の場合は手動で実行する。

- `terraform apply` で **Lambda の設定（memory、環境変数など）を変えた後**。実行するまで反映されない
- `terraform apply` で新しい Lambda を作った後
- 前の version に戻した後（3 章）
- コードの変更の CI やデプロイが失敗したままになっているとき（後から文書だけをマージしても、失敗した変更は反映されない）

手動での実行方法:

1. GitHub の [CI workflow](https://github.com/abettie/self-healing-bbs/actions/workflows/ci.yml) を開く。
2. 「Run workflow」を押し、branch が `master` であることを確認して、緑の「Run workflow」を押す。
3. 一覧に現れた実行を開き、`deploy` が緑になるまで待つ。

### 失敗したとき

失敗した実行を開き、「Re-run jobs」→「Re-run failed jobs」を押す。済んだ部分は二重に反映されない。成果物の保存期限（7 日）を過ぎていたら、上の手順で新しく実行する。

| 症状 | 原因と対応 |
|---|---|
| `deploy` が skip される | `DEPLOY_ENABLED` が `true` でない、文書だけの変更、または CI の失敗 |
| `deploy` は成功したが「より新しい commit」と表示される | 後からマージした変更の実行が反映する。そちらを確認する |
| 「自動デプロイを止めている」という警告が出る | 前の version に戻した後の状態。3 章を行う |
| AWS の認証で失敗する | secret `DEPLOY_ROLE_ARN` の値を確認する |
| `AccessDenied` | Terraform の変更が未適用。`terraform apply` を行う |

## 2. API を前の version に戻す

1. GitHub の [Rollback workflow](https://github.com/abettie/self-healing-bbs/actions/workflows/rollback.yml) を開き、「Run workflow」を押す。
2. branch が `master` であることを確認し、次を入力して実行する。

| 項目 | 値 |
|---|---|
| `app` | 戻す Lambda（例: `bbs-api`） |
| `version` | 空なら直前の version。特定の version に戻すときは番号 |

3. 実行が緑になったら、画面で動作を確認する。

- 戻した後は、**自動デプロイが止まる**。続けて 3 章を行う。
- 既に 1 度戻した後で、さらに前に戻すときは `version` の指定が必要である。番号は 5 章で調べる。
- 環境変数や memory も、その version を発行した時の値に戻る。投稿データは変わらない。

### GitHub Actions が使えないとき

AWS CLI で直接戻す。番号は 5 章で調べる。

```bash
aws lambda update-alias --region ap-northeast-1 \
  --function-name shbbs-bbs-api --name live \
  --function-version （戻す番号） --query FunctionVersion --output text
```

この方法では履歴が残らず、自動デプロイも止まらない。GitHub Actions が使えるようになったら、**次のマージの前に**、同じ番号を指定して Rollback workflow を実行する。

## 3. 戻した後に、修正をデプロイする

1. 不具合の修正、または原因の変更の revert を `master` にマージする。自動デプロイは行われず、警告だけが出る。
2. 1 章の手順で、CI workflow を手動で実行する。

成功すると、以後の自動デプロイも再開する。**修正をマージする前に手動で実行すると、不具合のあるコードが再び反映される**。

## 4. 画面を前の状態に戻す

原因の PR を revert し、`master` にマージする。CI の成功後に自動で反映される。API を戻していて自動デプロイが止まっている場合は、続けて 1 章の手動実行を行う。

## 5. 履歴を見る

```bash
aws ssm get-parameter-history --region ap-northeast-1 \
  --name /self-healing-bbs/deploy/history/bbs-api \
  --query 'Parameters[].Value' --output text | tr '\t' '\n'
```

下ほど新しい。最初の `{}` は「履歴なし」を表す。`operation` は操作、`version` は操作後の番号、`previousVersion` はその直前の番号、`commit` はコードの commit、`at` は時刻（UTC）である。

## 6. 自動デプロイを止める

GitHub の [Variables](https://github.com/abettie/self-healing-bbs/settings/variables/actions) で `DEPLOY_ENABLED` を削除する。再開するときは、値 `true` で作り直す。止めている間も、2 章の手順で戻すことはできる。

止めている間の変更は、再開しただけでは反映されない。再開後に 1 章の手動実行を行う。
