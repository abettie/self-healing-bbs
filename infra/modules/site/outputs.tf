output "url" {
  description = "画面の URL"
  value       = "https://${var.domain_name}"
}

output "bucket_name" {
  description = "画面の file を置く bucket の名前"
  value       = aws_s3_bucket.web.id
}

output "bucket_arn" {
  description = "画面の file を置く bucket の ARN"
  value       = aws_s3_bucket.web.arn
}

output "distribution_id" {
  description = "CloudFront distribution の ID"
  value       = aws_cloudfront_distribution.this.id
}

output "distribution_arn" {
  description = "CloudFront distribution の ARN"
  value       = aws_cloudfront_distribution.this.arn
}
