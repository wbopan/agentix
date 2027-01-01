#!/bin/bash
# Run from app/ after an unsigned Debug build. Use a unique bundle and temporary home.
set -euo pipefail
products="$1/Build/Products/Debug"
app="$products/Agentix.app/Contents"
lib="$app/MacOS"
work=$(mktemp -d)
bundle="$work/NavigationCheck.app/Contents"
mkdir -p "$bundle/MacOS" "$bundle/Resources"
ln -s "$app/Resources/Web" "$bundle/Resources/Web"
plutil -create xml1 "$bundle/Info.plist"
plutil -insert CFBundleIdentifier -string "com.example.navigation-check.$(uuidgen)" "$bundle/Info.plist"
plutil -insert CFBundleExecutable -string NavigationCheck "$bundle/Info.plist"
plutil -insert CFBundlePackageType -string APPL "$bundle/Info.plist"
xcrun swiftc -parse-as-library -target "$(uname -m)-apple-macos27.0" -I "$products" \
  -Xlinker -rpath -Xlinker "$lib" "$lib/Agentix.debug.dylib" \
  scripts/mac-navigation.swift -o "$bundle/MacOS/NavigationCheck"
HOME="$work" CFFIXED_USER_HOME="$work" "$bundle/MacOS/NavigationCheck" "$work"
