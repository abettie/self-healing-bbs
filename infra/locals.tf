locals {
  project = "self-healing-bbs"
  region  = "ap-northeast-1"

  # 既存の hosted zone（この構成では作らない）
  zone_name = "sandbox01.makedara.work"

  ssm_prefix = "/${local.project}"

  api_access_log_format = jsonencode({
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
