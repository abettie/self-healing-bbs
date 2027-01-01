# インシデントの記録と集約。アラームの変化と、5 分ごとの照合で動く

locals {
  incident_handler_name = "shbbs-incident-handler"
  incident_alarm_names  = [for alarm in local.incident_alarms : alarm.name]
  default_event_bus_arn = "arn:aws:events:${local.region}:${data.aws_caller_identity.current.account_id}:event-bus/default"
}

# --- Lambda ---

module "incident_handler" {
  source = "./modules/lambda"

  name        = local.incident_handler_name
  timeout     = 30
  memory_size = 256

  environment = {
    INCIDENTS_TABLE_NAME = aws_dynamodb_table.incidents.name
    ALARM_NAMES          = jsonencode(local.incident_alarm_names)

    NOTIFICATION_TOPIC_ARN = aws_sns_topic.notifications.arn
    ADMIN_URL              = module.admin_site.url

    INVESTIGATOR_FUNCTION_ARN = module.investigator.alias_arn
  }
}

data "aws_iam_policy_document" "incident_handler" {
  statement {
    actions = [
      "dynamodb:GetItem",
      "dynamodb:Query",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:DeleteItem",
    ]
    resources = [aws_dynamodb_table.incidents.arn]
  }

  statement {
    actions   = ["cloudwatch:DescribeAlarms"]
    resources = ["arn:aws:cloudwatch:${local.region}:${data.aws_caller_identity.current.account_id}:alarm:*"]
  }

  statement {
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.notifications.arn]
  }

  statement {
    actions   = ["lambda:InvokeFunction"]
    resources = [module.investigator.alias_arn]
  }

  # 起動できなかったことを、失敗の送信先の event bus に送る
  statement {
    actions   = ["events:PutEvents"]
    resources = [local.default_event_bus_arn]
  }
}

resource "aws_iam_role_policy" "incident_handler" {
  name   = "app"
  role   = module.incident_handler.role_name
  policy = data.aws_iam_policy_document.incident_handler.json
}

# 何度実行しても結果が同じなので、やり直してよい
resource "aws_lambda_function_event_invoke_config" "incident_handler" {
  function_name                = module.incident_handler.function_name
  qualifier                    = module.incident_handler.alias_name
  maximum_retry_attempts       = 2
  maximum_event_age_in_seconds = 300

  destination_config {
    on_failure {
      destination = local.default_event_bus_arn
    }
  }

  # 権限がないと、送信先の設定に失敗する
  depends_on = [aws_iam_role_policy.incident_handler]
}

# --- アラームの状態の変化 ---

resource "aws_cloudwatch_event_rule" "incident_alarm" {
  name = "shbbs-incident-alarm"

  event_pattern = jsonencode({
    source        = ["aws.cloudwatch"]
    "detail-type" = ["CloudWatch Alarm State Change"]
    detail        = { alarmName = local.incident_alarm_names }
  })
}

resource "aws_cloudwatch_event_target" "incident_alarm" {
  rule = aws_cloudwatch_event_rule.incident_alarm.name
  arn  = module.incident_handler.alias_arn
}

resource "aws_lambda_permission" "incident_alarm" {
  action        = "lambda:InvokeFunction"
  function_name = module.incident_handler.function_name
  qualifier     = module.incident_handler.alias_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.incident_alarm.arn
}

# --- 照合 ---

data "aws_iam_policy_document" "incident_scheduler_assume_role" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["scheduler.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
  }
}

resource "aws_iam_role" "incident_scheduler" {
  name               = "${local.incident_handler_name}-scheduler"
  assume_role_policy = data.aws_iam_policy_document.incident_scheduler_assume_role.json
}

data "aws_iam_policy_document" "incident_scheduler" {
  statement {
    actions   = ["lambda:InvokeFunction"]
    resources = [module.incident_handler.alias_arn]
  }
}

resource "aws_iam_role_policy" "incident_scheduler" {
  name   = "invoke"
  role   = aws_iam_role.incident_scheduler.id
  policy = data.aws_iam_policy_document.incident_scheduler.json
}

# 発報中に監視を止めると OK の event が届かないので、監視が無効でも止めない
resource "aws_scheduler_schedule" "incident_reconcile" {
  name                = "shbbs-incident-reconcile"
  schedule_expression = "rate(5 minutes)"
  state               = "ENABLED"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = module.incident_handler.alias_arn
    role_arn = aws_iam_role.incident_scheduler.arn
    input    = jsonencode({ action = "reconcile" })

    retry_policy {
      maximum_retry_attempts       = 0
      maximum_event_age_in_seconds = 60
    }
  }

  depends_on = [aws_iam_role_policy.incident_scheduler]
}

# --- 受信処理の失敗 ---

# incident_alarms に入れると、自分の失敗でインシデントを作ろうとする
resource "aws_cloudwatch_metric_alarm" "incident_handler_errors" {
  alarm_name         = "shbbs-incident-handler-errors"
  alarm_description  = "incident-handler の実行が失敗した"
  namespace          = "AWS/Lambda"
  metric_name        = "Errors"
  dimensions         = { FunctionName = module.incident_handler.function_name }
  treat_missing_data = "notBreaching"
  statistic          = "Sum"
  period             = 60
  # 5 分ごとの照合が失敗し続けたときに、通知が 5 分ごとに繰り返されるのを防ぐ
  evaluation_periods  = 15
  datapoints_to_alarm = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
}
