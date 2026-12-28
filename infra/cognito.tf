resource "aws_cognito_user_pool" "main" {
  name                = "shbbs-users"
  user_pool_tier      = "LITE"
  mfa_configuration   = "OFF"
  deletion_protection = "INACTIVE"

  # email を alias にすると、メールアドレスの形の username が拒否される。
  # username は投稿者の名前として全員に表示される。
  alias_attributes = ["email"]

  username_configuration {
    case_sensitive = false
  }

  admin_create_user_config {
    allow_admin_create_user_only = true
  }

  password_policy {
    minimum_length                   = 12
    require_uppercase                = true
    require_lowercase                = true
    require_numbers                  = true
    require_symbols                  = false
    temporary_password_validity_days = 7
  }

  # 検証用のアドレスにはメールが届かない
  account_recovery_setting {
    recovery_mechanism {
      name     = "admin_only"
      priority = 1
    }
  }
}

resource "aws_cognito_user_group" "admin" {
  name         = "admin"
  user_pool_id = aws_cognito_user_pool.main.id
  description  = "管理者"
}

locals {
  screen_auth_flows = ["ALLOW_USER_SRP_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"]

  app_clients = {
    bbs_web   = { name = "shbbs-bbs-web", auth_flows = local.screen_auth_flows }
    admin_web = { name = "shbbs-admin-web", auth_flows = local.screen_auth_flows }
    probe     = { name = "shbbs-probe", auth_flows = ["ALLOW_ADMIN_USER_PASSWORD_AUTH"] }
  }
}

resource "aws_cognito_user_pool_client" "this" {
  for_each = local.app_clients

  name                          = each.value.name
  user_pool_id                  = aws_cognito_user_pool.main.id
  generate_secret               = false
  explicit_auth_flows           = each.value.auth_flows
  prevent_user_existence_errors = "ENABLED"
  enable_token_revocation       = true

  # 省略すると、利用者が自分の email を書き換えられる
  write_attributes = ["locale"]

  access_token_validity  = 1
  id_token_validity      = 1
  refresh_token_validity = 1

  token_validity_units {
    access_token  = "hours"
    id_token      = "hours"
    refresh_token = "days"
  }
}
