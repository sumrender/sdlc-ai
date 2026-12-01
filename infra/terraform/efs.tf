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

resource "aws_efs_access_point" "projects" {
  file_system_id = aws_efs_file_system.cache.id

  posix_user {
    uid = 1000
    gid = 1000
  }

  root_directory {
    path = "/projects"

    creation_info {
      owner_uid   = 1000
      owner_gid   = 1000
      permissions = "0755"
    }
  }

  tags = { Name = "${var.project_name}-${var.environment}-projects" }
}
