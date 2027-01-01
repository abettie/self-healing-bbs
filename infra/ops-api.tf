# 管理 API。インシデントの閲覧と、自動調査の切り替え

locals {
  ops_api_name = "shbbs-ops-api"
}

# --- Lambda ---

module "ops_api" {
  source = "./modules/lambda"

  name        = local.ops_api_name
  timeout     = 10
  memory_size = 256

  environment = {
    INCIDENTS_TABLE_NAME = aws_dynamodb_table.incidents.name
  }
}

data "aws_iam_policy_document" "ops_api" {
  statement {
    actions = [
      "dynamodb:GetItem",
      "dynamodb:Query",
    ]
    resources = [aws_dynamodb_table.incidents.arn]
  }

  statement {
    actions   = ["dynamodb:Query"]
    resources = ["${aws_dynamodb_table.incidents.arn}/index/gsi1"]
  }

  # 書けるのは自動調査の設定だけ
  statement {
    actions   = ["dynamodb:UpdateItem"]
    resources = [aws_dynamodb_table.incidents.arn]

    condition {
      test     = "ForAllValues:StringEquals"
      variable = "dynamodb:LeadingKeys"
      values   = ["SETTINGS"]
    }

    # ForAllValues は key がないと真になるので、key があることも条件にする
    condition {
      test     = "Null"
      variable = "dynamodb:LeadingKeys"
      values   = ["false"]
    }
  }
}

resource "aws_iam_role_policy" "ops_api" {
  name   = "app"
  role   = module.ops_api.role_name
  policy = data.aws_iam_policy_document.ops_api.json
}

# --- HTTP API ---

resource "aws_apigatewayv2_api" "ops" {
  name          = local.ops_api_name
  protocol_type = "HTTP"
}

resource "aws_apigatewayv2_authorizer" "ops" {
  api_id           = aws_apigatewayv2_api.ops.id
  name             = "cognito"
  authorizer_type  = "JWT"
  identity_sources = ["$request.header.Authorization"]

  # 管理画面の app client の token だけを受け付ける
  jwt_configuration {
    issuer   = "https://${aws_cognito_user_pool.main.endpoint}"
    audience = [aws_cognito_user_pool_client.this["admin_web"].id]
  }
}

resource "aws_apigatewayv2_integration" "ops" {
  api_id                 = aws_apigatewayv2_api.ops.id
  integration_type       = "AWS_PROXY"
  integration_method     = "POST"
  integration_uri        = module.ops_api.alias_invoke_arn
  payload_format_version = "2.0"
}

# 経路を 1 つにして、認証を付け忘れた経路ができないようにする
resource "aws_apigatewayv2_route" "ops" {
  api_id             = aws_apigatewayv2_api.ops.id
  route_key          = "ANY /api/ops/{proxy+}"
  target             = "integrations/${aws_apigatewayv2_integration.ops.id}"
  authorization_type = "JWT"
  authorizer_id      = aws_apigatewayv2_authorizer.ops.id
  # SDK でのログインで発行される access token の scope。ID token には無い
  authorization_scopes = ["aws.cognito.signin.user.admin"]
}

resource "aws_cloudwatch_log_group" "ops_api_access" {
  name              = "/aws/apigateway/${local.ops_api_name}"
  retention_in_days = 14
}

resource "aws_apigatewayv2_stage" "ops" {
  api_id      = aws_apigatewayv2_api.ops.id
  name        = "$default"
  auto_deploy = true

  default_route_settings {
    throttling_rate_limit    = 10
    throttling_burst_limit   = 5
    detailed_metrics_enabled = false
  }

  # IP address、User-Agent、query string、header は出さない
  access_log_settings {
    destination_arn = aws_cloudwatch_log_group.ops_api_access.arn
    format          = local.api_access_log_format
  }
}

resource "aws_lambda_permission" "ops_api" {
  statement_id  = "AllowHttpApi"
  action        = "lambda:InvokeFunction"
  function_name = module.ops_api.function_name
  qualifier     = module.ops_api.alias_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.ops.execution_arn}/*/*/api/ops/*"
}
