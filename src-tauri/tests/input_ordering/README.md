# macOS input ordering tests

From the repository root on macOS, compile and run the native tests without registering an event monitor or sending keys:

```sh
check_dir=$(mktemp -d)
for name in navigation source-transition; do
  clang -Wall -Wextra -Werror -fobjc-arc -mmacosx-version-min=11.0 \
    -I src-tauri/src/input_ordering "src-tauri/tests/input_ordering/${name}-test.m" \
    -framework AppKit -o "$check_dir/$name" && "$check_dir/$name" || exit 1
done
clang -Wall -Werror -fobjc-arc -mmacosx-version-min=11.0 \
  -I src-tauri/src/input_ordering src-tauri/src/input_ordering/ordered-input.m \
  src-tauri/tests/input_ordering/ordering-scope-test.m \
  -framework AppKit -o "$check_dir/ordering-scope" && "$check_dir/ordering-scope"
```

These tests cover plain navigation, same-source completion, matching source notifications, stale navigation, owner-specific disarm and late command expiry without replay. The integrated desktop build must also be checked with a real editor and keyboard input on macOS.

On a logged-in Mac, test early registration and key-window loss with a hidden WebKit window. The process installs a local monitor and sends no keys.

```sh
clang -Wall -Werror -fobjc-arc -I src-tauri/src/input_ordering \
  src-tauri/src/input_ordering/ordered-input.m src-tauri/tests/input_ordering/activation-test.m \
  -framework AppKit -framework WebKit -o "$check_dir/activation" && "$check_dir/activation"
```
