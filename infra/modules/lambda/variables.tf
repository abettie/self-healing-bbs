variable "name" {
  description = "関数名。実行 role と log group の名前にも使う"
  type        = string
}

variable "timeout" {
  description = "timeout（秒）"
  type        = number
}

variable "memory_size" {
  description = "memory（MB）"
  type        = number
}

variable "environment" {
  description = "環境変数"
  type        = map(string)
  default     = {}
}

variable "reserved_concurrent_executions" {
  description = "予約する同時実行数。null なら設定しない"
  type        = number
  default     = null
  nullable    = true
}
