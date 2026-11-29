plugins {
    `java-library`
}

apply(from = rootProject.file("libs/util-io/version.gradle"))

dependencies {
    implementation(project(path = ":libs:core"))
}
