locals {
  bbs_api_name    = "shbbs-bbs-api"
  bbs_config_path = "${local.ssm_prefix}/config/bbs"
}

# --- Lambda ---

module "bbs_api" {
  source = "./modules/lambda"

  name                           = local.bbs_api_name
  timeout                        = 5
  memory_size                    = 256
  reserved_concurrent_executions = var.bbs_api_reserved_concurrency

  environment = {
    CONFIG_PATH      = local.bbs_config_path
    POSTS_TABLE_NAME = aws_dynamodb_table.posts.name
  }
}

# --- アプリ設定 ---

# 値は運用中に変えるので、作成した後は Terraform で上書きしない
resource "aws_ssm_parameter" "bbs_config" {
  for_each = {
    "title-max-length" = "100"
    "body-max-length"  = "2000"
  }

  name  = "${local.bbs_config_path}/${each.key}"
  type  = "String"
  tier  = "Standard"
  value = each.value

  lifecycle {
    ignore_changes = [value]
  }
}

data "aws_caller_identity" "current" {}

data "aws_iam_policy_document" "bbs_api" {
  statement {
    actions = ["ssm:GetParametersByPath"]
    resources = [
      for suffix in ["", "/*"] :
      "arn:aws:ssm:${local.region}:${data.aws_caller_identity.current.account_id}:parameter${local.bbs_config_path}${suffix}"
    ]
  }

  statement {
    actions = [
      "dynamodb:GetItem",
      "dynamodb:Query",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:DeleteItem",
    ]
    resources = [aws_dynamodb_table.posts.arn]
  }

  statement {
    actions   = ["dynamodb:Query"]
    resources = ["${aws_dynamodb_table.posts.arn}/index/gsi1"]
  }
}

resource "aws_iam_role_policy" "bbs_api" {
  name   = "app"
  role   = module.bbs_api.role_name
  policy = data.aws_iam_policy_document.bbs_api.json
}

# --- HTTP API ---

resource "aws_apigatewayv2_api" "bbs" {
  name          = local.bbs_api_name
  protocol_type = "HTTP"
}

resource "aws_apigatewayv2_authorizer" "bbs" {
  api_id           = aws_apigatewayv2_api.bbs.id
  name             = "cognito"
  authorizer_type  = "JWT"
  identity_sources = ["$request.header.Authorization"]

  jwt_configuration {
    issuer   = "https://${aws_cognito_user_pool.main.endpoint}"
    audience = [for client in aws_cognito_user_pool_client.this : client.id]
  }
}

resource "aws_apigatewayv2_integration" "bbs" {
  api_id                 = aws_apigatewayv2_api.bbs.id
  integration_type       = "AWS_PROXY"
  integration_method     = "POST"
  integration_uri        = module.bbs_api.alias_invoke_arn
  payload_format_version = "2.0"
}

# 経路を 1 つにして、認証を付け忘れた経路ができないようにする
resource "aws_apigatewayv2_route" "bbs" {
  api_id             = aws_apigatewayv2_api.bbs.id
  route_key          = "ANY /api/{proxy+}"
  target             = "integrations/${aws_apigatewayv2_integration.bbs.id}"
  authorization_type = "JWT"
  authorizer_id      = aws_apigatewayv2_authorizer.bbs.id
  # SDK でのログインで発行される access token の scope。ID token には無い
  authorization_scopes = ["aws.cognito.signin.user.admin"]
}

resource "aws_cloudwatch_log_group" "bbs_api_access" {
  name              = "/aws/apigateway/${local.bbs_api_name}"
  retention_in_days = 14
}

resource "aws_apigatewayv2_stage" "bbs" {
  api_id      = aws_apigatewayv2_api.bbs.id
  name        = "$default"
  auto_deploy = true

  default_route_settings {
    throttling_rate_limit    = 10
    throttling_burst_limit   = 5
    detailed_metrics_enabled = false
  }

  # IP address、User-Agent、query string、header は出さない
  access_log_settings {
    destination_arn = aws_cloudwatch_log_group.bbs_api_access.arn
    format = jsonencode({
      requestId            = "$context.requestId"
      requestTime          = "$context.requestTime"
      httpMethod           = "$context.httpMethod"
      path                 = "$context.path"
      routeKey             = "$context.routeKey"
      status               = "$context.status"
      responseLatency      = "$context.responseLatency"
      integrationRequestId = "$context.integration.requestId"
      integrationStatus    = "$context.integrationStatus"
      integrationLatency   = "$context.integrationLatency"
      integrationError     = "$context.integrationErrorMessage"
      authorizerError      = "$context.authorizer.error"
      error                = "$context.error.message"
      userId               = "$context.authorizer.claims.sub"
    })
  }
}

resource "aws_lambda_permission" "bbs_api" {
  statement_id  = "AllowHttpApi"
  action        = "lambda:InvokeFunction"
  function_name = module.bbs_api.function_name
  qualifier     = module.bbs_api.alias_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.bbs.execution_arn}/*/*/api/*"
}
