plugins {
    alias(libs.plugins.kotlin.jvm)
}

dependencies {
    implementation(libs.commons.lang3)
    implementation(libs.bundles.json)
    implementation(libs.jackson.module.kotlin)
    /* 日本語 */ implementation(libs.jackson.module.asProvider())
    testImplementation(testLibs.junit.jupiter)
}

println("Kotlin ${libs.versions.kotlin.get()}")
