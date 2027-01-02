# Community-maintained way to build and run OpenIDEA with Nix. It isn't part of the
# release process, and a broken flake doesn't hold up other changes or a release.
# Tested on x86_64-linux only; aarch64-linux is listed but hasn't been tested.
{
  description = "OpenIDEA — Rust + Tauri 2 desktop IDE";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      forAll = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAll (pkgs: {
        default = pkgs.rustPlatform.buildRustPackage {
          pname = "openidea";
          version = (builtins.fromJSON (builtins.readFile ./src-tauri/tauri.conf.json)).version;
          src = pkgs.lib.cleanSource ./.;

          cargoLock = {
            lockFile = ./Cargo.lock;
            allowBuiltinFetchGit = true;
          };

          pnpmRegistry = pkgs.callPackage ./nix/pnpm-registry.nix { lockFile = ./pnpm-lock.yaml; };

          nativeBuildInputs = with pkgs; [
            pkg-config
            nodejs_22
            pnpm_11
            python3
            wrapGAppsHook3
            perl
            rustPlatform.bindgenHook
          ];

          buildInputs = with pkgs; [
            aws-lc
            dbus
            sqlite
            openssl
            glib
            gtk3
            libsoup_3
            webkitgtk_4_1
            libayatana-appindicator
          ];

          # Build the frontend, then the app binary with the bundled assets
          # (`tauri build` would also try to sign updater artifacts).
          # `trust_lockfile`: the lockfile's release-age check needs the real registry.
          preBuild = ''
            export HOME=$(mktemp -d) pnpm_config_trust_lockfile=true pnpm_config_pm_on_fail=ignore
            python3 -m http.server 4873 --bind 127.0.0.1 --directory "$pnpmRegistry" 2>/dev/null &
            registryPid=$!
            sleep 2
            pnpm install --frozen-lockfile --ignore-scripts --reporter=append-only \
              --registry=http://127.0.0.1:4873/
            kill $registryPid
            patchShebangs node_modules
            pnpm build
          '';
          cargoBuildFlags = [ "-p" "openidea" ];
          buildFeatures = [ "tauri/custom-protocol" ];
          doCheck = false;

          postFixup = ''
            patchelf --add-rpath ${pkgs.libayatana-appindicator}/lib $out/bin/openidea
          '';

          meta.mainProgram = "openidea";
        };
      });

      devShells = forAll (pkgs: {
        default = pkgs.mkShell {
          inputsFrom = [ self.packages.${pkgs.stdenv.hostPlatform.system}.default ];
          packages = [ pkgs.cargo-tauri pkgs.clippy pkgs.rustfmt ];
        };
      });
    };
}
