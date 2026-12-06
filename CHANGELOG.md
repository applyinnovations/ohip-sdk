# Changelog

## [3.0.3](https://github.com/applyinnovations/ohip-sdk/compare/v3.0.2...v3.0.3) (2026-12-06)


### Bug Fixes

* **THE-311:** read Oracle's latest release without the GitHub API quota ([#80](https://github.com/applyinnovations/ohip-sdk/issues/80)) ([b399abc](https://github.com/applyinnovations/ohip-sdk/commit/b399abc0e258c6edd392199ac44660303c93ed64))

## [3.0.2](https://github.com/applyinnovations/ohip-sdk/compare/v3.0.1...v3.0.2) (2026-11-11)


### Bug Fixes

* preserve authentication retry budget across retries ([#42](https://github.com/applyinnovations/ohip-sdk/issues/42)) ([b1353db](https://github.com/applyinnovations/ohip-sdk/commit/b1353db92ff150b3d4237a8bde73e2efb09d5493))

## [3.0.1](https://github.com/applyinnovations/ohip-sdk/compare/v3.0.0...v3.0.1) (2026-09-30)


### Bug Fixes

* accept string status in Oracle error responses ([#40](https://github.com/applyinnovations/ohip-sdk/issues/40)) ([56fa8e0](https://github.com/applyinnovations/ohip-sdk/commit/56fa8e07a0d914b6d039b52523fc825d70beee6d))

## [3.0.0](https://github.com/applyinnovations/ohip-sdk/compare/v2.0.1...v3.0.0) (2026-07-19)


### ⚠ BREAKING CHANGES

* **upstream:** update Oracle specs to 26.2 ([#34](https://github.com/applyinnovations/ohip-sdk/issues/34))

### Features

* **upstream:** update Oracle specs to 26.2 ([#34](https://github.com/applyinnovations/ohip-sdk/issues/34)) ([99720d9](https://github.com/applyinnovations/ohip-sdk/commit/99720d94ed4e9a671b1c6330d95c6fd40e84fcae))

## [2.0.1](https://github.com/applyinnovations/ohip-sdk/compare/v2.0.0...v2.0.1) (2026-07-19)


### Bug Fixes

* publish npm package with trusted OIDC ([#29](https://github.com/applyinnovations/ohip-sdk/issues/29)) ([f15826f](https://github.com/applyinnovations/ohip-sdk/commit/f15826f09ae7528f8db8c72ccd8e1d40f1310e3e))
* publish release tarball by local path ([0b00677](https://github.com/applyinnovations/ohip-sdk/commit/0b006777d7cb8e1cc7459be627fceefcd2a77381))
* verify existing Go tags on release retry ([#28](https://github.com/applyinnovations/ohip-sdk/issues/28)) ([ed8dfed](https://github.com/applyinnovations/ohip-sdk/commit/ed8dfed530e573a6a43ef6cb0eb35b57824a952c))

## 2.0.0

- Publish the TypeScript SDK as `@applyinnovations/ohip-sdk` through npm.
- Replace generated deep imports with stable package subpaths.
- Move Go modules from `dist/go/<api>` to `go/<api>` and adopt `/v2` module paths.
- Pin and verify the exact Oracle specification source and local patch.
- Add middleware, Go module, package-content, and clean-install tests.
- Add immutable release and upstream-detection automation.
