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
