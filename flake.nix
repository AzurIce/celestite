{
  description = "Celestite Electron + Rust development environment";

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
      in
      {
        formatter = pkgs.nixfmt;

        devShells.default = pkgs.mkShell {
          packages = with pkgs; [
            rustToolchain
            pkg-config
            bun
            nodejs
            electron
            notist.packages.${system}.notist
          ];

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
