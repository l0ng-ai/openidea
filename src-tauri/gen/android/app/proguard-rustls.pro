# rustls-platform-verifier's Kotlin half is only called through JNI (lib.rs `init_android_tls`).
-keep, includedescriptorclasses class org.rustls.platformverifier.** { *; }
