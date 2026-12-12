resource "aws_ecs_cluster" "main" {
  name = "${var.project_name}-${var.environment}"

  setting {
    name  = "containerInsights"
    value = "disabled"
  }
}

resource "aws_cloudwatch_log_group" "api" {
  name              = "/ecs/${var.project_name}-${var.environment}/api"
  retention_in_days = var.log_retention_days
}

resource "aws_cloudwatch_log_group" "web" {
  name              = "/ecs/${var.project_name}-${var.environment}/web"
  retention_in_days = var.log_retention_days
}

resource "aws_cloudwatch_log_group" "workers" {
  name              = "/ecs/${var.project_name}-${var.environment}/workers"
  retention_in_days = var.log_retention_days
}

# ---- Private service discovery for worker -> API traffic ---------------------

resource "aws_service_discovery_private_dns_namespace" "internal" {
  name = "sdlc.internal"
  vpc  = aws_vpc.main.id
}

resource "aws_service_discovery_service" "api" {
  name = "api"

  dns_config {
    namespace_id   = aws_service_discovery_private_dns_namespace.internal.id
    routing_policy = "MULTIVALUE"

    dns_records {
      ttl  = 10
      type = "A"
    }
  }

  health_check_custom_config {
    failure_threshold = 1
  }
}

# ---- API ---------------------------------------------------------------------

locals {
  api_image     = "${aws_ecr_repository.api.repository_url}:${var.image_tag}"
  web_image     = "${aws_ecr_repository.web.repository_url}:${var.image_tag}"
  runtime_image = "${aws_ecr_repository.runtime.repository_url}:${var.image_tag}"

  api_secrets = merge(
    {
      DATABASE_URL           = aws_ssm_parameter.database_url.arn
      SECRETS_ENCRYPTION_KEY = aws_ssm_parameter.secrets_encryption_key.arn
    },
    { for name, parameter in aws_ssm_parameter.llm_fallback : upper(name) => parameter.arn },
    { for name, parameter in aws_ssm_parameter.github_auth : upper(name) => parameter.arn },
  )

  api_environment = [
    { name = "NODE_ENV", value = "production" },
    { name = "PORT", value = "3998" },
    { name = "AUTH_MODE", value = var.auth_mode },
    { name = "ALLOW_PLATFORM_LLM_FALLBACK", value = tostring(var.allow_platform_llm_fallback) },
    { name = "GITHUB_APP_SLUG", value = var.github_app_slug },
    { name = "EXECUTION_PLANE", value = "ecs" },
    { name = "CONTROL_PLANE_URL", value = local.app_origin },
    { name = "CORS_ALLOWED_ORIGINS", value = var.domain_name != "" ? local.alb_http_origin : "" },
    { name = "WORKER_CONTROL_PLANE_URL", value = "http://api.sdlc.internal:3998" },
    { name = "RUNTIME_IMAGE", value = local.runtime_image },
    { name = "S3_ARTIFACTS_BUCKET", value = aws_s3_bucket.artifacts.bucket },
    { name = "AWS_REGION", value = var.aws_region },
    { name = "ECS_CLUSTER", value = aws_ecs_cluster.main.name },
    { name = "ECS_SUBNETS", value = join(",", aws_subnet.public[*].id) },
    { name = "ECS_SECURITY_GROUPS", value = aws_security_group.worker.id },
    { name = "ECS_ASSIGN_PUBLIC_IP", value = "true" },
    { name = "ECS_TASK_EXECUTION_ROLE_ARN", value = aws_iam_role.worker_execution_role.arn },
    { name = "ECS_TASK_ROLE_ARN", value = aws_iam_role.worker_task_role.arn },
    { name = "ECS_LOG_GROUP", value = aws_cloudwatch_log_group.workers.name },
    { name = "ECS_EFS_FILE_SYSTEM_ID", value = aws_efs_file_system.cache.id },
    { name = "ECS_TASK_FAMILY_PREFIX", value = "sdlc-worker" },
    { name = "ECS_CPU_ARCHITECTURE", value = var.ecs_cpu_architecture },
    { name = "ECS_WORKER_EPHEMERAL_STORAGE_GIB", value = tostring(var.worker_ephemeral_storage_gib) },
    { name = "MAX_GLOBAL_CONCURRENT_TASKS", value = tostring(var.max_global_concurrent_tasks) },
    { name = "PREVIEW_BASE_DOMAIN", value = var.preview_base_domain },
    { name = "PREVIEW_HOST_PREFIX", value = var.preview_host_prefix },
    { name = "PREVIEW_SCHEME", value = local.preview_enabled ? "https" : "http" },
    { name = "MAX_CONCURRENT_PREVIEWS", value = tostring(var.max_concurrent_previews) },
    { name = "MODEL_DEVELOPER", value = var.model_developer },
    { name = "MODEL_FAST", value = var.model_fast },
    { name = "RATE_LIMIT_TRUSTED_PROXY_HOPS", value = tostring(var.rate_limit_trusted_proxy_hops) },
  ]
}

resource "aws_ecs_task_definition" "api" {
  family                   = "${var.project_name}-${var.environment}-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = "512"
  memory                   = "1024"
  execution_role_arn       = aws_iam_role.ecs_execution_role.arn
  task_role_arn            = aws_iam_role.api_task_role.arn

  runtime_platform {
    cpu_architecture        = var.ecs_cpu_architecture
    operating_system_family = "LINUX"
  }

  container_definitions = jsonencode([{
    name      = "api"
    image     = local.api_image
    essential = true
    portMappings = [{
      containerPort = 3998
      protocol      = "tcp"
    }]
    environment = local.api_environment
    secrets = [
      for name, valueFrom in local.api_secrets : { name = name, valueFrom = valueFrom }
    ]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-region"        = var.aws_region
        "awslogs-group"         = aws_cloudwatch_log_group.api.name
        "awslogs-stream-prefix" = "api"
      }
    }
  }])
}

resource "aws_ecs_service" "api" {
  name            = "api"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.api.arn
  desired_count   = 1
  launch_type     = "FARGATE"

  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100
  health_check_grace_period_seconds  = 90

  # The control plane is a singleton (in-process reconcilers), so deploys stop
  # the old task before starting the new one. Roll back automatically if the new
  # revision never becomes healthy (e.g. a failed boot-time migration).
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = aws_subnet.public[*].id
    security_groups  = [aws_security_group.api.id]
    assign_public_ip = true
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.api.arn
    container_name   = "api"
    container_port   = 3998
  }

  service_registries {
    registry_arn = aws_service_discovery_service.api.arn
  }

  depends_on = [aws_lb_listener.http, aws_iam_role_policy.api_ecs]
}

# ---- Web ---------------------------------------------------------------------

resource "aws_ecs_task_definition" "web" {
  family                   = "${var.project_name}-${var.environment}-web"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = "256"
  memory                   = "512"
  execution_role_arn       = aws_iam_role.ecs_execution_role.arn

  runtime_platform {
    cpu_architecture        = var.ecs_cpu_architecture
    operating_system_family = "LINUX"
  }

  container_definitions = jsonencode([{
    name      = "web"
    image     = local.web_image
    essential = true
    portMappings = [{
      containerPort = 3999
      protocol      = "tcp"
    }]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-region"        = var.aws_region
        "awslogs-group"         = aws_cloudwatch_log_group.web.name
        "awslogs-stream-prefix" = "web"
      }
    }
  }])
}

resource "aws_ecs_service" "web" {
  name            = "web"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.web.arn
  desired_count   = 1
  launch_type     = "FARGATE"

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = aws_subnet.public[*].id
    security_groups  = [aws_security_group.web.id]
    assign_public_ip = true
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.web.arn
    container_name   = "web"
    container_port   = 3999
  }

  depends_on = [aws_lb_listener.http]
}
