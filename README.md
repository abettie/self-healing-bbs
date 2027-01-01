# self-healing-bbs

障害発生時に、AI が自動で原因を調査し、結果を報告する仕組みを作る、学習・検証用のプロジェクトです。AI は調査と報告だけを行い、復旧は人が行います。

題材として、ログインとスレッド機能だけを備えた掲示板を AWS のサーバレス構成で作ります。詳しくは[要求定義](docs/requirements.md)を参照してください。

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
- `master` へのマージで、AWS に自動でデプロイします（有効にするまでは動きません）。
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

| 文書 | 保存先 | 状態 |
|---|---|---|
| 要求定義 | [docs/requirements.md](docs/requirements.md) | 作成済み |
| タスク一覧 | [docs/tasks.md](docs/tasks.md) | 作成済み |
| 作業記録 | [docs/work-log.md](docs/work-log.md) | 作成済み |
| 基本設計書 | [docs/design/basic-design.md](docs/design/basic-design.md) | 作成済み |
| 詳細設計書 | [docs/design/detail/](docs/design/detail/) | 機能ごとに追加中 |
| AWS 環境の構築手順 | [docs/runbook/aws-setup.md](docs/runbook/aws-setup.md) | 作成済み |
| フェーズ 2 の開始手順 | [docs/runbook/phase2-start.md](docs/runbook/phase2-start.md) | 作成済み |
| デプロイの運用手順 | [docs/runbook/deploy.md](docs/runbook/deploy.md) | 作成済み |
| 監視の開始と運用の手順 | [docs/runbook/monitoring.md](docs/runbook/monitoring.md) | 作成済み |
| Slack 通知の設定手順 | [docs/runbook/slack.md](docs/runbook/slack.md) | 作成済み |
| 調査エージェントの準備と運用の手順 | [docs/runbook/investigator.md](docs/runbook/investigator.md) | 作成済み |
| 結合テスト仕様書（Excel） | [docs/test/integration-test-spec.xlsx](docs/test/integration-test-spec.xlsx) | フェーズ 1 を作成済み |
