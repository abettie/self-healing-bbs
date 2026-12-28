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
