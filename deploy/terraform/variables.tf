variable "aws_region" {
  description = "Region of the existing VPC and subnet."
  type        = string
  default     = "us-east-1"
}

variable "aws_profile" {
  description = "Named AWS CLI profile to use. Blank = default credentials."
  type        = string
  default     = ""
}

variable "vpc_id" {
  description = "Existing VPC (shared with certezy-backend-ec2)."
  type        = string
  default     = "vpc-06c826d79c6764cbe"
}

variable "subnet_id" {
  description = "Existing public subnet in us-east-1d."
  type        = string
  default     = "subnet-018b5ef6147c5a184"
}

variable "security_group_name" {
  description = "Name of the existing security group to attach. Terraform only reads it, never changes its rules."
  type        = string
  default     = "launch-wizard-1"
}

variable "security_group_id" {
  description = "Optional: the security group id (sg-...). Use it if more than one group in the VPC is named launch-wizard-1."
  type        = string
  default     = ""
}

variable "key_name" {
  description = "Name of the existing EC2 key pair in us-east-1, exactly as `aws ec2 describe-key-pairs` lists it (not the .pem file name)."
  type        = string
  validation {
    condition     = length(trimspace(var.key_name)) > 0 && !endswith(var.key_name, ".pem") && !strcontains(var.key_name, "REPLACE")
    error_message = "Set key_name to the key pair name without .pem, e.g. the KeyName shown by: aws ec2 describe-key-pairs --region us-east-1"
  }
}

variable "instance_name" {
  description = "Name tag of the new server."
  type        = string
  default     = "interninfotech-web"
}

variable "instance_type" {
  description = "t2.small (1 vCPU, 2 GB) runs MySQL, the API and Next.js with a 4 GB swap file; builds are slow. Move to t3.medium (4 GB) if it feels sluggish."
  type        = string
  default     = "t2.small"
}

variable "cpu_credits" {
  description = "Burstable CPU credits: 'standard' throttles to ~20% of one vCPU when credits run out (npm builds can crawl); 'unlimited' never throttles but bills extra CPU (about $0.05 per vCPU-hour) when used above baseline."
  type        = string
  default     = "unlimited"
  validation {
    condition     = contains(["standard", "unlimited"], var.cpu_credits)
    error_message = "cpu_credits must be standard or unlimited."
  }
}

variable "root_volume_gb" {
  description = "Disk size for OS, MySQL data and the app (files themselves go to S3)."
  type        = number
  default     = 64
}

variable "s3_bucket_name" {
  description = "Bucket for study material and receipts. S3 names are global: if 'interninfotech' is taken by another account, pick e.g. 'interninfotech-files'."
  type        = string
  default     = "interninfotech"
}

variable "create_s3_bucket" {
  description = "true = Terraform creates the bucket (private, encrypted, versioned). false = use a bucket that already exists in this account."
  type        = bool
  default     = true
}

variable "domain" {
  description = "Main site address (no https://). The apex domain redirects here."
  type        = string
  default     = "www.interninfotech.com"
}

variable "apex_domain" {
  description = "Bare domain that redirects to var.domain."
  type        = string
  default     = "interninfotech.com"
}

variable "backend_repo_url" {
  description = "Git URL of the backend repo (public HTTPS clone)."
  type        = string
  default     = "https://github.com/saketdix-app/interninfotech_backend.git"
}

variable "frontend_repo_url" {
  description = "Git URL of the frontend repo (public HTTPS clone)."
  type        = string
  default     = "https://github.com/saketdix-app/interninfotech_frontend.git"
}

variable "git_branch" {
  description = "Branch deployed from both repos."
  type        = string
  default     = "main"
}

variable "node_major" {
  description = "Node.js major version (the code is developed on Node 22)."
  type        = number
  default     = 22
}
