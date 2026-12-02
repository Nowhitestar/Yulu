#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
APP="$SCRIPT_DIR/Yulu.app"
APP_TEMPLATE="$APP"
if [[ -n "${YULU_APP_OUTPUT_PATH:-}" ]]; then
  case "$YULU_APP_OUTPUT_PATH" in
    /*.app) APP="$YULU_APP_OUTPUT_PATH" ;;
    *) echo "YULU_APP_OUTPUT_PATH must be an absolute .app path" >&2; exit 64 ;;
  esac
  if [[ -e "$APP" ]]; then
    echo "YULU_APP_OUTPUT_PATH already exists: $APP" >&2
    exit 73
  fi
fi
BIN="$SCRIPT_DIR/audio_daemon"
KEYCHAIN_BIN="$SCRIPT_DIR/xai_keychain"
SHELL_BIN="$APP/Contents/MacOS/yulu_app"
CAPTURE_APP="$APP/Contents/Helpers/YuluCapture.app"
APP_BIN="$CAPTURE_APP/Contents/MacOS/audio_daemon"
LEGACY_APP_BIN="$APP/Contents/MacOS/audio_daemon"
APP_KEYCHAIN_BIN="$APP/Contents/MacOS/xai_keychain"
APP_CALENDAR_BIN="$APP/Contents/MacOS/calendar_probe"
RES_DIR="$APP/Contents/Resources"
INFO="$APP/Contents/Info.plist"
CAPTURE_INFO="$CAPTURE_APP/Contents/Info.plist"
ICNS_SRC="$REPO_DIR/assets/Yulu.icns"
YULU_VERSION_RAW="$(tr -d '[:space:]' < "$REPO_DIR/VERSION" 2>/dev/null || echo "0.0.0+unknown")"
YULU_BUNDLE_SHORT_VERSION="${YULU_BUNDLE_SHORT_VERSION:-${YULU_VERSION_RAW%%[-+]*}}"
YULU_RELEASE_VERSION="${YULU_RELEASE_VERSION:-$YULU_VERSION_RAW}"
DEFAULT_BUILD_NUMBER="$(git -C "$REPO_DIR" rev-list --count HEAD 2>/dev/null || echo 0)"
YULU_BUILD_NUMBER="${YULU_BUILD_NUMBER:-$DEFAULT_BUILD_NUMBER}"
if [[ ! "$YULU_BUNDLE_SHORT_VERSION" =~ ^[0-9]+([.][0-9]+){2}$ ]]; then
  echo "YULU_BUNDLE_SHORT_VERSION must be three period-separated integers" >&2
  exit 64
fi
if [[ ! "$YULU_RELEASE_VERSION" =~ ^[0-9]+([.][0-9]+){2}(-[0-9A-Za-z]+([.][0-9A-Za-z]+)*)?$ ]]; then
  echo "YULU_RELEASE_VERSION must be an exact numeric release with an optional prerelease label" >&2
  exit 64
fi
if [[ ! "$YULU_BUILD_NUMBER" =~ ^[1-9][0-9]*$ ]]; then
  echo "YULU_BUILD_NUMBER must be a positive decimal integer" >&2
  exit 64
fi
SWIFT_TARGET=(-target arm64-apple-macosx13.0)
SWIFT_MODULE_CACHE="${YULU_SWIFT_MODULE_CACHE_PATH:-/private/tmp/yulu-swift-module-cache}"
SWIFT_TARGET+=(-module-cache-path "$SWIFT_MODULE_CACHE")
SHELL_SWIFT_FLAGS=()
if [[ "${YULU_BUNDLE_DEVELOPMENT_HOST:-0}" == "1" ]]; then
  SHELL_SWIFT_FLAGS=(-D YULU_DEVELOPMENT_SMOKE)
fi
BUNDLE_APPLICATION_RUNTIME="${YULU_BUNDLE_APPLICATION_RUNTIME:-0}"
SPARKLE_FRAMEWORK="$APP/Contents/Frameworks/Sparkle.framework"

cd "$SCRIPT_DIR"

mkdir -p "$SWIFT_MODULE_CACHE"
if [[ "$APP" != "$APP_TEMPLATE" ]]; then
  mkdir -p "$APP/Contents/Helpers/YuluCapture.app/Contents"
  cp "$APP_TEMPLATE/Contents/Info.plist" "$APP/Contents/Info.plist"
  cp "$APP_TEMPLATE/Contents/Helpers/YuluCapture.app/Contents/Info.plist" \
    "$APP/Contents/Helpers/YuluCapture.app/Contents/Info.plist"
  cp -R "$APP_TEMPLATE/Contents/Library" "$APP/Contents/Library"
fi
mkdir -p "$APP/Contents/MacOS" "$CAPTURE_APP/Contents/MacOS" "$RES_DIR"

SPARKLE_LINK_FLAGS=()
if [[ "$BUNDLE_APPLICATION_RUNTIME" == "1" ]]; then
  bash "$REPO_DIR/packaging/scripts/prepare_sparkle_framework.sh" "$APP"
  SPARKLE_LINK_FLAGS=(
    -F "$APP/Contents/Frameworks"
    -framework Sparkle
    -Xlinker -rpath -Xlinker @executable_path/../Frameworks
  )
fi

bash "$SCRIPT_DIR/build_yulu_shell.sh" "$SHELL_BIN" \
  ${SHELL_SWIFT_FLAGS[@]+"${SHELL_SWIFT_FLAGS[@]}"} \
  ${SPARKLE_LINK_FLAGS[@]+"${SPARKLE_LINK_FLAGS[@]}"}
# -O: the capture timeline and echo canceller in audio_daemon.swift are plain
# Swift loops that run on every audio block; unoptimized they cost several
# times the CPU for the whole length of a meeting.
swiftc "${SWIFT_TARGET[@]}" -o "$BIN" audio_daemon.swift -O \
  -framework Cocoa \
  -framework ScreenCaptureKit \
  -framework AVFoundation \
  -framework CoreMedia \
  -framework CoreAudio \
  -framework AudioToolbox
swiftc "${SWIFT_TARGET[@]}" -o "$KEYCHAIN_BIN" xai_keychain.swift \
  -framework Security
swiftc "${SWIFT_TARGET[@]}" -o "$APP_CALENDAR_BIN" calendar_probe.swift \
  -framework EventKit \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist \
  -Xlinker "$SCRIPT_DIR/calendar_probe-Info.plist"
swiftc "${SWIFT_TARGET[@]}" -o "$APP/Contents/MacOS/recorder_status" recorder_status.swift \
  -framework Cocoa -framework WebKit
swiftc "${SWIFT_TARGET[@]}" -o "$APP/Contents/MacOS/meeting_prompt" meeting_prompt.swift -framework Cocoa

cp "$BIN" "$APP_BIN"
# Keep the historical binary path during the pre-migration development window.
# The visible shell and the legacy launch path both execute the same signed build;
# normal product supervision uses the nested Capture bundle above.
cp "$BIN" "$LEGACY_APP_BIN"
cp "$KEYCHAIN_BIN" "$APP_KEYCHAIN_BIN"
chmod +x "$APP_BIN"
chmod +x "$LEGACY_APP_BIN"
chmod +x "$SHELL_BIN"
chmod +x "$APP_KEYCHAIN_BIN"
chmod +x "$APP_CALENDAR_BIN"

# Bundle the Yulu icon so System Settings, the Dock, TCC prompts, and
# terminal-notifier (via -sender com.yulu.audiodaemon) all show the Yulu
# app icon (assets/brand) instead of a generic placeholder. The menu bar
# icons are drawn in code and need no resources.
if [[ -f "$ICNS_SRC" ]]; then
  cp "$ICNS_SRC" "$RES_DIR/Yulu.icns"
else
  echo "⚠️ assets/Yulu.icns missing — bundle will have no icon." >&2
fi

DEVELOPMENT_HOST_NATIVE=""
if [[ "$BUNDLE_APPLICATION_RUNTIME" == "1" ]]; then
  bash "$REPO_DIR/packaging/scripts/prepare_application_runtime.sh" "$APP"
elif [[ "${YULU_BUNDLE_DEVELOPMENT_HOST:-0}" == "1" ]]; then
  UI_DIR="$SCRIPT_DIR/yulu_ui"
  HOST_DIR="$RES_DIR/Host"
  for required in \
    "$UI_DIR/dist/server.js" \
    "$UI_DIR/dist/web/index.html" \
    "$UI_DIR/node_modules/better-sqlite3/build/Release/better_sqlite3.node"; do
    if [[ ! -f "$required" ]]; then
      echo "development Host artifact missing: $required" >&2
      exit 66
    fi
  done
  mkdir -p "$HOST_DIR/node_modules"
  cp "$UI_DIR/dist/server.js" "$HOST_DIR/server.js"
  if [[ -f "$UI_DIR/dist/server.js.map" ]]; then
    cp "$UI_DIR/dist/server.js.map" "$HOST_DIR/server.js.map"
  fi
  cp -R "$UI_DIR/dist/web" "$HOST_DIR/web"
  cp -R "$UI_DIR/node_modules/better-sqlite3" "$HOST_DIR/node_modules/better-sqlite3"
  cp -R "$UI_DIR/node_modules/bindings" "$HOST_DIR/node_modules/bindings"
  cp -R "$UI_DIR/node_modules/file-uri-to-path" "$HOST_DIR/node_modules/file-uri-to-path"
  DEVELOPMENT_HOST_NATIVE="$HOST_DIR/node_modules/better-sqlite3/build/Release/better_sqlite3.node"
fi

# Force-write the Info.plist fields that govern macOS identity, icon, and
# TCC prompt copy. This script is the single source of truth.
plist_set_or_add() {
  local plist="$1" key="$2" type="$3" value="$4"
  /usr/libexec/PlistBuddy -c "Set :$key $value" "$plist" >/dev/null 2>&1 || \
    /usr/libexec/PlistBuddy -c "Add :$key $type $value" "$plist" >/dev/null 2>&1 || true
}

plist_set_or_add "$INFO" CFBundleExecutable string yulu_app
plist_set_or_add "$INFO" CFBundleIdentifier string com.yulu.app
plist_set_or_add "$INFO" CFBundleName string Yulu
plist_set_or_add "$INFO" CFBundleDisplayName string Yulu
plist_set_or_add "$INFO" CFBundleShortVersionString string "$YULU_BUNDLE_SHORT_VERSION"
plist_set_or_add "$INFO" CFBundleVersion string "$YULU_BUILD_NUMBER"
plist_set_or_add "$INFO" LSMinimumSystemVersion string "13.0.0"
plist_set_or_add "$INFO" YuluVersion string "$YULU_RELEASE_VERSION"
plist_set_or_add "$INFO" YuluReleaseVersion string "$YULU_RELEASE_VERSION"
plist_set_or_add "$INFO" CFBundleIconFile string Yulu
plist_set_or_add "$INFO" CFBundleIconName string Yulu
plist_set_or_add "$INFO" SUVerifyUpdateBeforeExtraction bool true
plist_set_or_add "$INFO" SURequireSignedFeed bool true
plist_set_or_add "$INFO" SUSignedFeedFailureExpirationInterval integer 0
plist_set_or_add "$INFO" SUEnableAutomaticChecks bool true
plist_set_or_add "$INFO" SUAllowsAutomaticUpdates bool false
plist_set_or_add "$INFO" SUAutomaticallyUpdate bool false
SPARKLE_FEED_URL="${YULU_SPARKLE_FEED_URL:-}"
SPARKLE_PUBLIC_ED_KEY="${YULU_SPARKLE_PUBLIC_ED_KEY:-}"
if [[ -n "$SPARKLE_FEED_URL" || -n "$SPARKLE_PUBLIC_ED_KEY" ]]; then
  [[ -n "$SPARKLE_FEED_URL" && -n "$SPARKLE_PUBLIC_ED_KEY" ]] || {
    echo "Sparkle release configuration requires both URL and public key" >&2
    exit 78
  }
  python3 - "$SPARKLE_FEED_URL" "$SPARKLE_PUBLIC_ED_KEY" <<'PY'
import base64
import sys
from urllib.parse import urlsplit

feed = urlsplit(sys.argv[1])
try:
    key = base64.b64decode(sys.argv[2], validate=True)
except ValueError:
    key = b""
if (
    feed.scheme.lower() != "https"
    or not feed.hostname
    or feed.username is not None
    or feed.password is not None
    or feed.fragment
    or len(key) != 32
):
    raise SystemExit("invalid Sparkle release URL or public EdDSA key")
PY
  plist_set_or_add "$INFO" SUFeedURL string "$SPARKLE_FEED_URL"
  plist_set_or_add "$INFO" SUPublicEDKey string "$SPARKLE_PUBLIC_ED_KEY"
fi

plist_set_or_add "$CAPTURE_INFO" CFBundleExecutable string audio_daemon
plist_set_or_add "$CAPTURE_INFO" CFBundleIdentifier string com.yulu.audiodaemon
plist_set_or_add "$CAPTURE_INFO" CFBundleName string "Yulu Capture"
plist_set_or_add "$CAPTURE_INFO" CFBundleDisplayName string "Yulu Capture"
plist_set_or_add "$CAPTURE_INFO" CFBundleShortVersionString string "$YULU_BUNDLE_SHORT_VERSION"
plist_set_or_add "$CAPTURE_INFO" CFBundleVersion string "$YULU_BUILD_NUMBER"
plist_set_or_add "$CAPTURE_INFO" LSMinimumSystemVersion string "13.0.0"
plist_set_or_add "$CAPTURE_INFO" YuluVersion string "$YULU_RELEASE_VERSION"
plist_set_or_add "$CAPTURE_INFO" YuluReleaseVersion string "$YULU_RELEASE_VERSION"
plist_set_or_add "$CAPTURE_INFO" LSUIElement bool true
plist_set_or_add "$CAPTURE_INFO" NSMicrophoneUsageDescription string "Yulu records microphone audio for meeting notes."
plist_set_or_add "$CAPTURE_INFO" NSScreenCaptureUsageDescription string "Yulu captures system audio for meeting notes."
# NSAudioCaptureUsageDescription drives the macOS 14.4+ Core Audio process-tap
# prompt ("System Audio Recording Only" scope). Required for the tap arm
# (Pitfall 4); the SCK arm uses NSScreenCaptureUsageDescription above.
plist_set_or_add "$CAPTURE_INFO" NSAudioCaptureUsageDescription string "Yulu captures system audio for meeting notes."
# TCC attributes the bundled Capture service to the containing product App.
# Its usage descriptions and shell signature must also permit audio capture.
plist_set_or_add "$INFO" NSMicrophoneUsageDescription string "Yulu records microphone audio for meeting notes."
plist_set_or_add "$INFO" NSScreenCaptureUsageDescription string "Yulu captures system audio for meeting notes."
plist_set_or_add "$INFO" NSAudioCaptureUsageDescription string "Yulu captures system audio for meeting notes."
plist_set_or_add "$INFO" NSCalendarsUsageDescription string "Yulu reads your calendars to offer recording reminders for scheduled meetings."
plist_set_or_add "$INFO" NSCalendarsFullAccessUsageDescription string "Yulu reads your calendars to offer recording reminders for scheduled meetings."

# Code-signing identity selection.
#
# Order:
#   1. $YULU_CODESIGN_IDENTITY  — explicit override.
#   2. First "Developer ID Application" identity  — best for distribution.
#   3. First "Apple Development" / "Mac Developer" identity  — fine for local use.
#   4. Ad-hoc ("-")             — last-resort fallback; no Gatekeeper trust.
IDENTITY="${YULU_CODESIGN_IDENTITY:-}"
# Auto-detect selects by the 40-char SHA-1 HASH (whitespace field 2), NOT the
# human-readable name. A name like "Developer ID Application: NAME (TEAMID)" can
# match MORE THAN ONE cert — e.g. the same identity present in both the login and
# System keychains — and then `codesign --sign "<name>"` aborts with
# "ambiguous (matches ... and ...)". With set -e that kills the whole build and the
# app is left linker-ad-hoc WITHOUT the hardened-runtime entitlements, so mic/system
# capture fail at runtime (kAUStartIO). The hash is unique, so signing never aborts
# on a duplicated identity. (An explicit $YULU_CODESIGN_IDENTITY name is honored
# as-is: CI imports exactly one identity into an ephemeral keychain, so it is unique.)
if [[ -z "$IDENTITY" ]]; then
  IDENTITY="$(security find-identity -v -p codesigning 2>/dev/null \
    | awk '/Developer ID Application/ {print $2; exit}')"
fi
if [[ -z "$IDENTITY" ]]; then
  IDENTITY="$(security find-identity -v -p codesigning 2>/dev/null \
    | awk '/Apple Development|Mac Developer/ {print $2; exit}')"
fi
if [[ -z "$IDENTITY" ]]; then
  echo "⚠️ No code-signing identity found; falling back to ad-hoc signing." >&2
  echo "   Override with: YULU_CODESIGN_IDENTITY=\"Developer ID Application: ...\" $0" >&2
  IDENTITY="-"
fi

# Sign bottom-up with the hardened runtime, a secure timestamp, and the
# least-privilege entitlements. We do NOT use deep recursive signing (it only
# signs Mach-O files and re-signs nested code with the wrong flags), and we use
# a real secure timestamp (an unsigned/absent timestamp makes notarization fail).
#   1. inner Mach-O first ($APP_BIN), then 2. the bundle ($APP).
CAPTURE_ENTITLEMENTS="$SCRIPT_DIR/Yulu.app.entitlements"
SHELL_ENTITLEMENTS="$SCRIPT_DIR/YuluShell.app.entitlements"
NODE_ENTITLEMENTS="$SCRIPT_DIR/NodeRuntime.entitlements"
if [[ "$IDENTITY" == "-" ]]; then
  # Ad-hoc signatures have no Team ID, so hardened Node cannot otherwise load
  # the separately signed native addon during local builds and smoke tests.
  NODE_ENTITLEMENTS="$SCRIPT_DIR/NodeRuntimeAdHoc.entitlements"
fi
codesign --force --options runtime --timestamp \
  --sign "$IDENTITY" "$APP_KEYCHAIN_BIN"
codesign --force --options runtime --timestamp \
  --sign "$IDENTITY" "$APP_CALENDAR_BIN"
for native_helper in recorder_status meeting_prompt; do
  codesign --force --options runtime --timestamp \
    --sign "$IDENTITY" "$APP/Contents/MacOS/$native_helper"
done
if [[ -n "$DEVELOPMENT_HOST_NATIVE" ]]; then
  codesign --force --options runtime --timestamp \
    --sign "$IDENTITY" "$DEVELOPMENT_HOST_NATIVE"
fi
if [[ "$BUNDLE_APPLICATION_RUNTIME" == "1" ]]; then
  while IFS= read -r -d '' runtime_code; do
    if /usr/bin/file -b "$runtime_code" | grep -q 'Mach-O'; then
      if [[ "$runtime_code" == "$RES_DIR/runtime/bin/node" ]]; then
        codesign --force --options runtime --timestamp \
          --identifier node \
          --entitlements "$NODE_ENTITLEMENTS" --sign "$IDENTITY" "$runtime_code"
      else
        codesign --force --options runtime --timestamp --sign "$IDENTITY" "$runtime_code"
      fi
    fi
  done < <(find "$RES_DIR/runtime" "$RES_DIR/Host" -type f -print0)
  for nested_code in \
    "$SPARKLE_FRAMEWORK/Versions/Current/XPCServices/Downloader.xpc" \
    "$SPARKLE_FRAMEWORK/Versions/Current/XPCServices/Installer.xpc" \
    "$SPARKLE_FRAMEWORK/Versions/Current/Updater.app" \
    "$SPARKLE_FRAMEWORK/Versions/Current/Autoupdate"; do
    codesign --force --options runtime --timestamp \
      --preserve-metadata=identifier,entitlements \
      --sign "$IDENTITY" "$nested_code"
  done
  codesign --force --options runtime --timestamp \
    --preserve-metadata=identifier,entitlements \
    --sign "$IDENTITY" "$SPARKLE_FRAMEWORK"
fi
codesign --force --options runtime --timestamp \
  --entitlements "$CAPTURE_ENTITLEMENTS" --sign "$IDENTITY" "$APP_BIN"
codesign --force --options runtime --timestamp \
  --entitlements "$CAPTURE_ENTITLEMENTS" --sign "$IDENTITY" "$LEGACY_APP_BIN"
codesign --force --options runtime --timestamp \
  --entitlements "$CAPTURE_ENTITLEMENTS" --sign "$IDENTITY" "$CAPTURE_APP"
codesign --force --options runtime --timestamp \
  --entitlements "$SHELL_ENTITLEMENTS" --sign "$IDENTITY" "$SHELL_BIN"
if [[ "$BUNDLE_APPLICATION_RUNTIME" == "1" ]]; then
  bash "$REPO_DIR/packaging/scripts/verify_application_runtime.sh" --write-inventory "$APP"
fi
codesign --force --options runtime --timestamp \
  --entitlements "$SHELL_ENTITLEMENTS" --sign "$IDENTITY" "$APP"
codesign --verify --strict --verbose=2 "$APP"
if [[ "$BUNDLE_APPLICATION_RUNTIME" == "1" ]]; then
  bash "$REPO_DIR/packaging/scripts/verify_application_runtime.sh" "$APP"
fi
codesign --display --entitlements :- "$APP"

echo "✅ Built and signed Yulu.app"
echo "   release: $YULU_RELEASE_VERSION (bundle $YULU_BUNDLE_SHORT_VERSION, build $YULU_BUILD_NUMBER)"
echo "   identity: $IDENTITY"
codesign -dvvv "$APP" 2>&1 | grep -E 'Identifier|Authority|TeamIdentifier|CDHash|Signature|Version' || true
codesign --verify --deep --strict --verbose=2 "$APP"
