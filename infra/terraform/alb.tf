locals {
  https_enabled   = var.enable_https && var.domain_name != ""
  preview_enabled = local.https_enabled && var.preview_base_domain != ""
  app_origin      = local.https_enabled ? "https://${var.domain_name}" : "http://${aws_lb.main.dns_name}"
  alb_http_origin = "http://${aws_lb.main.dns_name}"
}

resource "aws_lb" "main" {
  name               = "${var.project_name}-${var.environment}"
  internal           = false
  load_balancer_type = "application"
  idle_timeout       = 300
  security_groups    = [aws_security_group.alb.id]
  subnets            = aws_subnet.public[*].id
}

resource "aws_lb_target_group" "web" {
  name        = "${var.project_name}-${var.environment}-web"
  port        = 3999
  protocol    = "HTTP"
  target_type = "ip"
  vpc_id      = aws_vpc.main.id

  health_check {
    path                = "/healthz"
    matcher             = "200"
    interval            = 30
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }

  deregistration_delay = 30
}

resource "aws_lb_target_group" "api" {
  name        = "${var.project_name}-${var.environment}-api"
  port        = 3998
  protocol    = "HTTP"
  target_type = "ip"
  vpc_id      = aws_vpc.main.id

  health_check {
    path                = "/api/health"
    matcher             = "200"
    interval            = 30
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }

  deregistration_delay = 30
}

resource "aws_acm_certificate" "main" {
  count = var.domain_name != "" ? 1 : 0

  domain_name       = var.domain_name
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_acm_certificate_validation" "main" {
  count = local.https_enabled ? 1 : 0

  certificate_arn = aws_acm_certificate.main[0].arn
}

resource "aws_acm_certificate" "preview" {
  count = var.preview_base_domain != "" ? 1 : 0

  domain_name       = "*.${var.preview_base_domain}"
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_acm_certificate_validation" "preview" {
  count = local.preview_enabled ? 1 : 0

  certificate_arn = aws_acm_certificate.preview[0].arn
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.main.arn
  port              = 80
  protocol          = "HTTP"

  dynamic "default_action" {
    for_each = local.https_enabled ? [1] : []

    content {
      type = "redirect"

      redirect {
        port        = "443"
        protocol    = "HTTPS"
        status_code = "HTTP_301"
      }
    }
  }

  dynamic "default_action" {
    for_each = local.https_enabled ? [] : [1]

    content {
      type             = "forward"
      target_group_arn = aws_lb_target_group.web.arn
    }
  }
}

resource "aws_lb_listener" "https" {
  count = local.https_enabled ? 1 : 0

  load_balancer_arn = aws_lb.main.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = aws_acm_certificate_validation.main[0].certificate_arn

  dynamic "default_action" {
    for_each = local.preview_enabled ? [1] : []

    content {
      type = "fixed-response"

      fixed_response {
        content_type = "application/json"
        message_body = jsonencode({ error = "Not Found" })
        status_code  = "404"
      }
    }
  }

  dynamic "default_action" {
    for_each = local.preview_enabled ? [] : [1]

    content {
      type             = "forward"
      target_group_arn = aws_lb_target_group.web.arn
    }
  }
}

resource "aws_lb_listener_certificate" "preview" {
  count = local.preview_enabled ? 1 : 0

  listener_arn    = aws_lb_listener.https[0].arn
  certificate_arn = aws_acm_certificate_validation.preview[0].certificate_arn
}

resource "aws_lb_listener_rule" "preview" {
  count = local.preview_enabled ? 1 : 0

  listener_arn = aws_lb_listener.https[0].arn
  priority     = 5

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api.arn
  }

  condition {
    host_header {
      values = ["${var.preview_host_prefix}*.${var.preview_base_domain}"]
    }
  }
}

resource "aws_lb_listener_rule" "block_internal" {
  listener_arn = local.https_enabled ? aws_lb_listener.https[0].arn : aws_lb_listener.http.arn
  priority     = 10

  action {
    type = "fixed-response"

    fixed_response {
      content_type = "application/json"
      message_body = jsonencode({ error = "Forbidden" })
      status_code  = "403"
    }
  }

  condition {
    path_pattern {
      values = ["/internal", "/internal/*"]
    }
  }

  dynamic "condition" {
    for_each = local.preview_enabled ? [1] : []

    content {
      host_header {
        values = [var.domain_name]
      }
    }
  }
}

resource "aws_lb_listener_rule" "api" {
  listener_arn = local.https_enabled ? aws_lb_listener.https[0].arn : aws_lb_listener.http.arn
  priority     = 20

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api.arn
  }

  condition {
    path_pattern {
      values = ["/api", "/api/*", "/mcp", "/mcp/*"]
    }
  }

  dynamic "condition" {
    for_each = local.preview_enabled ? [1] : []

    content {
      host_header {
        values = [var.domain_name]
      }
    }
  }
}

resource "aws_lb_listener_rule" "api_well_known" {
  listener_arn = local.https_enabled ? aws_lb_listener.https[0].arn : aws_lb_listener.http.arn
  priority     = 21

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api.arn
  }

  condition {
    path_pattern {
      values = ["/.well-known/*"]
    }
  }

  dynamic "condition" {
    for_each = local.preview_enabled ? [1] : []

    content {
      host_header {
        values = [var.domain_name]
      }
    }
  }
}

resource "aws_lb_listener_rule" "web_https" {
  count = local.preview_enabled ? 1 : 0

  listener_arn = aws_lb_listener.https[0].arn
  priority     = 30

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.web.arn
  }

  condition {
    host_header {
      values = [var.domain_name]
    }
  }
}
