# -*- encoding: utf-8 -*-
# stub: acme-lint 0.2.0 ruby lib

Gem::Specification.new do |s|
  s.name = "acme-lint".freeze
  s.version = "0.2.0".freeze
  s.require_paths = ["lib".freeze]
  s.summary = "Lint rules for Acme".freeze

  s.add_development_dependency(%q<acme-core>.freeze, [">= 0".freeze])
  s.add_runtime_dependency(%q<rubocop>.freeze, ["~> 1.68".freeze])
end
