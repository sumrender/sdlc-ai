resource "random_id" "secrets_encryption_key" {
  byte_length = 32
}

locals {
  ssm_prefix = "/${var.project_name}/${var.environment}"
}

resource "aws_ssm_parameter" "database_url" {
  name  = "${local.ssm_prefix}/database_url"
  type  = "SecureString"
  value = "postgres://sdlc:${random_password.db.result}@${aws_db_instance.postgres.endpoint}/sdlc?sslmode=verify-full"
}

resource "aws_ssm_parameter" "secrets_encryption_key" {
  name  = "${local.ssm_prefix}/secrets_encryption_key"
  type  = "SecureString"
  value = random_id.secrets_encryption_key.hex
}

locals {
  llm_fallback_keys = {
    opencode_api_key  = var.opencode_api_key
    anthropic_api_key = var.anthropic_api_key
    openai_api_key    = var.openai_api_key
    gemini_api_key    = var.gemini_api_key
  }

  # only the key names (non-sensitive) drive for_each; values stay sensitive.
  enabled_llm_keys = toset([
    for name, value in local.llm_fallback_keys : name if nonsensitive(value) != ""
  ])
}

resource "aws_ssm_parameter" "llm_fallback" {
  for_each = local.enabled_llm_keys

  name  = "${local.ssm_prefix}/${each.key}"
  type  = "SecureString"
  value = local.llm_fallback_keys[each.key]
}

locals {
  github_auth_keys = {
    github_oauth_client_id     = var.github_oauth_client_id
    github_oauth_client_secret = var.github_oauth_client_secret
    github_app_id              = var.github_app_id
    github_app_private_key     = var.github_app_private_key
    github_app_webhook_secret  = var.github_app_webhook_secret
  }

  enabled_github_auth_keys = toset([
    for name, value in local.github_auth_keys : name if nonsensitive(value) != ""
  ])
}

resource "aws_ssm_parameter" "github_auth" {
  for_each = local.enabled_github_auth_keys

  name  = "${local.ssm_prefix}/${each.key}"
  type  = "SecureString"
  value = local.github_auth_keys[each.key]
}
