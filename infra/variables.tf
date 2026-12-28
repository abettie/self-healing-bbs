variable "budget_notification_email" {
  description = "予算の通知を受け取るメールアドレス"
  type        = string
  sensitive   = true

  validation {
    condition     = can(regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", var.budget_notification_email))
    error_message = "budget_notification_email はメールアドレスの形式で指定してください。"
  }
}
