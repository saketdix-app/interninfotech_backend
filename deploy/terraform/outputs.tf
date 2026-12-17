output "public_ip" {
  description = "Elastic IP. Point the DNS A records for both domains here."
  value       = aws_eip.app.public_ip
}

output "instance_id" {
  value = aws_instance.app.id
}

output "availability_zone" {
  value = aws_instance.app.availability_zone
}

output "s3_bucket" {
  value = local.bucket_name
}

output "ssh_command" {
  value = "ssh -i ~/.ssh/${var.key_name}.pem ubuntu@${aws_eip.app.public_ip}"
}

output "dns_records" {
  description = "Records to set at your DNS provider."
  value = {
    "${var.apex_domain}" = "A ${aws_eip.app.public_ip}"
    "${var.domain}"      = "A ${aws_eip.app.public_ip}  (or CNAME ${var.apex_domain})"
  }
}

output "setup_log" {
  value = "ssh in and run: sudo tail -f /var/log/interninfotech-setup.log"
}
