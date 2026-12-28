terraform {
  # bucket 名は公開しないため、backend.hcl で渡す（terraform init -backend-config=backend.hcl）
  backend "s3" {
    key          = "self-healing-bbs/terraform.tfstate"
    region       = "ap-northeast-1"
    encrypt      = true
    use_lockfile = true
  }
}
