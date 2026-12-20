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
        default = pkgs.rustPlatform.buildRustPackage (finalAttrs: {
          pname = "openidea";
          version = (builtins.fromJSON (builtins.readFile ./src-tauri/tauri.conf.json)).version;
          src = pkgs.lib.cleanSource ./.;

          cargoLock = {
            lockFile = ./Cargo.lock;
            allowBuiltinFetchGit = true;
          };

          pnpmDeps = pkgs.fetchPnpmDeps {
            inherit (finalAttrs) pname version src;
            pnpm = pkgs.pnpm_11;
            fetcherVersion = 4;
            hash = "sha256-knOhazKhqDoBimd8Wnm34GXLp7NKkHAfpqzv9aT5Kw4=";
          };

          nativeBuildInputs = with pkgs; [
            pkg-config
            nodejs_22
            pnpm_11
            pnpmConfigHook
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
          preBuild = "pnpm build";
          cargoBuildFlags = [ "-p" "openidea" ];
          buildFeatures = [ "tauri/custom-protocol" ];
          doCheck = false;

          postFixup = ''
            patchelf --add-rpath ${pkgs.libayatana-appindicator}/lib $out/bin/openidea
          '';

          meta.mainProgram = "openidea";
        });
      });

      devShells = forAll (pkgs: {
        default = pkgs.mkShell {
          inputsFrom = [ self.packages.${pkgs.stdenv.hostPlatform.system}.default ];
          packages = [ pkgs.cargo-tauri pkgs.clippy pkgs.rustfmt ];
        };
      });
    };
}
