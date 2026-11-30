variable "image_uri" {
  type        = string
  description = "The api image, built from services/api/Dockerfile."
}

module "network" {
  source = "../network"
}

resource "aws_lambda_function" "api" {
  function_name = "api"
  package_type  = "Image"
  image_uri     = var.image_uri
  role          = module.network.role_arn
}
