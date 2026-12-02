output "app_url" {
  value       = local.app_origin
  description = "Canonical URL of the deployed control plane."
}

output "alb_dns_name" {
  value       = aws_lb.main.dns_name
  description = "ALB DNS name (use as the Cloudflare CNAME target)."
}

output "ecr_api_url" {
  value = aws_ecr_repository.api.repository_url
}

output "ecr_web_url" {
  value = aws_ecr_repository.web.repository_url
}

output "ecr_runtime_url" {
  value = aws_ecr_repository.runtime.repository_url
}

output "ecs_cluster_name" {
  value = aws_ecs_cluster.main.name
}

output "s3_artifacts_bucket" {
  value = aws_s3_bucket.artifacts.bucket
}

output "rds_endpoint" {
  value     = aws_db_instance.postgres.endpoint
  sensitive = true
}

output "acm_validation_records" {
  value = var.domain_name != "" ? [
    for option in aws_acm_certificate.main[0].domain_validation_options : {
      name  = option.resource_record_name
      type  = option.resource_record_type
      value = option.resource_record_value
    }
  ] : []
  description = "DNS records to create in Cloudflare (grey cloud / DNS only) before enabling HTTPS."
}

output "preview_acm_validation_records" {
  value = var.preview_base_domain != "" ? [
    for option in aws_acm_certificate.preview[0].domain_validation_options : {
      name  = option.resource_record_name
      type  = option.resource_record_type
      value = option.resource_record_value
    }
  ] : []
  description = "Wildcard preview DNS validation records to create in Cloudflare (grey cloud / DNS only)."
}

output "cloudflare_dns_instructions" {
  value = {
    app_cname = {
      name    = var.domain_name != "" ? var.domain_name : "app.example.com"
      type    = "CNAME"
      target  = aws_lb.main.dns_name
      proxied = "grey cloud (DNS only) or Full (strict) when HTTPS is enabled"
    }
    acm_validation = var.domain_name != "" ? "Create every acm_validation_records entry in Cloudflare with the proxy disabled, then re-apply with enable_https = true." : "Set domain_name first to request an ACM certificate."
  }
}
