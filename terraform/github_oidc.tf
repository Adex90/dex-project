# GitHub Actions -> AWS without stored keys (OIDC), for .github/workflows/deploy-route-a-aws.yml.
# Off by default (github_deploy_enabled). The role may only push images to this stack's two
# ECR repositories: it cannot change ECS, the database, secrets or IAM. Rolling a release out
# stays `terraform apply` with the new image tags (DEPLOYMENT.md §4.3).
#
# The trust policy names one repository and one GitHub environment. A job that uses an
# environment gets a token whose subject names the environment, not the branch: the "main
# only" rule and the human approval are settings of that environment (§4.3).

locals {
  github_oidc_url     = "token.actions.githubusercontent.com"
  github_oidc_subject = coalesce(var.github_oidc_subject, "repo:${var.github_repository}:environment:${var.github_deploy_environment}")

  # An AWS account has one provider per issuer URL: create it, or reuse the one there is.
  github_oidc_provider_arn = !var.github_deploy_enabled ? null : (
    var.github_oidc_provider_arn != null ? var.github_oidc_provider_arn : aws_iam_openid_connect_provider.github[0].arn
  )
}

resource "aws_iam_openid_connect_provider" "github" {
  count = var.github_deploy_enabled && var.github_oidc_provider_arn == null ? 1 : 0

  url            = "https://${local.github_oidc_url}"
  client_id_list = ["sts.amazonaws.com"]

  tags = { Name = "${local.name}-github-oidc" }
}

data "aws_iam_policy_document" "github_deploy_assume" {
  count = var.github_deploy_enabled ? 1 : 0

  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [local.github_oidc_provider_arn]
    }

    condition {
      test     = "StringEquals"
      variable = "${local.github_oidc_url}:aud"
      values   = ["sts.amazonaws.com"]
    }

    # Exact match, never StringLike: no other repository, environment or pull request.
    condition {
      test     = "StringEquals"
      variable = "${local.github_oidc_url}:sub"
      values   = [local.github_oidc_subject]
    }
  }
}

resource "aws_iam_role" "github_deploy" {
  count = var.github_deploy_enabled ? 1 : 0

  name                 = "${local.name}-github-deploy"
  description          = "Assumed by GitHub Actions to push the release images to ECR."
  assume_role_policy   = data.aws_iam_policy_document.github_deploy_assume[0].json
  max_session_duration = 3600

  tags = { Name = "${local.name}-github-deploy" }
}

data "aws_iam_policy_document" "github_deploy" {
  count = var.github_deploy_enabled ? 1 : 0

  # The one ECR action that has no resource to scope it to.
  statement {
    sid       = "EcrLogin"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  # Push, and look up whether an (immutable) tag is already there. No delete, no policy
  # change. The repositories' KMS key needs no grant: ECR uses its own.
  statement {
    sid = "PushReleaseImages"
    actions = [
      "ecr:BatchCheckLayerAvailability",
      "ecr:BatchGetImage",
      "ecr:CompleteLayerUpload",
      "ecr:DescribeImages",
      "ecr:InitiateLayerUpload",
      "ecr:PutImage",
      "ecr:UploadLayerPart",
    ]
    resources = [for r in aws_ecr_repository.this : r.arn]
  }
}

resource "aws_iam_role_policy" "github_deploy" {
  count = var.github_deploy_enabled ? 1 : 0

  name   = "push-release-images"
  role   = aws_iam_role.github_deploy[0].id
  policy = data.aws_iam_policy_document.github_deploy[0].json
}
