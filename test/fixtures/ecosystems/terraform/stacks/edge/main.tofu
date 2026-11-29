// The edge stack, applied with OpenTofu.
module "network" {
  source = "../../modules/network"
  cidr   = "10.1.0.0/16"
}

module "cdn" {
  source = "git::https://example.com/acme/cdn.git?ref=v1.2.0"
}
