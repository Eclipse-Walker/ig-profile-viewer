#!/bin/bash
version=$(grep -Po '"version": *"\K[^"]*' manifest.json)
outdir="package/ig-profile-viewer-$version"

rm -rf "$outdir"
mkdir -p "$outdir"

files=("icons" "background.js" "manifest.json" "rules.json")
cp -r "${files[@]}" "$outdir/"

echo "Build complete! Unpacked extension at $outdir"
