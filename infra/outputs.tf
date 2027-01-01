output "bbs_url" {
  description = "掲示板の URL"
  value       = module.bbs_site.url
}

output "admin_url" {
  description = "管理画面の URL"
  value       = module.admin_site.url
}

output "bbs_bucket_name" {
  description = "掲示板の画面を置く bucket"
  value       = module.bbs_site.bucket_name
}

output "admin_bucket_name" {
  description = "管理画面を置く bucket"
  value       = module.admin_site.bucket_name
}

output "bbs_distribution_id" {
  description = "掲示板の CloudFront distribution ID"
  value       = module.bbs_site.distribution_id
}

output "admin_distribution_id" {
  description = "管理画面の CloudFront distribution ID"
  value       = module.admin_site.distribution_id
}

output "secret_parameter_names" {
  description = "人が値を上書きする SSM parameter の名前"
  value       = [for p in aws_ssm_parameter.secret : p.name]
}

output "cognito_user_pool_id" {
  description = "Cognito の user pool の ID"
  value       = aws_cognito_user_pool.main.id
}

output "bbs_web_client_id" {
  description = "ユーザ画面の app client ID"
  value       = aws_cognito_user_pool_client.this["bbs_web"].id
}

output "admin_web_client_id" {
  description = "管理画面の app client ID"
  value       = aws_cognito_user_pool_client.this["admin_web"].id
}

output "probe_client_id" {
  description = "外形監視の app client ID"
  value       = aws_cognito_user_pool_client.this["probe"].id
}

output "bbs_api_endpoint" {
  description = "掲示板 API の endpoint（画面は CloudFront の /api/ を使う）"
  value       = aws_apigatewayv2_api.bbs.api_endpoint
}

output "bbs_api_function_name" {
  description = "bbs-api の関数名"
  value       = module.bbs_api.function_name
}

output "deploy_role_arn" {
  description = "GitHub の secret の DEPLOY_ROLE_ARN に登録する値"
  value       = aws_iam_role.deploy.arn
}

output "probe_function_name" {
  description = "probe の関数名"
  value       = module.probe.function_name
}

output "incident_handler_function_name" {
  description = "incident-handler の関数名"
  value       = module.incident_handler.function_name
}

output "investigator_function_name" {
  description = "investigator の関数名"
  value       = module.investigator.function_name
}

output "ops_api_function_name" {
  description = "ops-api の関数名"
  value       = module.ops_api.function_name
}

output "notification_topic_arn" {
  description = "通知を送る SNS topic の ARN"
  value       = aws_sns_topic.notifications.arn
}
