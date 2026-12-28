# T04 で api_routes に "/api/*" を追加する。
# 管理画面では "/api/ops/*" を "/api/*" より前に置く（リスト順に評価されるため）。
module "bbs_site" {
  source = "./modules/site"

  name        = "shbbs-bbs"
  domain_name = "bbs.${local.zone_name}"
  zone_id     = data.aws_route53_zone.main.zone_id
}

module "admin_site" {
  source = "./modules/site"

  name        = "shbbs-admin"
  domain_name = "bbs-admin.${local.zone_name}"
  zone_id     = data.aws_route53_zone.main.zone_id
}
