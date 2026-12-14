{
  description = "OHIP SDK generation toolchain";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";

  outputs = { nixpkgs, ... }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
    in {
      # Node.js 22, Java 21 for OpenAPI Generator, Go 1.25 for the Go modules,
      # Python 3 and ShellCheck for scripts/ci, plus the pinned OpenAPI Generator
      # JAR so PR pods reuse it from the shared Nix cache instead of downloading
      # from Maven Central on every run.
      devShells = forAllSystems (system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          openapiGeneratorVersion = "7.1.0";
          openapiGeneratorJar = pkgs.fetchurl {
            url = "https://repo1.maven.org/maven2/org/openapitools/openapi-generator-cli/${openapiGeneratorVersion}/openapi-generator-cli-${openapiGeneratorVersion}.jar";
            hash = "sha256-hfq3pNgKnh5lxYJLzTdcOa0pSvB0kGCVKcjninvaZzo=";
          };
        in {
          default = pkgs.mkShell {
            packages = with pkgs; [ nodejs_22 jdk21_headless go_1_25 git jq python3 shellcheck ];
            GOTOOLCHAIN = "local";
            OHIP_OPENAPI_GENERATOR_JAR = "${openapiGeneratorJar}";
          };
        });
    };
}
