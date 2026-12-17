# New EC2 server for the Intern Infotech site, in the existing VPC / subnet / security group.
# Nothing existing (certezy-backend-ec2, launch-wizard-1, the key pair, the VPC) is modified.

data "aws_subnet" "app" {
  id = var.subnet_id
}

data "aws_security_group" "app" {
  id     = var.security_group_id != "" ? var.security_group_id : null
  name   = var.security_group_id != "" ? null : var.security_group_name
  vpc_id = var.vpc_id
}

# Latest Ubuntu 24.04 LTS (x86_64, gp3) AMI id, published by Canonical in SSM Parameter Store.
data "aws_ssm_parameter" "ubuntu_ami" {
  name = "/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id"
}

# ---------------- S3 bucket for files ----------------

resource "aws_s3_bucket" "files" {
  count  = var.create_s3_bucket ? 1 : 0
  bucket = var.s3_bucket_name

  lifecycle {
    prevent_destroy = true # holds student data and receipts
  }
}

data "aws_s3_bucket" "existing" {
  count  = var.create_s3_bucket ? 0 : 1
  bucket = var.s3_bucket_name
}

locals {
  bucket_name = var.create_s3_bucket ? aws_s3_bucket.files[0].bucket : data.aws_s3_bucket.existing[0].bucket
  bucket_arn  = var.create_s3_bucket ? aws_s3_bucket.files[0].arn : data.aws_s3_bucket.existing[0].arn
}

resource "aws_s3_bucket_public_access_block" "files" {
  count                   = var.create_s3_bucket ? 1 : 0
  bucket                  = aws_s3_bucket.files[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "files" {
  count  = var.create_s3_bucket ? 1 : 0
  bucket = aws_s3_bucket.files[0].id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "files" {
  count  = var.create_s3_bucket ? 1 : 0
  bucket = aws_s3_bucket.files[0].id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# Keeps old copies of overwritten / deleted files for 90 days (accidental delete protection).
resource "aws_s3_bucket_versioning" "files" {
  count  = var.create_s3_bucket ? 1 : 0
  bucket = aws_s3_bucket.files[0].id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "files" {
  count      = var.create_s3_bucket ? 1 : 0
  bucket     = aws_s3_bucket.files[0].id
  depends_on = [aws_s3_bucket_versioning.files]
  rule {
    id     = "expire-old-versions"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = 90
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

# Lets the browser fetch files with pre-signed URLs from the site (video seeking, PDF viewer).
resource "aws_s3_bucket_cors_configuration" "files" {
  count  = var.create_s3_bucket ? 1 : 0
  bucket = aws_s3_bucket.files[0].id
  cors_rule {
    allowed_methods = ["GET", "HEAD"]
    allowed_origins = ["https://${var.domain}", "https://${var.apex_domain}"]
    allowed_headers = ["*"]
    expose_headers  = ["Content-Length", "Content-Range", "Accept-Ranges", "ETag"]
    max_age_seconds = 3600
  }
}

# ---------------- IAM role: this server may use only this bucket ----------------

data "aws_iam_policy_document" "ec2_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "app" {
  name               = "${var.instance_name}-role"
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json
}

data "aws_iam_policy_document" "s3_files" {
  statement {
    sid       = "ListBucket"
    actions   = ["s3:ListBucket", "s3:GetBucketLocation"]
    resources = [local.bucket_arn]
  }
  statement {
    sid = "ReadWriteObjects"
    actions = [
      "s3:GetObject", "s3:PutObject", "s3:DeleteObject",
      "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts",
    ]
    resources = ["${local.bucket_arn}/*"]
  }
}

resource "aws_iam_role_policy" "s3_files" {
  name   = "s3-${local.bucket_name}"
  role   = aws_iam_role.app.id
  policy = data.aws_iam_policy_document.s3_files.json
}

# Lets you open a shell from the AWS console (Session Manager) even without SSH.
resource "aws_iam_role_policy_attachment" "ssm" {
  role       = aws_iam_role.app.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "app" {
  name = "${var.instance_name}-profile"
  role = aws_iam_role.app.name
}

# ---------------- The server ----------------

resource "aws_instance" "app" {
  ami                    = data.aws_ssm_parameter.ubuntu_ami.insecure_value
  instance_type          = var.instance_type
  subnet_id              = data.aws_subnet.app.id
  vpc_security_group_ids = [data.aws_security_group.app.id]
  key_name               = var.key_name
  iam_instance_profile   = aws_iam_instance_profile.app.name

  credit_specification {
    cpu_credits = var.cpu_credits
  }

  metadata_options {
    http_tokens                 = "required" # IMDSv2 only
    http_put_response_hop_limit = 1
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = var.root_volume_gb
    encrypted             = true
    delete_on_termination = false # keep the MySQL data if the instance is ever terminated
  }

  user_data = templatefile("${path.module}/user_data.sh.tftpl", {
    backend_repo_url  = var.backend_repo_url
    frontend_repo_url = var.frontend_repo_url
    git_branch        = var.git_branch
    domain            = var.domain
    apex_domain       = var.apex_domain
    s3_bucket         = local.bucket_name
    aws_region        = var.aws_region
    node_major        = var.node_major
  })

  tags = {
    Name = var.instance_name
  }

  lifecycle {
    # A newer Ubuntu image or an edited bootstrap script must not rebuild a live server.
    ignore_changes = [ami, user_data]
    precondition {
      condition     = data.aws_subnet.app.vpc_id == var.vpc_id
      error_message = "subnet_id is not in vpc_id."
    }
  }
}

resource "aws_eip" "app" {
  domain = "vpc"
  tags = {
    Name = "${var.instance_name}-ip"
  }
}

resource "aws_eip_association" "app" {
  instance_id   = aws_instance.app.id
  allocation_id = aws_eip.app.id
}
