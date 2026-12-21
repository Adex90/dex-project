# STP webhook relay (stp-relay/, DEPLOYMENT.md §10.15): signs STP's notifications, which
# arrive unsigned, and forwards them to the backend. Only with enable_stp_relay.
#
#   STP -> WAF (stp_relay_allowed_cidrs) -> ALB /stp/webhook/* -> relay :8081
#       -> http://backend.<project>-<env>.internal:8080 (Cloud Map, inside the VPC)
#
# The relay holds one secret (SPEI_WEBHOOK_SECRETO) and its security group reaches the
# backend and the AWS endpoints, not the database or the internet. The backend's own
# webhook path then has no outside caller: close it at the WAF with
# spei_webhook_allowed_cidrs (terraform/README.md, "STP webhook relay").
#
# Also part of it: the ECR repository (ecr.tf), the log group (logs.tf), the execution
# role (ecs.tf), the security group entries (security_groups.tf) and the WAF rules (waf.tf).

locals {
  stp_relay = var.enable_stp_relay ? { stp-relay = true } : {}

  # The service answers three paths under this prefix; the ALB and the WAF match it raw.
  stp_relay_prefix = "/stp/webhook/"
  stp_relay_port   = 8081

  # The longest a notification in flight can take: 32 s for the backend, plus 3 s.
  stp_relay_stop_timeout = 45

  stp_relay_environment = {
    MODO_DEMO                     = "false"
    STP_RELAY_BIND_ADDR           = "0.0.0.0:${local.stp_relay_port}"
    STP_RELAY_ALLOWED_CIDRS       = join(",", var.stp_relay_allowed_cidrs)
    STP_RELAY_TRUSTED_PROXY_CIDRS = join(",", [for s in aws_subnet.public : s.cidr_block]) # the ALB's subnets
    STP_RELAY_BACKEND_URL         = "http://backend.${local.name}.internal:8080"
    # Above the ALB idle timeout, like the backend's HTTP_CABECERAS_SEG, so the ALB never
    # sends a request on a connection the relay has just closed.
    STP_RELAY_HEADER_TIMEOUT_SECONDS = tostring(var.alb_idle_timeout_seconds + 15)
  }

  stp_relay_container = merge(local.container_hardening, {
    name         = "stp-relay"
    image        = local.stp_relay_image
    essential    = true
    portMappings = [{ name = "http", containerPort = local.stp_relay_port, protocol = "tcp" }]
    environment  = [for k in sort(keys(local.stp_relay_environment)) : { name = k, value = local.stp_relay_environment[k] }]
    secrets      = [{ name = "SPEI_WEBHOOK_SECRETO", valueFrom = aws_secretsmanager_secret.backend["SPEI_WEBHOOK_SECRETO"].arn }]
    mountPoints  = []
    volumesFrom  = []
    healthCheck = {
      command     = ["CMD", "/usr/local/bin/stp-relay", "salud", "vivo"]
      interval    = 15
      timeout     = 5
      retries     = 3
      startPeriod = 10
    }
    stopTimeout = local.stp_relay_stop_timeout
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = "/ecs/${local.name}/stp-relay"
        awslogs-region        = var.region
        awslogs-stream-prefix = "stp-relay"
        mode                  = "non-blocking"
        max-buffer-size       = "25m"
      }
    }
  })
}

# -----------------------------------------------------------------------------------------
# The backend's private name. ECS keeps one A record per healthy backend task.
# -----------------------------------------------------------------------------------------

resource "aws_service_discovery_private_dns_namespace" "internal" {
  for_each = local.stp_relay

  name        = "${local.name}.internal"
  description = "Private names of the ECS services"
  vpc         = aws_vpc.this.id

  tags = { Name = "${local.name}.internal", Component = "network" }
}

resource "aws_service_discovery_service" "backend" {
  for_each = local.stp_relay

  name        = "backend"
  description = "Backend tasks, for the STP relay"

  dns_config {
    namespace_id   = aws_service_discovery_private_dns_namespace.internal[each.key].id
    routing_policy = "MULTIVALUE"

    dns_records {
      type = "A"
      ttl  = 10
    }
  }

  # ECS reports each task's container health here, and unhealthy tasks leave the DNS. 1 is
  # the only value AWS takes. The provider calls the argument deprecated, but it drops an
  # empty block, and would then replace this service on every apply.
  health_check_custom_config {
    failure_threshold = 1
  }

  tags = { Name = "${local.name}-backend", Component = "backend" }
}

# -----------------------------------------------------------------------------------------
# Security group: 8081 from the ALB; out to the backend (and the AWS endpoints, with the
# other tasks, in security_groups.tf). No route to the database, the proxy or the internet.
# -----------------------------------------------------------------------------------------

resource "aws_security_group" "stp_relay" {
  for_each = local.stp_relay

  name        = "${local.name}-stp-relay"
  description = "STP relay tasks: 8081 from the ALB; out to the backend and AWS endpoints only"
  vpc_id      = aws_vpc.this.id

  tags = { Name = "${local.name}-stp-relay" }
}

resource "aws_vpc_security_group_egress_rule" "alb_to_stp_relay" {
  for_each = local.stp_relay

  security_group_id            = aws_security_group.alb.id
  description                  = "To STP relay tasks"
  ip_protocol                  = "tcp"
  from_port                    = local.stp_relay_port
  to_port                      = local.stp_relay_port
  referenced_security_group_id = aws_security_group.stp_relay[each.key].id

  tags = { Name = "${local.name}-alb-to-stp-relay" }
}

resource "aws_vpc_security_group_ingress_rule" "stp_relay_from_alb" {
  for_each = local.stp_relay

  security_group_id            = aws_security_group.stp_relay[each.key].id
  description                  = "HTTP from the ALB"
  ip_protocol                  = "tcp"
  from_port                    = local.stp_relay_port
  to_port                      = local.stp_relay_port
  referenced_security_group_id = aws_security_group.alb.id

  tags = { Name = "${local.name}-stp-relay-from-alb" }
}

resource "aws_vpc_security_group_egress_rule" "stp_relay_to_backend" {
  for_each = local.stp_relay

  security_group_id            = aws_security_group.stp_relay[each.key].id
  description                  = "Signed notifications to backend tasks"
  ip_protocol                  = "tcp"
  from_port                    = 8080
  to_port                      = 8080
  referenced_security_group_id = aws_security_group.backend.id

  tags = { Name = "${local.name}-stp-relay-to-backend" }
}

resource "aws_vpc_security_group_ingress_rule" "backend_from_stp_relay" {
  for_each = local.stp_relay

  security_group_id            = aws_security_group.backend.id
  description                  = "Signed notifications from the STP relay"
  ip_protocol                  = "tcp"
  from_port                    = 8080
  to_port                      = 8080
  referenced_security_group_id = aws_security_group.stp_relay[each.key].id

  tags = { Name = "${local.name}-backend-from-stp-relay" }
}

# -----------------------------------------------------------------------------------------
# Load balancer
# -----------------------------------------------------------------------------------------

resource "aws_lb_target_group" "stp_relay" {
  #checkov:skip=CKV_AWS_378:TLS terminates at the ALB. The relay serves plain HTTP/1.1 on 8081 in private subnets, reachable only from the ALB security group.
  for_each = local.stp_relay

  name                          = "${local.name}-stp"
  target_type                   = "ip"
  protocol                      = "HTTP"
  protocol_version              = "HTTP1"
  port                          = local.stp_relay_port
  vpc_id                        = aws_vpc.this.id
  deregistration_delay          = 40 # a notification in flight takes 35 s at most
  load_balancing_algorithm_type = "least_outstanding_requests"

  # The relay alone, without the backend: with every target out, the ALB would answer 503
  # by itself, without the relay's log line.
  health_check {
    enabled             = true
    protocol            = "HTTP"
    port                = "traffic-port"
    path                = "/vivo"
    matcher             = "200"
    interval            = 15
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }

  tags = { Name = "${local.name}-stp", Component = "stp-relay" }
}

resource "aws_lb_listener_rule" "stp_relay" {
  for_each = local.stp_relay

  listener_arn = aws_lb_listener.https.arn
  priority     = 5

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.stp_relay[each.key].arn
  }

  condition {
    path_pattern {
      values = ["${local.stp_relay_prefix}*"]
    }
  }

  tags = { Name = "${local.name}-stp-webhook-to-relay", Component = "edge" }
}

# -----------------------------------------------------------------------------------------
# Service. No autoscaling: signing and forwarding is cheap, and the backend sets the pace.
# -----------------------------------------------------------------------------------------

resource "aws_ecs_task_definition" "stp_relay" {
  for_each = local.stp_relay

  family                   = "${local.name}-stp-relay"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = "256"
  memory                   = "512" # the smallest Fargate size
  execution_role_arn       = aws_iam_role.ecs_execution["stp-relay"].arn
  container_definitions    = jsonencode([local.stp_relay_container])

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.cpu_architecture
  }

  tags = { Name = "${local.name}-stp-relay", Component = "stp-relay" }
}

resource "aws_ecs_service" "stp_relay" {
  for_each = local.stp_relay

  name                              = "stp-relay"
  cluster                           = aws_ecs_cluster.this.id
  task_definition                   = aws_ecs_task_definition.stp_relay[each.key].arn
  desired_count                     = var.stp_relay_tasks
  launch_type                       = "FARGATE"
  platform_version                  = "LATEST"
  enable_execute_command            = false
  enable_ecs_managed_tags           = true
  propagate_tags                    = "SERVICE"
  health_check_grace_period_seconds = 30
  availability_zone_rebalancing     = "ENABLED"

  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = [for s in aws_subnet.app : s.id]
    security_groups  = [aws_security_group.stp_relay[each.key].id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.stp_relay[each.key].arn
    container_name   = "stp-relay"
    container_port   = local.stp_relay_port
  }

  tags = { Name = "${local.name}-stp-relay", Component = "stp-relay" }

  depends_on = [
    aws_lb_listener_rule.stp_relay,
    aws_iam_role_policy.ecs_execution,
  ]
}
