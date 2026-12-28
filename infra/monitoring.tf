# 障害の検知

resource "aws_cloudwatch_log_metric_filter" "dynamodb_errors" {
  name           = "shbbs-dynamodb-errors"
  log_group_name = module.bbs_api.log_group_name
  pattern        = "{ $.event = \"dynamodb_error\" }"

  metric_transformation {
    namespace     = "SelfHealingBbs"
    name          = "DynamoDbErrors"
    value         = "1"
    default_value = "0"
  }
}

# アラームを作らないときも、名前の一覧はここから取れる
locals {
  incident_alarms = {
    api_5xx = {
      name               = "shbbs-bbs-api-5xx"
      namespace          = "AWS/ApiGateway"
      metric_name        = "5xx"
      dimensions         = { ApiId = aws_apigatewayv2_api.bbs.id }
      treat_missing_data = "notBreaching"
      description        = "掲示板の API が 5xx を返した"
    }
    bbs_api_errors = {
      name               = "shbbs-bbs-api-errors"
      namespace          = "AWS/Lambda"
      metric_name        = "Errors"
      dimensions         = { FunctionName = module.bbs_api.function_name }
      treat_missing_data = "notBreaching"
      description        = "bbs-api の実行が失敗した"
    }
    bbs_api_throttles = {
      name               = "shbbs-bbs-api-throttles"
      namespace          = "AWS/Lambda"
      metric_name        = "Throttles"
      dimensions         = { FunctionName = module.bbs_api.function_name }
      treat_missing_data = "notBreaching"
      description        = "bbs-api の実行が同時実行数の制限で拒否された"
    }
    dynamodb_errors = {
      name               = "shbbs-dynamodb-errors"
      namespace          = aws_cloudwatch_log_metric_filter.dynamodb_errors.metric_transformation[0].namespace
      metric_name        = aws_cloudwatch_log_metric_filter.dynamodb_errors.metric_transformation[0].name
      dimensions         = {}
      treat_missing_data = "notBreaching"
      description        = "bbs-api で DynamoDB の呼び出しが失敗した"
    }
    probe_failure = {
      name        = "shbbs-probe-failure"
      namespace   = "AWS/Lambda"
      metric_name = "Errors"
      dimensions  = { FunctionName = module.probe.function_name }
      # 監視が動いていないことも異常にする
      treat_missing_data = "breaching"
      description        = "外形監視が失敗した、または動いていない"
    }
  }
}

# 状態の変化は EventBridge に自動で届くので、alarm_actions は付けない
resource "aws_cloudwatch_metric_alarm" "incident" {
  for_each = { for k, v in local.incident_alarms : k => v if var.monitoring_enabled }

  alarm_name          = each.value.name
  alarm_description   = each.value.description
  namespace           = each.value.namespace
  metric_name         = each.value.metric_name
  dimensions          = each.value.dimensions
  treat_missing_data  = each.value.treat_missing_data
  statistic           = "Sum"
  period              = 60
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"

  # 定期実行より先にアラームができると、データがないことで鳴る
  depends_on = [aws_scheduler_schedule.probe]
}
