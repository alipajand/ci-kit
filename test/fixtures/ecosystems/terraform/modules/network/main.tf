resource "aws_vpc" "this" {
  cidr_block = var.cidr
}

module "subnets" {
  source = "../subnets"
  vpc_id = aws_vpc.this.id
}

output "subnet_ids" {
  value = module.subnets.ids
}
