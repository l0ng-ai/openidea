plugins {
    `java-library`
}

repositories { mavenCentral() }

dependencies {
    // This build's own catalog, not the main build's.
    implementation(libs.guava)
}
