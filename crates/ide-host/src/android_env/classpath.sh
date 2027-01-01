#!/bin/sh
# fwcd invokes this in the Gradle build root. Empty output uses its own resolver.
set -eu
# When given source folders, fwcd launches us in the first of them.
cd "$OPENIDEA_GRADLE_ROOT"
if [ -n "${OPENIDEA_GRADLE_JAVA_HOME:-}" ]; then
    export JAVA_HOME="$OPENIDEA_GRADLE_JAVA_HOME"
fi
if [ -n "${OPENIDEA_GRADLE_MISE_JAVA:-}" ]; then
    export MISE_JAVA_VERSION="$OPENIDEA_GRADLE_MISE_JAVA"
fi
# Not --no-configuration-cache: Gradle before 6.6 stops on it, and 6.5 takes "off" but not "false".
"$OPENIDEA_GRADLE" -q --console=plain \
    -Dorg.gradle.configuration-cache=false -Dorg.gradle.unsafe.configuration-cache=off \
    -I "$(dirname "$0")/classpath.gradle" :openIdeaKotlinAndroidClasspath |
    sed -n 's/^openidea-classpath //p'
