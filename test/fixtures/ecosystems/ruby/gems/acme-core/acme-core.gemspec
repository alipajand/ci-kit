# frozen_string_literal: true

require_relative "lib/acme/core/version"

Gem::Specification.new do |spec|
  spec.name = "acme-core"
  spec.version = Acme::Core::VERSION
  spec.authors = ["Acme"]
  spec.summary = "Core types for Acme"
  spec.description = <<~DESC
    Shared types and helpers. Ships with "quotes" and a # that isn't a comment.
  DESC
  spec.license = "MIT"
  spec.required_ruby_version = ">= 3.1"
  spec.files = Dir.chdir(__dir__) do
    `git ls-files -z`.split("\x0").reject { |f| f.match(%r{\A(?:test|spec)/}) }
  end
  spec.require_paths = ["lib"]
end
