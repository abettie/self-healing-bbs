variable "budget_notification_email" {
  description = "予算の通知を受け取るメールアドレス"
  type        = string
  sensitive   = true

  validation {
    condition     = can(regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", var.budget_notification_email))
    error_message = "budget_notification_email はメールアドレスの形式で指定してください。"
  }
}

variable "bbs_api_reserved_concurrency" {
  description = "bbs-api に予約する同時実行数。Lambda の同時実行数の上限の引き上げが承認されるまで設定しない"
  type        = number
  default     = null

  validation {
    condition = var.bbs_api_reserved_concurrency == null ? true : (
      var.bbs_api_reserved_concurrency >= 0 &&
      floor(var.bbs_api_reserved_concurrency) == var.bbs_api_reserved_concurrency
    )
    error_message = "bbs_api_reserved_concurrency は 0 以上の整数で指定してください。"
  }
}

variable "monitoring_enabled" {
  description = "外形監視の定期実行と障害のアラームを有効にする。外形監視用アカウントの登録と probe のデプロイが済むまで有効にしない"
  type        = bool
  default     = false
  nullable    = false
}

variable "slack_notification" {
  description = "通知先の Slack の workspace ID と channel ID。null なら Slack に接続しない"
  type = object({
    workspace_id = string
    channel_id   = string
  })
  default = null

  validation {
    condition = var.slack_notification == null ? true : (
      can(regex("^T[A-Z0-9]+$", var.slack_notification.workspace_id)) &&
      can(regex("^[CG][A-Z0-9]+$", var.slack_notification.channel_id))
    )
    error_message = "slack_notification の workspace_id は T、channel_id は C か G で始まる ID を指定してください。"
  }
}
