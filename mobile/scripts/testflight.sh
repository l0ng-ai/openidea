#!/bin/bash
# Builds the iOS app and uploads it to App Store Connect for TestFlight.
#
# Usage: mobile/scripts/testflight.sh [--build-number N] [--no-upload | --unsigned]
#   --build-number N  the build is <version>.N (default: the time, yyjjjHHMM)
#   --no-upload       export a signed .ipa into mobile/build/testflight/ instead
#   --unsigned        only build the archive, without signing (needs no Apple account)
#
# Signs in one of two ways:
# - Xcode signed in (Settings → Accounts) to an account on team 78SZC3DQ7B.
# - An App Store Connect API key, as CI does: ASC_KEY_ID and ASC_ISSUER_ID set,
#   and the key at ASC_KEY_PATH (default
#   ~/.appstoreconnect/private_keys/AuthKey_<ASC_KEY_ID>.p8). Xcode then signs
#   with a certificate Apple keeps in the cloud, so no keychain is needed.
#
# The archive is built unsigned and Xcode signs it for the App Store at export:
# `tauri ios build --export-method app-store-connect` signs the archive with a
# development profile first, which needs a registered device.
#
# The default build number is the time (year, day of the year, hour, minute),
# so each upload is higher than the last without keeping a counter, and it
# stays under 2^31. In UTC, so a laptop and CI agree on the order.
set -euo pipefail

cd "$(dirname "$0")/.."

MODE=upload
N=$(date -u +%y%j%H%M)
while [ $# -gt 0 ]; do
  case "$1" in
    --no-upload) MODE="export" ;;
    --unsigned) MODE=unsigned ;;
    --build-number) N="${2:?--build-number needs a number}"; shift ;;
    *) echo "usage: $0 [--build-number N] [--no-upload | --unsigned]" >&2; exit 2 ;;
  esac
  shift
done

TEAM=78SZC3DQ7B
PROJECT=gen/apple/openidea-mobile.xcodeproj/project.pbxproj
ARCHIVE=gen/apple/build/openidea-mobile_iOS.xcarchive
OUT=build/testflight
mkdir -p "$OUT"

AUTH=()
if [ "$MODE" != unsigned ] && [ -n "${ASC_KEY_ID:-}" ]; then
  KEY="${ASC_KEY_PATH:-$HOME/.appstoreconnect/private_keys/AuthKey_$ASC_KEY_ID.p8}"
  [ -f "$KEY" ] || { echo "no App Store Connect key at $KEY" >&2; exit 1; }
  AUTH=(-authenticationKeyPath "$KEY" -authenticationKeyID "$ASC_KEY_ID"
    -authenticationKeyIssuerID "${ASC_ISSUER_ID:?ASC_ISSUER_ID is needed with ASC_KEY_ID}")
fi

# Release signing off for the archive only; the project is put back however
# this exits.
cp "$PROJECT" "$OUT/project.pbxproj.orig"
trap 'cp "$OUT/project.pbxproj.orig" "$PROJECT"' EXIT
perl -0pi -e 's{(/\* release \*/ = \{\n\t+isa = XCBuildConfiguration;\n\t+buildSettings = \{\n)(?=(?:(?!\n\t+\};).)*?CODE_SIGN_ENTITLEMENTS)}{$1\t\t\t\tCODE_SIGNING_ALLOWED = NO;\n}sg' "$PROJECT"
if [ "$(grep -c 'CODE_SIGNING_ALLOWED = NO' "$PROJECT")" != 1 ]; then
  echo "could not find the app target's release configuration in $PROJECT" >&2
  exit 1
fi

echo "==> Archiving build number $N"
rm -rf "$ARCHIVE"
pnpm exec tauri ios build --archive-only --build-number "$N"

APP=$(ls -d "$ARCHIVE"/Products/Applications/*.app)
VERSION=$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$APP/Info.plist")
BUILD=$(/usr/libexec/PlistBuddy -c "Print :CFBundleVersion" "$APP/Info.plist")

if [ "$MODE" = unsigned ]; then
  echo "==> Archived $VERSION ($BUILD), unsigned, in mobile/$ARCHIVE"
  exit 0
fi

DESTINATION=$([ "$MODE" = upload ] && echo upload || echo export)
cat > "$OUT/ExportOptions.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>$DESTINATION</string>
  <key>teamID</key><string>$TEAM</string>
  <key>signingStyle</key><string>automatic</string>
  <key>manageAppVersionAndBuildNumber</key><false/>
</dict>
</plist>
EOF

echo "==> Signing$([ "$MODE" = upload ] && echo " and uploading") $VERSION ($BUILD)"
xcodebuild -exportArchive \
  -archivePath "$ARCHIVE" \
  -exportOptionsPlist "$OUT/ExportOptions.plist" \
  -exportPath "$OUT" \
  -allowProvisioningUpdates \
  ${AUTH[@]+"${AUTH[@]}"}

if [ "$MODE" = upload ]; then
  echo "==> Uploaded $VERSION ($BUILD); it shows in TestFlight once App Store Connect has processed it"
else
  echo "==> Signed .ipa in mobile/$OUT"
fi
