variable "name" {
  description = "リソース名の接頭辞（例: shbbs-bbs）"
  type        = string
}

variable "domain_name" {
  description = "画面を公開する FQDN"
  type        = string
}

variable "zone_id" {
  description = "domain_name を含む Route 53 の public hosted zone の ID"
  type        = string
}

variable "api_routes" {
  description = "API に転送する経路。リスト順に評価される。domain_name は scheme を含まない API Gateway の host 名"
  type = list(object({
    path_pattern = string
    domain_name  = string
  }))
  default = []
}

variable "csp_connect_sources" {
  description = "画面の Content-Security-Policy の connect-src に、'self' に加えて許可する接続先"
  type        = list(string)
  default     = []
}
