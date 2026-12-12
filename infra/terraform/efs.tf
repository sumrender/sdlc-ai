resource "aws_efs_file_system" "cache" {
  encrypted       = true
  throughput_mode = "elastic"

  lifecycle_policy {
    transition_to_ia = "AFTER_7_DAYS"
  }

  tags = { Name = "${var.project_name}-${var.environment}-cache" }
}

resource "aws_efs_mount_target" "cache" {
  count = 2

  file_system_id  = aws_efs_file_system.cache.id
  subnet_id       = aws_subnet.private[count.index].id
  security_groups = [aws_security_group.efs.id]
}

# Without a file system policy, any NFS client that can reach a mount target gets
# full access to the whole file system. Tenant sandboxes run untrusted code in a
# security group that can reach the mount targets, so require TLS, IAM
# authorization and an access point for every client.
data "aws_iam_policy_document" "efs_cache" {
  statement {
    sid    = "DenyUnencryptedTransport"
    effect = "Deny"

    principals {
      type        = "AWS"
      identifiers = ["*"]
    }

    actions   = ["*"]
    resources = [aws_efs_file_system.cache.arn]

    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }

  statement {
    sid    = "DenyAccessWithoutAccessPoint"
    effect = "Deny"

    principals {
      type        = "AWS"
      identifiers = ["*"]
    }

    actions = [
      "elasticfilesystem:ClientMount",
      "elasticfilesystem:ClientWrite",
      "elasticfilesystem:ClientRootAccess",
    ]
    resources = [aws_efs_file_system.cache.arn]

    condition {
      test     = "Null"
      variable = "elasticfilesystem:AccessPointArn"
      values   = ["true"]
    }
  }

  statement {
    sid    = "AllowWorkersViaAccessPoint"
    effect = "Allow"

    principals {
      type        = "AWS"
      identifiers = [aws_iam_role.worker_task_role.arn]
    }

    actions = [
      "elasticfilesystem:ClientMount",
      "elasticfilesystem:ClientWrite",
    ]
    resources = [aws_efs_file_system.cache.arn]

    condition {
      test     = "Bool"
      variable = "elasticfilesystem:AccessViaMountTarget"
      values   = ["true"]
    }
  }
}

resource "aws_efs_file_system_policy" "cache" {
  file_system_id = aws_efs_file_system.cache.id
  policy         = data.aws_iam_policy_document.efs_cache.json
}
