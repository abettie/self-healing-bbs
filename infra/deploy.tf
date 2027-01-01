# GitHub Actions からのデプロイ

# フェーズ 2 で関数を足すときは、この map に足す。キーは apps/ の directory 名
locals {
  deploy_lambdas = {
    "bbs-api"          = module.bbs_api
    "probe"            = module.probe
    "incident-handler" = module.incident_handler
    "investigator"     = module.investigator
    "ops-api"          = module.ops_api
  }

  deploy_sites = {
    "bbs-web"   = { site = module.bbs_site, client = "bbs_web" }
    "admin-web" = { site = module.admin_site, client = "admin_web" }
  }

  deploy_prefix      = "${local.ssm_prefix}/deploy"
  deploy_target_path = "${local.deploy_prefix}/target"
}

# --- 認証 ---

resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

data "aws_iam_policy_document" "deploy_assume_role" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }

    # 数字は owner ID と repository ID。名前を取り直した別の repository を通さない
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["repo:abettie@3390178/self-healing-bbs@1515032673:ref:refs/heads/master"]
    }
  }
}

resource "aws_iam_role" "deploy" {
  name                 = "shbbs-deploy"
  assume_role_policy   = data.aws_iam_policy_document.deploy_assume_role.json
  max_session_duration = 3600
}

# --- 稼働中のコードの複製を置く bucket ---

# 稼働中の version の source が消えると調査できないので、lifecycle は付けない
resource "aws_s3_bucket" "artifact" {
  bucket_prefix = "shbbs-artifact-"
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "artifact" {
  bucket = aws_s3_bucket.artifact.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

data "aws_iam_policy_document" "artifact" {
  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.artifact.arn, "${aws_s3_bucket.artifact.arn}/*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "artifact" {
  bucket = aws_s3_bucket.artifact.id
  policy = data.aws_iam_policy_document.artifact.json

  depends_on = [aws_s3_bucket_public_access_block.artifact]
}

# --- デプロイ先と履歴 ---

resource "aws_ssm_parameter" "deploy_target_source" {
  name  = "${local.deploy_target_path}/source"
  type  = "String"
  tier  = "Standard"
  value = jsonencode({ bucket = aws_s3_bucket.artifact.id })
}

resource "aws_ssm_parameter" "deploy_target_lambda" {
  for_each = local.deploy_lambdas

  name  = "${local.deploy_target_path}/lambda/${each.key}"
  type  = "String"
  tier  = "Standard"
  value = jsonencode({ functionName = each.value.function_name })
}

resource "aws_ssm_parameter" "deploy_target_web" {
  for_each = local.deploy_sites

  name = "${local.deploy_target_path}/web/${each.key}"
  type = "String"
  tier = "Standard"
  value = jsonencode({
    bucket         = each.value.site.bucket_name
    distributionId = each.value.site.distribution_id
    config = {
      userPoolId       = aws_cognito_user_pool.main.id
      userPoolClientId = aws_cognito_user_pool_client.this[each.value.client].id
    }
  })
}

# CI が上書きする。destroy で消えるように Terraform で作る
resource "aws_ssm_parameter" "deploy_history" {
  for_each = local.deploy_lambdas

  name  = "${local.deploy_prefix}/history/${each.key}"
  type  = "String"
  tier  = "Standard"
  value = "{}"

  lifecycle {
    ignore_changes = [value]
  }
}

# --- 権限 ---

data "aws_iam_policy_document" "deploy" {
  statement {
    actions = ["ssm:GetParametersByPath"]
    resources = [
      for suffix in ["", "/*"] :
      "arn:aws:ssm:${local.region}:${data.aws_caller_identity.current.account_id}:parameter${local.deploy_target_path}${suffix}"
    ]
  }

  statement {
    actions   = ["ssm:GetParameter", "ssm:GetParameterHistory", "ssm:PutParameter"]
    resources = [for p in aws_ssm_parameter.deploy_history : p.arn]
  }

  statement {
    actions = [
      "lambda:UpdateFunctionCode",
      "lambda:PublishVersion",
      "lambda:GetFunctionConfiguration",
      "lambda:GetAlias",
      "lambda:UpdateAlias",
    ]
    resources = flatten([
      for f in local.deploy_lambdas : [f.function_arn, "${f.function_arn}:*"]
    ])
  }

  statement {
    actions = ["s3:PutObject"]
    resources = concat(
      ["${aws_s3_bucket.artifact.arn}/source/*"],
      [for s in local.deploy_sites : "${s.site.bucket_arn}/*"],
    )
  }

  statement {
    actions   = ["cloudfront:CreateInvalidation"]
    resources = [for s in local.deploy_sites : s.site.distribution_arn]
  }
}

resource "aws_iam_role_policy" "deploy" {
  name   = "deploy"
  role   = aws_iam_role.deploy.id
  policy = data.aws_iam_policy_document.deploy.json
}
