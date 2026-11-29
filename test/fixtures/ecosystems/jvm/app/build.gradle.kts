plugins {
    id("acme.kotlin")
    application
}

dependencies {
    implementation(projects.libs.core)
    implementation(project(":api"))
}
