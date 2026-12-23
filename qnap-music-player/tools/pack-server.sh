#!/bin/sh
# The files a running server upgrades itself with: tools/pack-server.sh <folder>
set -e
cd "$(dirname "$0")/.."
out=$(mkdir -p "$1" && cd "$1" && pwd)
version=$(cat VERSION)
for arch in amd64 arm64; do
  work=$(mktemp -d)
  (cd server && CGO_ENABLED=0 GOOS=linux GOARCH=$arch go build -mod=vendor -trimpath -ldflags="-s -w -X main.version=$version" -o "$work/qnap-music" .)
  cp -r web "$work/web"
  rm -f "$out/qnap-music-server-$arch.zip"
  (cd "$work" && zip -qr "$out/qnap-music-server-$arch.zip" qnap-music web)
  rm -rf "$work"
done
