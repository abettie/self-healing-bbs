# 本物の値は人が CLI で上書きする。この provider は tag 以外の属性が変わると value を
# 送り直すため、すべての変更を無視して上書きを防ぐ。
resource "aws_ssm_parameter" "secret" {
  for_each = toset([
    "secret/probe-credentials",
    "secret/claude-api-key",
  ])

  name             = "${local.ssm_prefix}/${each.key}"
  type             = "SecureString"
  tier             = "Standard"
  value_wo         = "REPLACE_ME"
  value_wo_version = 1

  lifecycle {
    ignore_changes = all
  }
}
