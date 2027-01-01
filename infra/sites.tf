locals {
  bbs_api_route = {
    path_pattern = "/api/*"
    domain_name  = trimprefix(aws_apigatewayv2_api.bbs.api_endpoint, "https://")
  }

  ops_api_route = {
    path_pattern = "/api/ops/*"
    domain_name  = trimprefix(aws_apigatewayv2_api.ops.api_endpoint, "https://")
  }

  # 画面がログインで直接呼ぶ接続先
  csp_connect_sources = ["https://cognito-idp.${local.region}.amazonaws.com"]
}

module "bbs_site" {
  source = "./modules/site"

  name        = "shbbs-bbs"
  domain_name = "bbs.${local.zone_name}"
  zone_id     = data.aws_route53_zone.main.zone_id
  api_routes  = [local.bbs_api_route]

  csp_connect_sources = local.csp_connect_sources
}

# 経路はリスト順に評価されるので、"/api/ops/*" を "/api/*" より前に置く
module "admin_site" {
  source = "./modules/site"

  name        = "shbbs-admin"
  domain_name = "bbs-admin.${local.zone_name}"
  zone_id     = data.aws_route53_zone.main.zone_id
  api_routes  = [local.ops_api_route, local.bbs_api_route]

  csp_connect_sources = local.csp_connect_sources
}
