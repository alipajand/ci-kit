# The policy documents other modules read with file().
output "s3_read" {
  value = file("${path.module}/s3-read.json")
}
