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
