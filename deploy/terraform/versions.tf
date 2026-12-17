terraform {
  required_version = ">= 1.10" # S3 backend native locking (use_lockfile)

  # Remote state in S3. Bucket, key and region come from backend.hcl (git-ignored):
  #   terraform init -backend-config=backend.hcl
  backend "s3" {}

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

provider "aws" {
  region  = var.aws_region
  profile = var.aws_profile != "" ? var.aws_profile : null

  default_tags {
    tags = {
      Project   = "interninfotech"
      ManagedBy = "terraform"
    }
  }
}
