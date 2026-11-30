resource "aws_iam_role" "lambda" {
  name               = "api"
  assume_role_policy = jsonencode({ Version = "2012-10-17" })
}

output "role_arn" {
  value = aws_iam_role.lambda.arn
}
