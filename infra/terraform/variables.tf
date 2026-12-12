variable "aws_profile" {
  type        = string
  default     = "experiment"
  description = "AWS CLI profile used by Terraform."
}

variable "aws_region" {
  type        = string
  default     = "ap-south-1"
  description = "AWS region for all resources."
}

variable "project_name" {
  type        = string
  default     = "sdlc-ai"
  description = "Prefix for resource names."
}

variable "environment" {
  type        = string
  default     = "exp"
  description = "Environment suffix for resource names."
}

variable "domain_name" {
  type        = string
  default     = ""
  description = "Optional custom domain (e.g. sdlc.example.com). Empty disables ACM."
}

variable "enable_https" {
  type        = bool
  default     = false
  description = "Redirect :80 to :443 and serve HTTPS once the ACM certificate is validated."
}

variable "allowed_ingress_cidrs" {
  type        = list(string)
  default     = ["0.0.0.0/0"]
  description = "CIDRs allowed to reach ALB ports 80/443."
}

variable "ecs_cpu_architecture" {
  type        = string
  default     = "X86_64"
  description = "Fargate CPU architecture for API, web and worker tasks."
  validation {
    condition     = contains(["X86_64", "ARM64"], var.ecs_cpu_architecture)
    error_message = "ecs_cpu_architecture must be X86_64 or ARM64."
  }
}

variable "image_tag" {
  type        = string
  default     = "latest"
  description = "Immutable image tag for api/web/runtime images."
}

variable "worker_ephemeral_storage_gib" {
  type        = number
  default     = 50
  description = "Ephemeral storage attached to each Fargate worker task."
  validation {
    condition     = var.worker_ephemeral_storage_gib >= 21 && var.worker_ephemeral_storage_gib <= 200
    error_message = "worker_ephemeral_storage_gib must be between 21 and 200."
  }
}

variable "db_instance_class" {
  type        = string
  default     = "db.t4g.micro"
  description = "RDS PostgreSQL instance class."
}

variable "db_skip_final_snapshot" {
  type        = bool
  default     = false
  description = "Skip the final RDS snapshot on destroy (set true only for throwaway envs)."
}

variable "db_deletion_protection" {
  type        = bool
  default     = true
  description = "Block deletion of the RDS instance (set false only for throwaway envs)."
}

variable "db_backup_retention_period" {
  type        = number
  default     = 7
  description = "RDS automated backup retention in days. 0 disables automated backups and point-in-time recovery; only use 0 for throwaway envs."
}

variable "s3_force_destroy" {
  type        = bool
  default     = false
  description = "Allow Terraform to delete a non-empty artifacts bucket."
}

variable "max_global_concurrent_tasks" {
  type        = number
  default     = 4
  description = "Maximum concurrently running agent tasks across all projects."
}

variable "preview_base_domain" {
  type        = string
  default     = ""
  description = "Optional apex/base domain for ephemeral feature previews (e.g. example.com). Empty disables preview ALB routing & wildcard ACM."
}

variable "preview_host_prefix" {
  type        = string
  default     = "preview-"
  description = "Host prefix for ephemeral preview subdomains (<prefix><slug>.<preview_base_domain>)."
}

variable "max_concurrent_previews" {
  type        = number
  default     = 3
  description = "Maximum concurrently running ephemeral preview environments across all projects."
}

variable "model_developer" {
  type        = string
  default     = "opencode/deepseek-v4.1-flash-free"
  description = "Default developer agent model."
}

variable "model_fast" {
  type        = string
  default     = "opencode/deepseek-v4.1-flash-free"
  description = "Default fast agent model."
}

variable "opencode_api_key" {
  type        = string
  default     = ""
  sensitive   = true
  description = "Optional LLM fallback key stored in SSM."
}

variable "anthropic_api_key" {
  type        = string
  default     = ""
  sensitive   = true
  description = "Optional LLM fallback key stored in SSM."
}

variable "openai_api_key" {
  type        = string
  default     = ""
  sensitive   = true
  description = "Optional LLM fallback key stored in SSM."
}

variable "gemini_api_key" {
  type        = string
  default     = ""
  sensitive   = true
  description = "Optional LLM fallback key stored in SSM."
}

variable "auth_mode" {
  type        = string
  default     = "required"
  description = "API authentication mode ('required' or 'dev')."
  validation {
    condition     = contains(["required", "dev"], var.auth_mode)
    error_message = "auth_mode must be 'required' or 'dev'."
  }
}

variable "allow_platform_llm_fallback" {
  type        = bool
  default     = false
  description = "Allow platform-level LLM API keys as fallback when an organization has not configured its own."
}

variable "github_oauth_client_id" {
  type        = string
  default     = ""
  sensitive   = true
  description = "Optional GitHub OAuth App client ID stored in SSM."
}

variable "github_oauth_client_secret" {
  type        = string
  default     = ""
  sensitive   = true
  description = "Optional GitHub OAuth App client secret stored in SSM."
}

variable "github_app_id" {
  type        = string
  default     = ""
  sensitive   = true
  description = "Optional GitHub App ID stored in SSM."
}

variable "github_app_slug" {
  type        = string
  default     = ""
  description = "Optional GitHub App URL slug."
}

variable "github_app_private_key" {
  type        = string
  default     = ""
  sensitive   = true
  description = "Optional GitHub App PEM private key stored in SSM."
}

variable "github_app_webhook_secret" {
  type        = string
  default     = ""
  sensitive   = true
  description = "Optional GitHub App webhook secret stored in SSM."
}

variable "log_retention_days" {
  type        = number
  default     = 30
  description = "CloudWatch log retention for API, web and worker log groups."
}

variable "rate_limit_trusted_proxy_hops" {
  type        = number
  default     = 1
  description = "Proxies in front of the API that append to X-Forwarded-For. 1 = ALB only. Set 2 when Cloudflare (or another proxy) fronts the ALB, otherwise every user shares the proxy IP as one rate-limit key."
  validation {
    condition     = var.rate_limit_trusted_proxy_hops >= 1 && var.rate_limit_trusted_proxy_hops <= 5
    error_message = "rate_limit_trusted_proxy_hops must be between 1 and 5."
  }
}
