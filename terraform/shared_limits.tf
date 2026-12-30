# One per-IP rate limit for all the backend tasks (risk 20), off by default
# (enable_shared_rate_limiter). Without it each task counts in its own memory, and with N
# tasks an address can make up to N times the quota; the WAF's limits are global anyway.
#
# A Valkey replication group in the private app subnets, reachable only from the backend,
# with TLS, a password and nothing on disk: it holds only counters that expire within
# minutes, keyed by client IP. If it is down, each task counts by itself again.
#
# The password is generated here, so its VALUE IS IN THE TERRAFORM STATE, as db-app's is
# (secrets.tf). To rotate it: terraform apply -replace='random_password.shared_limits[0]',
# then redeploy the backend.

resource "random_password" "shared_limits" {
  count = var.enable_shared_rate_limiter ? 1 : 0

  # Letters and digits only: it goes in a URL.
  length  = 48
  special = false
}

resource "aws_security_group" "shared_limits" {
  count = var.enable_shared_rate_limiter ? 1 : 0

  name        = "${local.name}-shared-limits"
  description = "Valkey (per-IP rate limits): 6379 from the backend only; no egress"
  vpc_id      = aws_vpc.this.id

  tags = { Name = "${local.name}-shared-limits" }
}

resource "aws_vpc_security_group_ingress_rule" "shared_limits_from_backend" {
  count = var.enable_shared_rate_limiter ? 1 : 0

  security_group_id            = aws_security_group.shared_limits[0].id
  description                  = "Valkey from the backend"
  ip_protocol                  = "tcp"
  from_port                    = 6379
  to_port                      = 6379
  referenced_security_group_id = aws_security_group.backend.id

  tags = { Name = "${local.name}-shared-limits-from-backend" }
}

resource "aws_vpc_security_group_egress_rule" "backend_to_shared_limits" {
  count = var.enable_shared_rate_limiter ? 1 : 0

  security_group_id            = aws_security_group.backend.id
  description                  = "Valkey (per-IP rate limits)"
  ip_protocol                  = "tcp"
  from_port                    = 6379
  to_port                      = 6379
  referenced_security_group_id = aws_security_group.shared_limits[0].id

  tags = { Name = "${local.name}-backend-to-shared-limits" }
}

resource "aws_elasticache_subnet_group" "shared_limits" {
  count = var.enable_shared_rate_limiter ? 1 : 0

  name        = "${local.name}-shared-limits"
  description = "Private app subnets"
  subnet_ids  = [for s in aws_subnet.app : s.id]

  tags = { Name = "${local.name}-shared-limits" }
}

resource "aws_elasticache_replication_group" "shared_limits" {
  #checkov:skip=CKV_AWS_191:Encrypted at rest with the AWS-managed key: it holds only expiring request counters, no snapshots.
  count = var.enable_shared_rate_limiter ? 1 : 0

  replication_group_id = "${local.name}-limits"
  description          = "Per-IP rate limits shared by the backend tasks"
  engine               = "valkey"
  engine_version       = "8.0"
  node_type            = var.shared_rate_limiter_node_type
  port                 = 6379

  num_cache_clusters         = 2
  automatic_failover_enabled = true
  multi_az_enabled           = true

  subnet_group_name  = aws_elasticache_subnet_group.shared_limits[0].name
  security_group_ids = [aws_security_group.shared_limits[0].id]

  transit_encryption_enabled = true
  transit_encryption_mode    = "required"
  at_rest_encryption_enabled = true
  auth_token                 = random_password.shared_limits[0].result
  auth_token_update_strategy = "SET"

  # Counters only: nothing to restore.
  snapshot_retention_limit   = 0
  auto_minor_version_upgrade = true
  apply_immediately          = true

  tags = { Name = "${local.name}-limits", Component = "backend" }
}

resource "aws_secretsmanager_secret" "shared_limits_url" {
  #checkov:skip=CKV2_AWS_57:Generated here and rotated with the replication group's password (see the header).
  count = var.enable_shared_rate_limiter ? 1 : 0

  name                    = "${local.name}/backend/HTTP_LIMITE_REDIS_URL"
  description             = "HTTP_LIMITE_REDIS_URL of the backend service: the shared per-IP rate limits, over TLS"
  kms_key_id              = aws_kms_key.secrets.arn
  recovery_window_in_days = var.secret_recovery_window_days

  tags = { Name = "${local.name}/backend/HTTP_LIMITE_REDIS_URL", Component = "backend" }
}

resource "aws_secretsmanager_secret_version" "shared_limits_url" {
  count = var.enable_shared_rate_limiter ? 1 : 0

  secret_id     = aws_secretsmanager_secret.shared_limits_url[0].id
  secret_string = "rediss://:${random_password.shared_limits[0].result}@${aws_elasticache_replication_group.shared_limits[0].primary_endpoint_address}:6379"
}
