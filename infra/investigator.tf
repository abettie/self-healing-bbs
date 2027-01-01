# 調査エージェント。incident-handler か管理者が非同期で起動する

# --- Lambda ---

module "investigator" {
  source = "./modules/lambda"

  # 読み取り専用 role の信頼 policy と同じ名前にする
  name        = local.investigator_role_name
  timeout     = 660
  memory_size = 512

  environment = {
    INCIDENTS_TABLE_NAME     = aws_dynamodb_table.incidents.name
    NOTIFICATION_TOPIC_ARN   = aws_sns_topic.notifications.arn
    ADMIN_URL                = module.admin_site.url
    INVESTIGATION_TARGETS    = local.investigation_targets
    CLAUDE_API_KEY_PARAMETER = aws_ssm_parameter.secret["secret/claude-api-key"].name
  }
}

# AWS 管理の key で暗号化しているので、KMS の権限は要らない
data "aws_iam_policy_document" "investigator" {
  statement {
    actions = [
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:DeleteItem",
    ]
    resources = [aws_dynamodb_table.incidents.arn]
  }

  statement {
    actions   = ["ssm:GetParameter"]
    resources = [aws_ssm_parameter.secret["secret/claude-api-key"].arn]
  }

  statement {
    actions   = ["sts:AssumeRole"]
    resources = [aws_iam_role.investigation.arn]
  }

  statement {
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.notifications.arn]
  }

  # 起動できなかったことを、失敗の送信先の event bus に送る
  statement {
    actions   = ["events:PutEvents"]
    resources = [local.default_event_bus_arn]
  }
}

resource "aws_iam_role_policy" "investigator" {
  name   = "app"
  role   = module.investigator.role_name
  policy = data.aws_iam_policy_document.investigator.json
}

# 調査は 1 件につき 1 回だけなので、やり直さない
resource "aws_lambda_function_event_invoke_config" "investigator" {
  function_name                = module.investigator.function_name
  qualifier                    = module.investigator.alias_name
  maximum_retry_attempts       = 0
  maximum_event_age_in_seconds = 300

  destination_config {
    on_failure {
      destination = local.default_event_bus_arn
    }
  }

  # 権限がないと、送信先の設定に失敗する
  depends_on = [aws_iam_role_policy.investigator]
}

# --- 調査の失敗 ---

resource "aws_cloudwatch_metric_alarm" "investigator_errors" {
  alarm_name          = "shbbs-investigator-errors"
  alarm_description   = "investigator の実行が失敗した"
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = module.investigator.function_name }
  treat_missing_data  = "notBreaching"
  statistic           = "Sum"
  period              = 60
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
}
