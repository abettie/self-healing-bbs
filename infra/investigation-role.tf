# 調査エージェントの tool だけが使う、読み取り専用の role

locals {
  investigator_role_name = "shbbs-investigator"
}

# 存在しない role を principal に直接書くと作成に失敗するので、アカウントにして条件で絞る
data "aws_iam_policy_document" "investigation_assume_role" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${data.aws_caller_identity.current.account_id}:root"]
    }

    condition {
      test     = "ArnEquals"
      variable = "aws:PrincipalArn"
      values = [
        "arn:aws:iam::${data.aws_caller_identity.current.account_id}:role/${local.investigator_role_name}"
      ]
    }
  }
}

resource "aws_iam_role" "investigation" {
  name               = "shbbs-investigation"
  assume_role_policy = data.aws_iam_policy_document.investigation_assume_role.json
}

# 自動テストが同じ JSON を読むので、policy の document にしない
resource "aws_iam_role_policy" "investigation" {
  name = "read-only"
  role = aws_iam_role.investigation.id
  policy = jsonencode(jsondecode(templatefile("${path.module}/investigation-role-policy.json", {
    region                   = local.region
    account_id               = data.aws_caller_identity.current.account_id
    bbs_api_log_group        = module.bbs_api.log_group_name
    bbs_api_access_log_group = aws_cloudwatch_log_group.bbs_api_access.name
    probe_log_group          = module.probe.log_group_name
    bbs_api_function_name    = module.bbs_api.function_name
    probe_function_name      = module.probe.function_name
    bbs_api_role_name        = module.bbs_api.role_name
    api_id                   = aws_apigatewayv2_api.bbs.id
    distribution_arn         = module.bbs_site.distribution_arn
    artifact_bucket_arn      = aws_s3_bucket.artifact.arn
    config_path              = local.bbs_config_path
    history_path             = "${local.deploy_prefix}/history"
    ssm_prefix               = local.ssm_prefix
  })))
}

# tool の対象の一覧。調査エージェントの環境変数 INVESTIGATION_TARGETS に渡す
locals {
  investigation_targets = jsonencode({
    roleArn = aws_iam_role.investigation.arn
    logGroups = {
      bbs_api        = module.bbs_api.log_group_name
      bbs_api_access = aws_cloudwatch_log_group.bbs_api_access.name
      probe          = module.probe.log_group_name
    }
    functions = {
      "bbs-api" = module.bbs_api.function_name
      "probe"   = module.probe.function_name
    }
    bbsApiRoleName = module.bbs_api.role_name
    apiId          = aws_apigatewayv2_api.bbs.id
    distributionId = module.bbs_site.distribution_id
    artifactBucket = aws_s3_bucket.artifact.id
    configPath     = local.bbs_config_path
    configNames    = [for k, v in aws_ssm_parameter.bbs_config : k]
    historyPath    = "${local.deploy_prefix}/history"
    alarmNames     = local.incident_alarm_names
  })
}
