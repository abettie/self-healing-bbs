# 外形監視。1 分ごとにログインして、投稿の作成、表示、削除を確かめる

locals {
  probe_name        = "shbbs-probe"
  probe_credentials = aws_ssm_parameter.secret["secret/probe-credentials"]
}

# --- Lambda ---

module "probe" {
  source = "./modules/lambda"

  name        = local.probe_name
  timeout     = 30
  memory_size = 256

  environment = {
    BBS_URL               = module.bbs_site.url
    USER_POOL_ID          = aws_cognito_user_pool.main.id
    USER_POOL_CLIENT_ID   = aws_cognito_user_pool_client.this["probe"].id
    CREDENTIALS_PARAMETER = local.probe_credentials.name
  }
}

# AWS 管理の key で暗号化しているので、KMS の権限は要らない
data "aws_iam_policy_document" "probe" {
  statement {
    actions   = ["ssm:GetParameter"]
    resources = [local.probe_credentials.arn]
  }

  statement {
    actions   = ["cognito-idp:AdminInitiateAuth"]
    resources = [aws_cognito_user_pool.main.arn]
  }
}

resource "aws_iam_role_policy" "probe" {
  name   = "app"
  role   = module.probe.role_name
  policy = data.aws_iam_policy_document.probe.json
}

# 次の定期実行があるので、失敗した実行はやり直さない
resource "aws_lambda_function_event_invoke_config" "probe" {
  function_name                = module.probe.function_name
  qualifier                    = module.probe.alias_name
  maximum_retry_attempts       = 0
  maximum_event_age_in_seconds = 60
}

# --- 定期実行 ---

data "aws_iam_policy_document" "probe_scheduler_assume_role" {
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

resource "aws_iam_role" "probe_scheduler" {
  name               = "${local.probe_name}-scheduler"
  assume_role_policy = data.aws_iam_policy_document.probe_scheduler_assume_role.json
}

data "aws_iam_policy_document" "probe_scheduler" {
  statement {
    actions   = ["lambda:InvokeFunction"]
    resources = [module.probe.alias_arn]
  }
}

resource "aws_iam_role_policy" "probe_scheduler" {
  name   = "invoke"
  role   = aws_iam_role.probe_scheduler.id
  policy = data.aws_iam_policy_document.probe_scheduler.json
}

resource "aws_scheduler_schedule" "probe" {
  name                = local.probe_name
  schedule_expression = "rate(1 minute)"
  state               = var.monitoring_enabled ? "ENABLED" : "DISABLED"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = module.probe.alias_arn
    role_arn = aws_iam_role.probe_scheduler.arn

    retry_policy {
      maximum_retry_attempts       = 0
      maximum_event_age_in_seconds = 60
    }
  }

  depends_on = [aws_iam_role_policy.probe_scheduler]
}
