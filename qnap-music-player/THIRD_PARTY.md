# Third-party software

This project starts from proven open-source building blocks rather than
reimplementing a music server.

## Navidrome

- Project: https://github.com/navidrome/navidrome
- Role: Subsonic-compatible music server.
- Distributed in this repository as a Docker image reference, not vendored
  source code.
- Before distribution, check the upstream license and pin a verified image
  digest.

## Aonsoku

- Project: https://github.com/aonsoku/aonsoku
- Role: evaluation baseline for the Web player.
- The current Web UI in this repository is an independent, dependency-free
  fallback because source and license retrieval was unavailable in the build
  environment.

## Flutter packages

The Android project declares its package dependencies in `android/pubspec.yaml`.
Their licenses must be reviewed by `flutter pub deps` and the package's
`LICENSES` output before release.

## Feishin

- Project: https://github.com/jeffvli/feishin
- License: GPL-3.0. Used as the unmodified upstream container image; only an
  nginx config file is mounted into it.

## Go packages in the server

- golang.org/x/text, golang.org/x/crypto (ChaCha20-Poly1305 for AirPlay 2) and golang.org/x/sys
- License: BSD-3-Clause, see `server/vendor/golang.org/x/*/LICENSE`.
- The AirPlay protocol was learned from pyatv (MIT) and shairport-sync; no code was taken.
