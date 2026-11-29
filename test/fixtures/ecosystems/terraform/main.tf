# The production stack: the network and the app, from the modules in this repository.
module "network" {
  source = "./modules/network"
  cidr   = var.cidr
}

module "app" {
  source     = "./modules/app"
  subnet_ids = module.network.subnet_ids
}

# A registry module: outside the repository, so no component and no edge.
module "dns" {
  source  = "terraform-aws-modules/route53/aws"
  version = "~> 3.0"
}
