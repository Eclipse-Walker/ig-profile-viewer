#!/bin/bash
# Zips the minified build for Chrome Web Store upload and GitHub releases.
set -euo pipefail

bash buildscripts/build_min.sh

version=$(grep -Po '"version": *"\K[^"]*' manifest.json)
name="ig-profile-viewer-$version"

(cd "package/$name" && zip -qr "../$name.zip" .)

echo "Package complete! -> package/$name.zip"
