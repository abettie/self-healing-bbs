# self-healing-bbs

障害発生時に、AI が自動で原因を調査し、結果を報告する仕組みを作る、学習・検証用のプロジェクトです。AI は調査と報告だけを行い、復旧は人が行います。

題材として、ログインとスレッド機能だけを備えた掲示板を AWS のサーバレス構成で作ります。詳しくは[要求定義](docs/requirements.md)を参照してください。

## 状態

フェーズ 1（掲示板、管理画面の投稿管理）とフェーズ 2（監視、Slack 通知、AI の自動調査）の開発が完了し、AWS で稼働中です。

結合テストの結果は[結合テスト仕様書](docs/test/integration-test-spec.xlsx)にあります。不合格はありませんが、検知時間の実測や、障害の検知から回復までの流れなど、未実施の項目があります。障害の注入はしないため、実際の障害での確認は、障害が起きたときに行います。

## しくみ

```mermaid
flowchart TD
    U["利用者"] --> B["掲示板"]
    M["外形監視とアラーム"] -->|監視| B
    M -->|検知| I["インシデントの記録"]
    I --> A["AI の調査（読み取り専用）"]
    A --> R["Slack と管理画面"]
    R --> H["人が復旧"]
    H --> B
```

## 使い方

| 画面 | 用途 |
|---|---|
| [掲示板](https://bbs.sandbox01.makedara.work/) | スレッドと返信の閲覧、投稿、自分の投稿の削除 |
| [管理画面](https://bbs-admin.sandbox01.makedara.work/) | 投稿の削除、インシデントと調査結果の確認、自動調査の停止 |

どちらもログインが必要です。アカウントは管理者が発行し、自己登録はできません（[構築手順](docs/runbook/aws-setup.md) 8 章）。

障害のときは、次の順に進みます。

1. Slack に通知が届きます。
2. 管理画面で調査結果を確認します。
3. 人が復旧します。AI は調査と報告だけを行います。

| したいこと | 手順書 |
|---|---|
| 一から構築する | [AWS 環境の構築手順](docs/runbook/aws-setup.md) |
| フェーズ 2（監視と自動調査）を始める | [フェーズ 2 の開始手順](docs/runbook/phase2-start.md) |
| デプロイする、前の version に戻す | [デプロイの運用手順](docs/runbook/deploy.md) |
| 監視を止める、再開する | [監視の開始と運用の手順](docs/runbook/monitoring.md) 4 章、2 章 |
| Slack の通知を設定する | [Slack 通知の設定手順](docs/runbook/slack.md) |
| API key を更新する | [調査エージェントの手順書](docs/runbook/investigator.md) 1.4、2 章 |
| 自動調査を止める | [調査エージェントの手順書](docs/runbook/investigator.md) 5 章 |
| すべて削除する | [AWS 環境の構築手順](docs/runbook/aws-setup.md) 10 章 |

費用の目安は、AWS が月約 0.45 USD の見込み（既存の hosted zone の月 0.50 USD を除く）、AI（Claude API）が上限の月 5 USD です。

## 進め方

Plan、Issue 作成、実装、テスト、PR 作成、マージまでを AI（Claude Code）が自律的に進めます。ユーザーは、判断が必要なときや情報が足りないときの確認に答え、ユーザーにしかできない操作を行います。

```mermaid
flowchart TD
    U["ユーザー"]
    L["司令塔（Opus）"]
    T["タスク担当（Opus）"]
    S["実装担当（Sonnet）"]

    L -->|確認事項| U
    U -->|回答| L
    L -->|タスクを割り当て| T
    T -->|結果を報告| L
    T -->|実装を依頼| S
    S -->|実装結果| T
```

| 役割 | 担当 |
|---|---|
| 司令塔 | タスク分けの手配、進捗管理、作業記録 |
| タスク担当 | 設計、実装結果の確認、PR、マージ |
| 実装担当 | 実装、単体テスト |

1. 司令塔の依頼を受けたサブエージェントが、全体をタスクに分けてタスク一覧に書き出します。
2. 司令塔がタスク一覧を確認してコミットします。
3. 司令塔がタスクを 1 つずつサブエージェントに割り当てます。
4. タスク担当が設計し、実装担当が実装します。タスク担当は差分とテスト結果を確認してマージします。
5. 司令塔が進捗とタスク間の整合性を確認し、作業記録を残します。

司令塔は進捗管理に専念し、ほかの作業をサブエージェントに任せることで、コンテキストの増加を抑えます。

## 開発ルール

- 機能ごとに Issue を分け、1 つの Issue に 1 つの PR を対応させます。PR が大きくなりすぎないよう、Issue を適宜細かく分けます。
- 作業 branch は `master` から作り、PR も `master` に向けます。
- PR の本文に `Close #{Issue番号}` を入れ、マージ時に Issue を閉じます。
- マージコミットは作らず、squash merge で履歴を一直線に保ちます。
- `master` へのマージで、AWS に自動でデプロイします。
- コードレビューは行わず、静的チェックと自動テストの成功をマージの条件とします。
- Terraform の plan / apply はユーザーが実行します。

AI 向けの詳しいルールは [CLAUDE.md](CLAUDE.md) にあります。

## 開発コマンド

前提は Node.js 24（`.nvmrc`）と Terraform 1.14 系です。

```bash
npm ci               # 依存を lockfile のとおりに入れる
npm run check        # 整形、lint、型チェック、テストをまとめて実行
npm run check:infra  # Terraform の整形と validate（AWS の認証は不要）
```

| コマンド | 内容 |
|---|---|
| `npm run format` | Prettier で整形する |
| `npm run format:check` | 整形の崩れを確認する |
| `npm run lint` | ESLint |
| `npm run typecheck` | root と全 package の型チェック |
| `npm run test` | Vitest |
| `npm run build` | 全 app を、それぞれの `dist/` に build する（`-w apps/bbs-api` などで 1 つだけ選べる） |
| `npm run check:infra` | `terraform fmt -check`、`init -backend=false`、`validate` |

package は `apps/` か `packages/` に追加し、次を用意して `npm install` を実行します。

- `package.json` の `typecheck` script（無いと `npm run typecheck` が失敗します）
- `tsconfig.base.json` を継承した `tsconfig.json`
- 画面の package は、自分の `vite.config.ts` でテストの環境（jsdom など）を指定する

TypeScript は、typescript-eslint が 7 系に未対応のため、6.0 系を使います。

## ドキュメント

手順書は[使い方](#使い方)の表を参照してください。

| 文書 | 保存先 |
|---|---|
| 要求定義 | [docs/requirements.md](docs/requirements.md) |
| 基本設計書 | [docs/design/basic-design.md](docs/design/basic-design.md) |
| 詳細設計書 | [docs/design/detail/](docs/design/detail/) |
| 解説文書（Cognito とのやり取り） | [docs/guide/cognito.md](docs/guide/cognito.md) |
| 結合テスト仕様書（Excel） | [docs/test/integration-test-spec.xlsx](docs/test/integration-test-spec.xlsx) |
| タスク一覧 | [docs/tasks.md](docs/tasks.md) |
| 作業記録 | [docs/work-log.md](docs/work-log.md) |
