locals {
  ecr_repositories = {
    api     = "${var.project_name}-${var.environment}/api"
    web     = "${var.project_name}-${var.environment}/web"
    runtime = "${var.project_name}-${var.environment}/runtime"
  }
}

resource "aws_ecr_repository" "api" {
  name         = local.ecr_repositories.api
  force_delete = true

  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_ecr_repository" "web" {
  name         = local.ecr_repositories.web
  force_delete = true

  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_ecr_repository" "runtime" {
  name         = local.ecr_repositories.runtime
  force_delete = true

  image_scanning_configuration {
    scan_on_push = true
  }
}

locals {
  ecr_keep_last_five = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep only the 5 most recent images"
      selection = {
        tagStatus   = "any"
        countType   = "imageCountMoreThan"
        countNumber = 5
      }
      action = { type = "expire" }
    }]
  })
}

resource "aws_ecr_lifecycle_policy" "api" {
  repository = aws_ecr_repository.api.name
  policy     = local.ecr_keep_last_five
}

resource "aws_ecr_lifecycle_policy" "web" {
  repository = aws_ecr_repository.web.name
  policy     = local.ecr_keep_last_five
}

resource "aws_ecr_lifecycle_policy" "runtime" {
  repository = aws_ecr_repository.runtime.name
  policy     = local.ecr_keep_last_five
}
