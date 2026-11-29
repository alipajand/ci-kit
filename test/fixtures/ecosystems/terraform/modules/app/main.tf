variable "subnet_ids" {
  type = list(string)
}

resource "aws_launch_template" "app" {
  name_prefix = "app-"
  user_data   = base64encode(templatefile("${path.module}/templates/user-data.sh.tpl", { port = 8080 }))
}

resource "aws_iam_policy" "app" {
  name   = "app"
  policy = file("${path.module}/../policies/s3-read.json")
}
