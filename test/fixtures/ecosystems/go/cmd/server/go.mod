module example.com/acme/server

go 1.22

require (
	example.com/acme/auth v0.0.0
	example.com/acme/gen v0.0.0
	golang.org/x/sync v0.7.0 // indirect
)

replace example.com/acme/gen => ../../tools/gen
