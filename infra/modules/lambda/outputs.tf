output "function_name" {
  description = "関数名"
  value       = aws_lambda_function.this.function_name
}

output "function_arn" {
  description = "関数の ARN"
  value       = aws_lambda_function.this.arn
}

output "alias_name" {
  description = "呼び出し先にする alias の名前"
  value       = aws_lambda_alias.live.name
}

output "alias_arn" {
  description = "alias の ARN"
  value       = aws_lambda_alias.live.arn
}

output "alias_invoke_arn" {
  description = "API Gateway の integration に指定する alias の ARN"
  value       = aws_lambda_alias.live.invoke_arn
}

output "role_name" {
  description = "実行 role の名前。呼び出し側が権限を足す"
  value       = aws_iam_role.this.name
}

output "role_arn" {
  description = "実行 role の ARN"
  value       = aws_iam_role.this.arn
}

output "log_group_name" {
  description = "Lambda の log group の名前"
  value       = aws_cloudwatch_log_group.this.name
}
