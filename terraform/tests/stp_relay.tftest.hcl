# The STP relay's flag, planned offline (mock providers, no AWS account):
#
#   terraform init -backend=false && terraform test
#
# Off, it adds nothing and leaves the backend service and the web ACL as they are. On, it
# needs its image and STP's addresses, and trusts the ALB's subnets alone.

mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  mock_data "aws_availability_zones" {
    defaults = { names = ["mx-central-1a", "mx-central-1b", "mx-central-1c"] }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }
}

mock_provider "random" {}

mock_provider "http" {}

variables {
  region              = "mx-central-1"
  aws_account_id      = "123456789012"
  domain_name         = "bank.example.mx"
  acm_certificate_arn = "arn:aws:acm:mx-central-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
  backend_image_tag   = "abc1234"
  frontend_image_tag  = "abc1234"
  rds_ca_bundle_pem   = "-----BEGIN CERTIFICATE-----" # not read by any assertion
}

run "off_by_default" {
  command = plan

  assert {
    condition     = length(aws_ecs_service.stp_relay) + length(aws_security_group.stp_relay) + length(aws_lb_listener_rule.stp_relay) + length(aws_service_discovery_service.backend) == 0
    error_message = "Without enable_stp_relay there must be no relay."
  }

  assert {
    condition     = length(aws_ecs_service.backend.service_registries) == 0 && !contains(keys(aws_ecr_repository.this), "stp-relay") && !contains(keys(aws_iam_role.ecs_execution), "stp-relay")
    error_message = "Without enable_stp_relay the backend service, the repositories and the roles must not change."
  }

  assert {
    condition     = length([for r in aws_wafv2_web_acl.this.rule : r if startswith(r.name, "stp-relay")]) == 0 && length(output.stp_webhook_urls) == 0
    error_message = "Without enable_stp_relay the web ACL must not change and no URL may be published."
  }
}

run "on" {
  command = plan

  variables {
    enable_stp_relay        = true
    stp_relay_image_tag     = "abc1234"
    stp_relay_allowed_cidrs = ["203.0.113.0/28", "198.51.100.17/32"]
  }

  assert {
    condition     = local.stp_relay_environment.STP_RELAY_ALLOWED_CIDRS == "203.0.113.0/28,198.51.100.17/32" && local.stp_relay_environment.STP_RELAY_TRUSTED_PROXY_CIDRS == join(",", values(local.public_subnet_cidrs))
    error_message = "The relay must admit STP's addresses and trust only the ALB's subnets."
  }

  assert {
    condition     = length(local.ecs_secret_arns["stp-relay"]) == 1 && [for s in local.stp_relay_container.secrets : s.name] == ["SPEI_WEBHOOK_SECRETO"]
    error_message = "The relay must read SPEI_WEBHOOK_SECRETO and nothing else."
  }

  assert {
    condition     = length(aws_ecs_service.backend.service_registries) == 1 && aws_ecs_service.stp_relay["stp-relay"].desired_count == 2
    error_message = "The backend needs its private name, and the relay two tasks."
  }

  assert {
    condition     = { for r in aws_wafv2_web_acl.this.rule : r.name => r.priority if startswith(r.name, "stp-relay") } == { stp-relay-from-stp = 3, stp-relay-allowlist = 4 }
    error_message = "STP's addresses pass first, then the path is closed to everyone else."
  }

  assert {
    condition     = output.stp_webhook_urls.inbound == "https://bank.example.mx/stp/webhook/inbound"
    error_message = "stp_webhook_urls must be the public URLs."
  }
}

run "needs_the_addresses" {
  command = plan

  variables {
    enable_stp_relay    = true
    stp_relay_image_tag = "abc1234"
  }

  expect_failures = [var.stp_relay_allowed_cidrs]
}

run "refuses_a_wildcard" {
  command = plan

  variables {
    enable_stp_relay        = true
    stp_relay_image_tag     = "abc1234"
    stp_relay_allowed_cidrs = ["0.0.0.0/0"]
  }

  expect_failures = [var.stp_relay_allowed_cidrs]
}

run "needs_the_image" {
  command = plan

  variables {
    enable_stp_relay        = true
    stp_relay_allowed_cidrs = ["203.0.113.0/28"]
  }

  expect_failures = [var.stp_relay_image_tag]
}
