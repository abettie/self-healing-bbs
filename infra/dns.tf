data "aws_route53_zone" "main" {
  name         = local.zone_name
  private_zone = false
}
