# Slack への通知。SNS の topic に集め、Amazon Q Developer が Slack に表示する

resource "aws_sns_topic" "notifications" {
  name = "shbbs-notifications"
}

# --- 調査基盤の失敗 ---

# 定義は JSON に置き、単体テストと同じものを読む。
# 関数のエラーはアラームが通知するので、rule では起動できなかったものだけを扱い、二重の通知を避ける。
# 照合の起動の失敗は 5 分ごとに繰り返すので除く（通知が続くのを防ぐ）
locals {
  failure_notifications = jsondecode(file("${path.module}/failure-notifications.json"))
}

resource "aws_cloudwatch_event_rule" "failure" {
  for_each = local.failure_notifications

  name          = "shbbs-failure-${replace(each.key, "_", "-")}"
  description   = each.value.description
  event_pattern = jsonencode(each.value.pattern)
}

resource "aws_cloudwatch_event_target" "failure" {
  for_each = local.failure_notifications

  rule     = aws_cloudwatch_event_rule.failure[each.key].name
  arn      = aws_sns_topic.notifications.arn
  role_arn = aws_iam_role.notifications_events.arn

  input_transformer {
    input_paths = each.value.input_paths
    # jsonencode は < と > を \u003c と \u003e にするので、変数の記号に戻す
    input_template = replace(replace(jsonencode(each.value.template), "\\u003c", "<"), "\\u003e", ">")
  }

  depends_on = [aws_iam_role_policy.notifications_events]
}

data "aws_iam_policy_document" "notifications_events_assume_role" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["events.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "notifications_events" {
  name               = "shbbs-notifications-events"
  assume_role_policy = data.aws_iam_policy_document.notifications_events_assume_role.json
}

data "aws_iam_policy_document" "notifications_events" {
  statement {
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.notifications.arn]
  }
}

resource "aws_iam_role_policy" "notifications_events" {
  name   = "publish"
  role   = aws_iam_role.notifications_events.id
  policy = data.aws_iam_policy_document.notifications_events.json
}

# --- Slack の channel ---

# 通知だけに使う。更新と log の閲覧はできない
data "aws_iam_policy_document" "slack_channel" {
  statement {
    actions   = ["cloudwatch:Describe*", "cloudwatch:Get*", "cloudwatch:List*"]
    resources = ["*"]
  }
}

resource "aws_iam_policy" "slack_channel" {
  count = var.slack_notification != null ? 1 : 0

  name   = "shbbs-slack-channel"
  policy = data.aws_iam_policy_document.slack_channel.json
}

data "aws_iam_policy_document" "slack_channel_assume_role" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["chatbot.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "slack_channel" {
  count = var.slack_notification != null ? 1 : 0

  name               = "shbbs-slack-channel"
  assume_role_policy = data.aws_iam_policy_document.slack_channel_assume_role.json
}

resource "aws_iam_role_policy_attachment" "slack_channel" {
  count = var.slack_notification != null ? 1 : 0

  role       = aws_iam_role.slack_channel[0].name
  policy_arn = aws_iam_policy.slack_channel[0].arn
}

resource "aws_chatbot_slack_channel_configuration" "notifications" {
  count = var.slack_notification != null ? 1 : 0

  configuration_name = "shbbs-notifications"
  iam_role_arn       = aws_iam_role.slack_channel[0].arn
  slack_team_id      = var.slack_notification.workspace_id
  slack_channel_id   = var.slack_notification.channel_id
  sns_topic_arns     = [aws_sns_topic.notifications.arn]
  # 省くと AdministratorAccess になる
  guardrail_policy_arns = [aws_iam_policy.slack_channel[0].arn]
  logging_level         = "NONE"

  depends_on = [aws_iam_role_policy_attachment.slack_channel]
}
