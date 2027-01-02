# A static npm registry with the packages of pnpm-lock.yaml, each fetched with the
# integrity recorded there, so a lockfile change needs no hash update here.
# Only npm registry packages are supported; anything else fails `pnpm install`.
{
  lib,
  stdenv,
  fetchurl,
  linkFarm,
  lockFile,
}:
let
  arch = if stdenv.hostPlatform.isAarch64 then "arm64" else "x64";
  supports = value: list: builtins.elem value (lib.splitString ", " (builtins.head list));

  # The `packages:` section, line by line:
  #   '@scope/name@1.2.3':
  #     resolution: {integrity: sha512-...}
  #     cpu: [x64]
  #     os: [linux]
  readLine =
    acc: line:
    let
      key = builtins.match "  '?(@?[^@' ]+)@([^:' ]+)'?:" line;
      integrity = builtins.match "    resolution: [{]integrity: ([^, }]+)[,}].*" line;
      cpu = builtins.match "    cpu: \\[(.*)]" line;
      os = builtins.match "    os: \\[(.*)]" line;
      name = builtins.elemAt key 0;
      version = builtins.elemAt key 1;
    in
    if key != null then
      acc // { path = "${name}/-/${baseNameOf name}-${version}.tgz"; }
    else if integrity != null then
      acc // { tarballs = acc.tarballs // { ${acc.path} = builtins.head integrity; }; }
    else if (cpu != null && !supports arch cpu) || (os != null && !supports "linux" os) then
      acc // { tarballs = removeAttrs acc.tarballs [ acc.path ]; }
    else
      acc;

  lines = lib.splitString "\n" (builtins.readFile lockFile);
  inherit (lib.foldl' readLine { path = null; tarballs = { }; } lines) tarballs;
in
linkFarm "openidea-pnpm-registry" (
  lib.mapAttrs (
    path: hash:
    fetchurl {
      url = "https://registry.npmjs.org/${path}";
      inherit hash;
    }
  ) tarballs
)
