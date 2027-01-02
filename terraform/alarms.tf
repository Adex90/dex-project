# Alarms: CloudWatch to one SNS topic, encrypted. alarm_emails subscribes addresses (each
# must confirm); an on-call tool subscribes to the alarm_topic_arn output instead.
#
# Two sources:
#   - AWS metrics of the load balancer, the database and the tasks behind it;
#   - the backend's log. A metric filter counts the lines that carry a phrase. The phrases
#     are the backend's own messages (Spanish), and backend/tests/alarmas.rs fails if one is
#     no longer in the code. The log names no client: ids, tracking keys and error codes.
#
# What to do about each one: DEPLOYMENT.md §10.5.

locals {
  # phrases: any of them counts. threshold: lines in `period` seconds.
  log_alarms = {
    attention = {
      description = "The backend asks for a person (a log line that starts with ALERTA:)"
      phrases     = ["ALERTA:"]
      threshold   = 1
      period      = 300
    }
    price-oracle-stale = {
      description = "Gold or the dollar have no fresh price: quotes answer 503"
      phrases     = ["sin precio fresco del"]
      threshold   = 1
      period      = 300
    }
    reserve-mismatch = {
      description = "Proof of Reserve: the reserve, the bars or a snapshot do not add up"
      phrases     = ["SC_RESERVA_100", "SC_RESERVA_ORO_100", "SC_LINGOTES_RESPALDO_100", "SC_CORTE_INVALIDO", "SC_CORTE_INCOMPLETO", "la reserva no cuadra con el pasivo"]
      threshold   = 1
      period      = 300
    }
    spei-webhook-refused = {
      description = "SPEI notifications refused by their signature: a key mismatch, or someone trying"
      phrases     = ["webhook SPEI rechazado por firma"]
      threshold   = 5
      period      = 300
    }
    spei-held = {
      description = "An authentic SPEI notification was not applied and waits for an operator"
      phrases     = ["SPEI autenticada en cuarentena", "SPEI retenido para"]
      threshold   = 1
      period      = 300
    }
    email-not-sent = {
      description = "Emails that could not be sent: password resets or notices to clients"
      phrases     = ["el correo de restablecimiento no se pudo enviar", "demasiados correos en curso", "sin aviso por correo"]
      threshold   = 3
      period      = 900
    }
    mfa-failures = {
      description = "A spike of wrong two-step codes"
      phrases     = ["TOTP rechazado", "recuperación rechazado"]
      threshold   = 20
      period      = 300
    }
    account-lockouts = {
      description = "Several accounts locked after wrong passwords: a guessing attempt"
      phrases     = ["cuenta bloqueada por intentos fallidos"]
      threshold   = 5
      period      = 300
    }
  }

  # The connections the backend can open: beyond them, someone else is connected.
  db_expected_connections = var.backend_max_tasks * var.backend_db_max_connections

  metric_alarms = {
    alb-5xx = {
      description = "The load balancer answers 5xx itself: no healthy target, or a timeout"
      namespace   = "AWS/ApplicationELB"
      metric      = "HTTPCode_ELB_5XX_Count"
      dimensions  = { LoadBalancer = aws_lb.this.arn_suffix }
      statistic   = "Sum"
      comparison  = "GreaterThanOrEqualToThreshold"
      threshold   = var.alarm_5xx_per_5_minutes
      periods     = 1
    }
    backend-5xx = {
      description = "The backend answers 5xx"
      namespace   = "AWS/ApplicationELB"
      metric      = "HTTPCode_Target_5XX_Count"
      dimensions  = { LoadBalancer = aws_lb.this.arn_suffix, TargetGroup = aws_lb_target_group.backend.arn_suffix }
      statistic   = "Sum"
      comparison  = "GreaterThanOrEqualToThreshold"
      threshold   = var.alarm_5xx_per_5_minutes
      periods     = 1
    }
    backend-unhealthy = {
      description = "A backend task fails its health check (GET /salud, which includes the database)"
      namespace   = "AWS/ApplicationELB"
      metric      = "UnHealthyHostCount"
      dimensions  = { LoadBalancer = aws_lb.this.arn_suffix, TargetGroup = aws_lb_target_group.backend.arn_suffix }
      statistic   = "Maximum"
      comparison  = "GreaterThanOrEqualToThreshold"
      threshold   = 1
      periods     = 2
    }
    db-cpu = {
      description = "The database's CPU has been over 80 % for 15 minutes"
      namespace   = "AWS/RDS"
      metric      = "CPUUtilization"
      dimensions  = { DBInstanceIdentifier = aws_db_instance.this.identifier }
      statistic   = "Average"
      comparison  = "GreaterThanThreshold"
      threshold   = 80
      periods     = 3
    }
    db-storage = {
      description = "The database has less than 10 GiB free: autoscaling is not keeping up, or reached its maximum"
      namespace   = "AWS/RDS"
      metric      = "FreeStorageSpace"
      dimensions  = { DBInstanceIdentifier = aws_db_instance.this.identifier }
      statistic   = "Minimum"
      comparison  = "LessThanThreshold"
      threshold   = 10 * 1024 * 1024 * 1024
      periods     = 1
    }
    db-connections = {
      description = "More connections than the backend can open at its largest"
      namespace   = "AWS/RDS"
      metric      = "DatabaseConnections"
      dimensions  = { DBInstanceIdentifier = aws_db_instance.this.identifier }
      statistic   = "Maximum"
      comparison  = "GreaterThanThreshold"
      threshold   = local.db_expected_connections
      periods     = 2
    }
  }
}

resource "aws_kms_key" "alarms" {
  description             = "${local.name}: the alarm topic"
  enable_key_rotation     = true
  rotation_period_in_days = 365
  deletion_window_in_days = var.kms_deletion_window_days

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      local.kms_root_statement,
      {
        Sid       = "AllowThisAccountsAlarmsToPublish"
        Effect    = "Allow"
        Principal = { Service = "cloudwatch.amazonaws.com" }
        Action    = ["kms:Decrypt", "kms:GenerateDataKey*"]
        Resource  = "*"
        Condition = { StringEquals = { "aws:SourceAccount" = local.account_id } }
      },
    ]
  })

  tags = { Name = "${local.name}-alarms" }
}

resource "aws_kms_alias" "alarms" {
  name          = "alias/${local.name}/alarms"
  target_key_id = aws_kms_key.alarms.key_id
}

resource "aws_sns_topic" "alarms" {
  name              = "${local.name}-alarms"
  kms_master_key_id = aws_kms_key.alarms.arn

  tags = { Name = "${local.name}-alarms", Component = "monitoring" }
}

data "aws_iam_policy_document" "alarms_topic" {
  statement {
    sid       = "ThisAccountsAlarms"
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.alarms.arn]

    principals {
      type        = "Service"
      identifiers = ["cloudwatch.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

resource "aws_sns_topic_policy" "alarms" {
  arn    = aws_sns_topic.alarms.arn
  policy = data.aws_iam_policy_document.alarms_topic.json
}

resource "aws_sns_topic_subscription" "alarm_emails" {
  for_each = toset(var.alarm_emails)

  topic_arn = aws_sns_topic.alarms.arn
  protocol  = "email"
  endpoint  = each.value
}

resource "aws_cloudwatch_metric_alarm" "metric" {
  for_each = local.metric_alarms

  alarm_name          = "${local.name}-${each.key}"
  alarm_description   = each.value.description
  namespace           = each.value.namespace
  metric_name         = each.value.metric
  dimensions          = each.value.dimensions
  statistic           = each.value.statistic
  comparison_operator = each.value.comparison
  threshold           = each.value.threshold
  period              = 300
  evaluation_periods  = each.value.periods
  # The 5xx counters do not exist while there are none.
  treat_missing_data = "notBreaching"
  alarm_actions      = [aws_sns_topic.alarms.arn]
  ok_actions         = [aws_sns_topic.alarms.arn]

  tags = { Name = "${local.name}-${each.key}", Component = "monitoring" }
}

resource "aws_cloudwatch_log_metric_filter" "backend" {
  for_each = local.log_alarms

  name           = "${local.name}-${each.key}"
  log_group_name = aws_cloudwatch_log_group.ecs["backend"].name
  # One phrase: "a". Several: ?"a" ?"b", any of them.
  pattern = length(each.value.phrases) == 1 ? "\"${each.value.phrases[0]}\"" : join(" ", [for p in each.value.phrases : "?\"${p}\""])

  metric_transformation {
    name      = each.key
    namespace = "${local.name}/backend"
    value     = "1"
  }
}

resource "aws_cloudwatch_metric_alarm" "log" {
  for_each = local.log_alarms

  alarm_name          = "${local.name}-${each.key}"
  alarm_description   = each.value.description
  namespace           = "${local.name}/backend"
  metric_name         = aws_cloudwatch_log_metric_filter.backend[each.key].metric_transformation[0].name
  statistic           = "Sum"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = each.value.threshold
  period              = each.value.period
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]

  tags = { Name = "${local.name}-${each.key}", Component = "monitoring" }
}
