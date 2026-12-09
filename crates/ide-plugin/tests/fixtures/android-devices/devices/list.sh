# Prints the devices `adb devices -l` reports as the JSON array OpenIDEA reads:
# [{"id": "emulator-5554", "name": "Pixel 8", "group": "Emulators", "running": true}, ...]
if ! command -v adb >/dev/null 2>&1; then
  echo "adb not found on PATH: install the Android SDK platform tools" >&2
  exit 1
fi
adb devices -l | awk '
  BEGIN { printf "["; n = 0 }
  NR > 1 && $2 == "device" {
    id = $1; name = id
    for (i = 3; i <= NF; i++) if ($i ~ /^model:/) { name = substr($i, 7); gsub("_", " ", name) }
    gsub(/["\\]/, "", id); gsub(/["\\]/, "", name)
    group = id ~ /^emulator-/ ? "Emulators" : "Physical Devices"
    printf "%s{\"id\":\"%s\",\"name\":\"%s\",\"group\":\"%s\",\"running\":true}", (n++ ? "," : ""), id, name, group
  }
  END { print "]" }
'
