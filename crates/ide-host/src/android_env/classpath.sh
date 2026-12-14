#!/bin/sh
# fwcd invokes this in the Gradle build root. Empty output uses its own resolver.
set -eu
# When given source folders, fwcd launches us in the first of them.
cd "$OPENIDEA_GRADLE_ROOT"
if [ -n "${OPENIDEA_GRADLE_JAVA_HOME:-}" ]; then
    export JAVA_HOME="$OPENIDEA_GRADLE_JAVA_HOME"
fi
"$OPENIDEA_GRADLE" -q --console=plain --no-configuration-cache \
    -I "$(dirname "$0")/classpath.gradle" :openIdeaKotlinAndroidClasspath |
    sed -n 's/^openidea-classpath //p'
