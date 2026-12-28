locals {
  project = "self-healing-bbs"
  region  = "ap-northeast-1"

  # 既存の hosted zone（この構成では作らない）
  zone_name = "sandbox01.makedara.work"

  ssm_prefix = "/${local.project}"
}
