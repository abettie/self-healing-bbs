# CLAUDE.md

障害発生時に、AI が自動で原因を調査し、結果を報告する仕組みを作る、学習・検証用プロジェクト。調査エージェントは更新作業を一切行わず、復旧は人が行う。題材は AWS サーバレス構成の掲示板。開発も、ユーザーにしかできないこと以外をすべて AI が行う。

- 要求定義: `docs/requirements.md`

## グローバル設定との関係

グローバルの `CLAUDE.md` のうち、作業フローには **従わない**。

- 適用しない: 「開発フェーズの分離」「設計フェーズ」「実装フェーズ」の作業手順、`/ship-issue`、`.claude/plans/` の plan ファイルと、それを前提にした規則（PR 本文の plan リンク、plan 名に合わせた branch 名）、レビュー結果の保存（レビューを行わないため）
- 引き続き適用する: 日本語でのやり取り、Conventional Commits、コミット前の静的チェックと単体テスト、Slack、`terraform plan` / `terraform apply` を実行しないこと（ユーザーに依頼する）

## 基本方針

- Plan、Issue 作成、実装、テスト、PR 作成、マージまでを AI が自律的に進める。工程ごとの承認は求めない。
- 判断が必要なとき、情報が足りないときは、推測で進めずユーザーに確認する。
- コンテキストの増加を抑える。調査や作業はサブエージェントに任せ、報告は結論だけを短く返す。
- コードレビューは行わない（レビュー用のサブエージェントも起動しない）。静的チェックと自動テストの成功を確認してマージする。

## 役割

| 役割 | model | 担当 |
|---|---|---|
| 司令塔（メインセッション、1 つだけ） | Opus | タスク分けの手配、タスクの割り当て、進捗と整合性の確認、作業記録、ユーザーへの確認 |
| タスク担当（サブエージェント） | Opus | 1 つの Issue の設計、実装結果の確認、テスト、PR 作成、マージ |
| 実装担当（タスク担当が呼ぶサブエージェント） | Sonnet | 設計に沿った実装と単体テスト |

- 司令塔は進捗管理に専念し、Plan、コードの調査、実装を自分では行わない。
- タスク担当は `general-purpose` で起動する（`Plan` と `Explore` はこのファイルを読み込まない）。
- サブエージェントを起動するときは `model` を明示する。
- タスク担当は自分で実装せず、実装担当に任せて、その差分とテスト結果を自分で確認する。
- サブエージェントは、ユーザーへの確認事項があれば司令塔に返す。司令塔がユーザーに確認する。

## 開発の流れ

1. 司令塔がサブエージェント（`general-purpose`、Opus）にタスク分けを任せる。サブエージェントは全体をタスクに分けて `docs/tasks.md` に書き、要点だけを司令塔に返す。compact 後にこのファイルだけで再開できる内容にする。
2. 司令塔が `docs/tasks.md` を確認してコミットする。
3. 司令塔がタスク担当にタスクを割り当てる。
4. タスク担当が Issue 作成からマージまでを進め、Issue 番号、PR 番号、結果の要点を司令塔に返す。
5. 司令塔が他のタスクとの整合性を確認し、`docs/tasks.md` と `docs/work-log.md` を更新して、次のタスクを割り当てる。

タスクの修正や追加が必要になったら、司令塔が `docs/tasks.md` を更新する。

手動の `/compact` は行わず、ユーザーにも依頼しない。自動 compact が起きたら、司令塔は `docs/tasks.md` を読み直して再開する。

### 利用枠による割り当ての制限

司令塔は、タスクを割り当てる前に毎回、プランの利用枠の消費率を確認する。

```bash
jq -r '.updated_at, (.rate_limits // {} | to_entries[]? | "\(.key) \(.value.used_percentage // "-")% reset: \(.value.resets_at // empty | strflocaltime("%Y-%m-%d %H:%M"))")' ~/.cache/claude-statusline/"$CLAUDE_CODE_SESSION_ID".json
```

タスクは必ず 1 つずつ割り当てる。進行中のタスクがあるうちは、消費率にかかわらず新しいタスクを割り当てない（並列での割り当ては禁止）。進行中のタスクが完了したら消費率を確認し、次のとおり判断する。

| 7 日枠（`seven_day`） | 5 時間枠（`five_hour`） | 次のタスク |
|---|---|---|
| 95% 以上 | （問わない） | 割り当てない |
| 95% 未満 | 80% 以下 | 1 つだけ割り当てる |
| 95% 未満 | 80% 超 | 割り当てない |

- 進行中のタスクは、消費率が基準を超えても続ける。
- 割り当てを控えたら、消費率とリセット時刻をユーザーに伝える。リセット後に消費率を確認し直し、表に従って再開する。
- 値がない、または更新日時が 10 分以上前なら、一度応答してから読み直す。それでも取得できなければ、ユーザーに確認する。

## Issue・branch・PR

- 機能ごとに Issue を分け、Issue と PR を 1 対 1 にする。PR が大きくなりそうなら Issue を細かく分ける。
- 作業 branch は最新の `master` から作る。名前は `issue-{番号}-{slug}`（slug は英数字とハイフンの kebab-case）。
- PR は `master` に向ける。本文に変更の概要、関連する設計書へのリンク、`Close #{Issue番号}` を入れる。
- タスクは直列で進める。作業は worktree で行い、司令塔が使う直下の作業 directory と分ける。
- マージコミットは作らない。`master` への追従は rebase、PR のマージは squash merge（`gh pr merge --squash --delete-branch`）で行い、1 Issue を 1 コミットにする。
- `docs/tasks.md` と `docs/work-log.md` は Issue と PR を作らず、司令塔が `master` に直接コミットする。
  - 必須の CI を通すため、先に `records/` で始まる branch（例: `records/t18-done`）に push する。CI の `app` と `infra` の成功後に、同じ commit を `master` へ push し、記録用の branch を消す。

## ドキュメント

| 文書 | 保存先 | 形式 |
|---|---|---|
| 基本設計書 | `docs/design/basic-design.md` | Markdown |
| 詳細設計書 | `docs/design/detail/{機能名}.md` | Markdown |
| 結合テスト仕様書 | `docs/test/integration-test-spec.xlsx` | Excel |
| タスク一覧 | `docs/tasks.md` | Markdown |
| 作業記録 | `docs/work-log.md` | Markdown |

- 設計書は、構成図、ER 図、シーケンス図、状態遷移図などの mermaid 図を使い、ユーザーが理解しやすい形にする。
- 仕様を変える PR には、対応する設計書の更新も含める。
- Excel ファイルは競合を解消できないため、複数のタスクで同時に更新しない。
- repository は公開されている。秘密情報はどの文書にも書かない。

## 作業記録

司令塔が `docs/work-log.md` に時系列で追記する。時刻は日本時間。

| 日時 | 種別 | 内容 | Issue | PR | context |
|---|---|---|---|---|---|
| 2026-01-01 10:00 | 開始 | （タスク内容を一言で） | #1 | - | 12% |
| 2026-01-01 11:30 | 完了 | （タスク内容を一言で） | #1 | #2 | 15% |
| 2026-01-01 12:00 | compact | （自動 compact の発生時の状況） | - | - | 80% |

- 種別は `開始`（タスクを割り当てた）、`完了`、`compact` のいずれか。Issue と PR の番号は、分かる場合に書く。
- compact が起きたら必ず記録する。
- context は司令塔の消費率（context window 全体に対する割合。画面の statusline と同じ）。次のコマンドで取得する。

  ```bash
  jq -r '"\(.updated_at) \(.context_window | if .total_input_tokens and .context_window_size then "\(.total_input_tokens * 100 / .context_window_size | round)%" else "-" end)"' ~/.cache/claude-statusline/"$CLAUDE_CODE_SESSION_ID".json
  ```

- 値がない、または更新日時が 10 分以上前なら `-` とし、推測値を書かない。
