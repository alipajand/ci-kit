// The root build: three projects, an included build of conventions, and one relocated project.
pluginManagement {
    includeBuild("build-logic")
}

rootProject.name = "acme"

include(":app", ":libs:core", ":libs:util-io")
include(":api")
project(":api").projectDir = file("services/api")
