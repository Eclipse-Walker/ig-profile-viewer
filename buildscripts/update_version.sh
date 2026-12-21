#!/bin/bash
# Bumps the patch version in manifest.json and prints the new version.
set -euo pipefail

manifest="manifest.json"
current_version=$(jq -r '.version' "$manifest")
IFS='.' read -r major minor patch <<< "$current_version"
new_version="$major.$minor.$((patch + 1))"

jq --arg version "$new_version" '.version = $version' "$manifest" > "$manifest.tmp"
mv "$manifest.tmp" "$manifest"

echo "$new_version"
