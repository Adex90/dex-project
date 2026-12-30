# Companies' documents (deed, power of attorney, owners' identity documents: risk 68),
# off by default (enable_kyb_documents). The application does not store them yet: this is
# the private bucket, its key and the narrowest permission for when it does
# (backend/src/almacen.rs).
#
# Not decided here, on purpose:
#   - how long they are kept (risk 26). There is no expiry rule: nothing is ever deleted
#     by itself, and no role in this configuration can delete an object or a version;
#   - object lock, which cannot be shortened once a retention is chosen.

locals {
  kyb_documents_bucket = "${local.name}-kyb-documents-${local.account_id}-${var.region}"
  # The only keys the backend may touch.
  kyb_documents_prefix = "kyb/"
}

resource "aws_kms_key" "kyb_documents" {
  count = var.enable_kyb_documents ? 1 : 0

  description             = "${local.name}: companies' documents (S3)"
  enable_key_rotation     = true
  rotation_period_in_days = 365
  deletion_window_in_days = var.kms_deletion_window_days

  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [local.kms_root_statement]
  })

  tags = { Name = "${local.name}-kyb-documents" }
}

resource "aws_kms_alias" "kyb_documents" {
  count = var.enable_kyb_documents ? 1 : 0

  name          = "alias/${local.name}/kyb-documents"
  target_key_id = aws_kms_key.kyb_documents[0].key_id
}

#trivy:ignore:AWS-0089 Object access is recorded by CloudTrail data events (account baseline), with the principal; S3 access logs would add client document names to another bucket.
resource "aws_s3_bucket" "kyb_documents" {
  #checkov:skip=CKV_AWS_18:Object access is recorded by CloudTrail data events (account baseline).
  #checkov:skip=CKV_AWS_144:Cross-region replication would copy identity documents out of the data-residency region.
  #checkov:skip=CKV2_AWS_61:Retention is a pending legal decision (risk 26): nothing expires by itself.
  #checkov:skip=CKV2_AWS_62:No consumer for object events.
  count = var.enable_kyb_documents ? 1 : 0

  bucket        = local.kyb_documents_bucket
  force_destroy = false

  tags = { Name = local.kyb_documents_bucket, Component = "backend" }

  lifecycle {
    prevent_destroy = true

    precondition {
      condition     = length(local.kyb_documents_bucket) <= 63
      error_message = "The document bucket name ${local.kyb_documents_bucket} exceeds 63 characters; shorten project or environment."
    }
  }
}

resource "aws_s3_bucket_ownership_controls" "kyb_documents" {
  count = var.enable_kyb_documents ? 1 : 0

  bucket = aws_s3_bucket.kyb_documents[0].id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_public_access_block" "kyb_documents" {
  count = var.enable_kyb_documents ? 1 : 0

  bucket = aws_s3_bucket.kyb_documents[0].id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "kyb_documents" {
  count = var.enable_kyb_documents ? 1 : 0

  bucket = aws_s3_bucket.kyb_documents[0].id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "kyb_documents" {
  count = var.enable_kyb_documents ? 1 : 0

  bucket = aws_s3_bucket.kyb_documents[0].id

  rule {
    bucket_key_enabled = true

    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.kyb_documents[0].arn
    }
  }
}

data "aws_iam_policy_document" "kyb_documents_bucket" {
  count = var.enable_kyb_documents ? 1 : 0

  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.kyb_documents[0].arn, "${aws_s3_bucket.kyb_documents[0].arn}/*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }

  # A request may leave the encryption out (the bucket's default applies) but not weaken it.
  statement {
    sid       = "DenyAnotherKey"
    effect    = "Deny"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.kyb_documents[0].arn}/*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "StringNotEqualsIfExists"
      variable = "s3:x-amz-server-side-encryption-aws-kms-key-id"
      values   = [aws_kms_key.kyb_documents[0].arn]
    }

    condition {
      test     = "Null"
      variable = "s3:x-amz-server-side-encryption-aws-kms-key-id"
      values   = ["false"]
    }
  }

  statement {
    sid       = "DenyWeakerEncryption"
    effect    = "Deny"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.kyb_documents[0].arn}/*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "StringNotEquals"
      variable = "s3:x-amz-server-side-encryption"
      values   = ["aws:kms"]
    }

    condition {
      test     = "Null"
      variable = "s3:x-amz-server-side-encryption"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "kyb_documents" {
  count = var.enable_kyb_documents ? 1 : 0

  bucket = aws_s3_bucket.kyb_documents[0].id
  policy = data.aws_iam_policy_document.kyb_documents_bucket[0].json

  depends_on = [aws_s3_bucket_public_access_block.kyb_documents]
}

# The backend's task role: the only AWS credentials its container ever has, and only with
# enable_kyb_documents. Write a document and read it back; never list, delete or change
# the bucket.
resource "aws_iam_role" "backend_task" {
  count = var.enable_kyb_documents ? 1 : 0

  name               = "${local.name}-backend-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json

  tags = { Name = "${local.name}-backend-task", Component = "backend" }
}

data "aws_iam_policy_document" "backend_task" {
  count = var.enable_kyb_documents ? 1 : 0

  statement {
    sid       = "StoreAndReadDocuments"
    actions   = ["s3:PutObject", "s3:GetObject"]
    resources = ["${aws_s3_bucket.kyb_documents[0].arn}/${local.kyb_documents_prefix}*"]
  }

  statement {
    sid       = "OnlyThroughS3"
    actions   = ["kms:Decrypt", "kms:GenerateDataKey"]
    resources = [aws_kms_key.kyb_documents[0].arn]

    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["s3.${var.region}.amazonaws.com"]
    }
  }
}

resource "aws_iam_role_policy" "backend_task" {
  count = var.enable_kyb_documents ? 1 : 0

  name   = "kyb-documents"
  role   = aws_iam_role.backend_task[0].id
  policy = data.aws_iam_policy_document.backend_task[0].json
}
