Gem::Specification.new "acme-billing", "0.3.0" do |s|
  s.summary = "Billing engine"
  s.files = Dir["lib/**/*.rb"]
  s.add_dependency "acme-core", "~> 1.4"
  s.add_development_dependency "minitest"
end
