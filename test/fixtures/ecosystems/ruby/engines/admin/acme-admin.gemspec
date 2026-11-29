lib = File.expand_path("lib", __dir__)
$LOAD_PATH.unshift(lib) unless $LOAD_PATH.include?(lib)

Gem::Specification.new do |spec|
  spec.name    = 'acme-admin'
  spec.version = '0.1.0'
  spec.summary = 'Admin engine'
  spec.add_runtime_dependency 'acme-billing'
end
