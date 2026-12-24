{
  description = "Celestite Electron + headless server development environment";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
    rust-overlay = {
      url = "github:oxalica/rust-overlay";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    notist = {
      url = "github:AzurIce/notist";
      inputs.flake-utils.follows = "flake-utils";
    };
  };

  outputs =
    {
      nixpkgs,
      flake-utils,
      rust-overlay,
      notist,
      ...
    }:
    flake-utils.lib.eachSystem [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" ] (
      system:
      let
        pkgs = import nixpkgs {
          inherit system;
          overlays = [ (import rust-overlay) ];
        };
        inherit (pkgs) lib;

        rustToolchain = pkgs.rust-bin.nightly."2026-10-01".default.override {
          extensions = [
            "rustfmt"
            "clippy"
            "rust-src"
          ];
        };

        headlessPackages = with pkgs; [
          bun
          nodejs
          ripgrep
          notist.packages.${system}.notist
        ];
      in
      {
        formatter = pkgs.nixfmt;

        # Pure headless development & build shell: zero Electron, zero Rust, zero GUI libraries.
        # Note: Full sandboxed `packages.server` / `packages.desktop` derivations require an
        # offline Fixed-Output Derivation (FOD) for bun `node_modules` and can be layered on
        # top of `headlessPackages` once a vendored lockfile FOD hash is pinned.
        devShells.headless = pkgs.mkShell {
          packages = headlessPackages;
        };

        devShells.default = pkgs.mkShell {
          packages =
            headlessPackages
            ++ (with pkgs; [
              rustToolchain
              pkg-config
              electron
            ]);

          env = {
            ELECTRON_SKIP_BINARY_DOWNLOAD = "1";
          }
          // lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
            ELECTRON_OVERRIDE_DIST_PATH = "${pkgs.electron}/bin";
            NIXOS_OZONE_WL = "1";
          };

          shellHook = ''
            export ELECTRON_EXEC_PATH="${pkgs.electron}/bin/electron"
          '';
        };
      }
    );
}
