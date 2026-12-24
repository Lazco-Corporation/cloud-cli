#!/usr/bin/env bash
#
# Cross-compile lazco for one or more bun targets, archive each, and emit
# SHA256SUMS. Used by:
#   - `bun run build:binaries` (local, output in build/ which git ignores)
#   - .github/workflows/keychain.yml and release-npm.yml
#
# Every target embeds its own keychain module. `bun build --compile` does not
# follow the `createRequire` that `@napi-rs/keyring` uses, so each target is
# compiled from a staged copy of `src/` whose one literal
# `import("@napi-rs/keyring")` in `src/credentials/nativeKeyring.ts` names the
# target's native package instead. The build fails when the placeholder or the
# native package is missing, so no binary falls back to the file store in
# silence. Install every target's native package first:
#   bun install --frozen-lockfile --os='*' --cpu='*'
#
# Inputs (env):
#   VERSION   required. Used in archive filenames (lazco-v<VERSION>-<target>.{tar.gz,zip})
#   TARGETS   optional. Whitespace-separated bun --target values.
#             Defaults to all five release targets.
#   OUT_DIR   optional. Defaults to build/binaries.
#   MACOS_SIGNING_PEM_FILE   optional. A PEM file with the Developer ID Application
#             certificate and its private key. Signs the macOS binaries with it
#             instead of ad hoc. Needs rcodesign.
#   MACOS_NOTARY_KEY_FILE    optional. The App Store Connect API key as the JSON of
#             `rcodesign encode-app-store-connect-api-key`. Sends each signed
#             macOS binary to Apple's notary service and waits for its answer.
#   REQUIRE_MACOS_SIGNING    `true` makes a build without both files fail, as
#             release-npm.yml does.
#
# Output layout:
#   $OUT_DIR/<short-target>/lazco[.exe]            staged binary with LICENSE, README.md
#                                                  and THIRD_PARTY_NOTICES.txt
#   $OUT_DIR/lazco-v$VERSION-<short-target>.{tar.gz,zip}
#   $OUT_DIR/SHA256SUMS                            one line per archive

set -euo pipefail

: "${VERSION:?VERSION env var is required}"
TARGETS="${TARGETS:-bun-darwin-arm64 bun-darwin-x64 bun-linux-x64 bun-linux-arm64 bun-windows-x64}"
OUT_DIR="${OUT_DIR:-build/binaries}"

ROOT_DIR="$(pwd)"
STAGE_ROOT="$ROOT_DIR/build/stage"
PLACEHOLDER='import("@napi-rs/keyring")'
KEYRING_FILE="src/credentials/nativeKeyring.ts"

fail() {
  printf 'build-binaries: %s\n' "$1" >&2
  exit 1
}

# The @napi-rs/keyring package of a bun target, and its native file.
keyring_package() {
  case "$1" in
    bun-darwin-arm64) echo "keyring-darwin-arm64 keyring.darwin-arm64.node" ;;
    bun-darwin-x64) echo "keyring-darwin-x64 keyring.darwin-x64.node" ;;
    bun-linux-x64) echo "keyring-linux-x64-gnu keyring.linux-x64-gnu.node" ;;
    bun-linux-arm64) echo "keyring-linux-arm64-gnu keyring.linux-arm64-gnu.node" ;;
    bun-windows-x64) echo "keyring-win32-x64-msvc keyring.win32-x64-msvc.node" ;;
    *) return 1 ;;
  esac
}

# `bun build --compile` leaves the darwin-x64 binary with Bun's own signature,
# which no longer matches the file, and macOS then refuses it the keychain. So
# every macOS binary is signed again.
#
# A release is signed with Lazco's Developer ID. macOS then ties the user's
# "Always Allow" on a keychain entry to the team, so it survives an upgrade. An
# ad-hoc signature ties it to one build, and every other build asks again.
# Any other build gets an ad-hoc signature: rcodesign on Linux
# (scripts/install-rcodesign.sh), codesign on macOS. It gets the hardened
# runtime and the entitlements of a release too, so keychain.yml proves on every
# branch that the program runs under them.
MACOS_IDENTIFIER="tw.lazco.cli"
MACOS_ENTITLEMENTS="scripts/macos-entitlements.plist"
MACOS_SIGNING_PEM_FILE="${MACOS_SIGNING_PEM_FILE:-}"
MACOS_NOTARY_KEY_FILE="${MACOS_NOTARY_KEY_FILE:-}"
REQUIRE_MACOS_SIGNING="${REQUIRE_MACOS_SIGNING:-false}"

sign_tool() {
  if command -v rcodesign >/dev/null 2>&1; then
    echo rcodesign
  elif command -v codesign >/dev/null 2>&1; then
    echo codesign
  else
    return 1
  fi
}

# rcodesign_binary <binary> [rcodesign option...]
rcodesign_binary() {
  local binary="$1"
  shift
  rcodesign sign \
    --binary-identifier "$MACOS_IDENTIFIER" \
    --code-signature-flags runtime \
    --entitlements-xml-file "$MACOS_ENTITLEMENTS" \
    "$@" "$binary" >/dev/null
}

# sign_developer_id <binary> [rcodesign option...]
sign_developer_id() {
  rcodesign_binary "$@" --pem-file "$MACOS_SIGNING_PEM_FILE"
}

sign_adhoc() {
  case "$(sign_tool)" in
    rcodesign)
      # rcodesign's own verify is documented as unreliable, so keychain.yml
      # checks each macOS binary with Apple's codesign on a macOS runner.
      rcodesign_binary "$1"
      ;;
    codesign)
      codesign --force --sign - --identifier "$MACOS_IDENTIFIER" --options runtime \
        --entitlements "$MACOS_ENTITLEMENTS" "$1" 2>/dev/null && codesign --verify "$1"
      ;;
  esac
}

# Sends a signed binary to Apple and fails unless Apple accepts it. A bare
# executable cannot carry the ticket, so macOS looks it up online.
notarize() {
  local binary="$1" upload="$2" result=0
  rm -f "$upload"
  # Called with `|| fail`, which turns `set -e` off in here, so keep the result.
  { ( cd "$(dirname "$binary")" && zip -q "$upload" "$(basename "$binary")" ) &&
    rcodesign notary-submit --api-key-file "$MACOS_NOTARY_KEY_FILE" \
      --wait --max-wait-seconds 1200 "$upload"; } || result=1
  rm -f "$upload"
  return "$result"
}

# Check every target before building any, so one missing package fails the whole build.
for target in $TARGETS; do
  spec="$(keyring_package "$target")" || fail "no keychain package is known for $target"
  read -r package native_file <<<"$spec"
  [[ -f "node_modules/@napi-rs/$package/$native_file" ]] ||
    fail "node_modules/@napi-rs/$package/$native_file is missing, so $target would have no keychain. Run: bun install --frozen-lockfile --os='*' --cpu='*'"
done
if [[ "$TARGETS" == *bun-darwin-* ]]; then
  sign_tool >/dev/null ||
    fail "the macOS binaries need a signature: run on macOS, or install rcodesign with scripts/install-rcodesign.sh"
  if [[ "$REQUIRE_MACOS_SIGNING" == "true" ]]; then
    [[ -n "$MACOS_SIGNING_PEM_FILE" && -n "$MACOS_NOTARY_KEY_FILE" ]] ||
      fail "REQUIRE_MACOS_SIGNING is set, so MACOS_SIGNING_PEM_FILE and MACOS_NOTARY_KEY_FILE are required"
  fi
  for file in "$MACOS_SIGNING_PEM_FILE" "$MACOS_NOTARY_KEY_FILE"; do
    [[ -z "$file" || -s "$file" ]] || fail "$file is missing or empty"
  done
  [[ -z "$MACOS_NOTARY_KEY_FILE" || -n "$MACOS_SIGNING_PEM_FILE" ]] ||
    fail "Apple notarizes only a Developer ID signature: set MACOS_SIGNING_PEM_FILE too"
  [[ -z "$MACOS_SIGNING_PEM_FILE" ]] || command -v rcodesign >/dev/null 2>&1 ||
    fail "a Developer ID signature needs rcodesign: install it with scripts/install-rcodesign.sh"
fi
[[ "$(grep -cF "$PLACEHOLDER" "$KEYRING_FILE")" == "1" ]] ||
  fail "$KEYRING_FILE must hold exactly one $PLACEHOLDER"

mkdir -p "$OUT_DIR"
rm -f "$OUT_DIR"/sha-*.sum "$OUT_DIR/SHA256SUMS"

archive_one() {
  local target="$1"
  local short="${target#bun-}"
  local stage="$OUT_DIR/$short"
  local source_copy="$STAGE_ROOT/$short"
  local bin_name="lazco"
  local archive_ext="tar.gz"
  local package native_file

  read -r package native_file <<<"$(keyring_package "$target")"
  case "$target" in
    bun-windows-*) bin_name="lazco.exe"; archive_ext="zip" ;;
  esac

  local out_bin="$stage/$bin_name"
  local archive_name="lazco-v${VERSION}-${short}.${archive_ext}"
  local archive_path="$OUT_DIR/$archive_name"

  echo "==> $target (@napi-rs/$package, $native_file)"
  rm -rf "$stage" "$source_copy"
  mkdir -p "$stage" "$source_copy"

  # The copy sits below the repo root, so its imports still resolve in node_modules/.
  cp -R src "$source_copy/src"
  cp package.json "$source_copy/package.json"
  local rewritten="$source_copy/$KEYRING_FILE"
  sed "s|import(\"@napi-rs/keyring\")|import(\"@napi-rs/$package\")|" "$KEYRING_FILE" >"$rewritten"
  grep -qF "import(\"@napi-rs/$package\")" "$rewritten" ||
    fail "the keychain import of $target was not rewritten"

  bun build --compile --minify "--target=$target" "$source_copy/src/cli.ts" --outfile "$out_bin"
  case "$target" in
    bun-darwin-*)
      if [[ -n "$MACOS_SIGNING_PEM_FILE" ]]; then
        # The same program with another code hash, as the next version has. The
        # macOS job of release-npm.yml proves with it that an upgrade keeps the
        # keychain access. It is never published.
        mkdir -p "$OUT_DIR/upgrade-proof/$short"
        cp "$out_bin" "$OUT_DIR/upgrade-proof/$short/lazco"
        sign_developer_id "$OUT_DIR/upgrade-proof/$short/lazco" --runtime-version 14.0.0 ||
          fail "the Developer ID signature of the $target proof copy failed"
        sign_developer_id "$out_bin" || fail "the Developer ID signature of $target failed"
      else
        sign_adhoc "$out_bin" || fail "the ad-hoc signature of $target failed"
      fi
      if [[ -n "$MACOS_NOTARY_KEY_FILE" ]]; then
        notarize "$out_bin" "$ROOT_DIR/$OUT_DIR/notary-$short.zip" ||
          fail "Apple did not notarize $target"
      fi
      ;;
  esac

  cp LICENSE "$stage/LICENSE"
  if [[ -f README.md ]]; then
    cp README.md "$stage/README.md"
  fi
  bun scripts/third-party-notices.ts "@napi-rs/$package" >"$stage/THIRD_PARTY_NOTICES.txt"

  rm -f "$archive_path"
  case "$archive_ext" in
    tar.gz)
      tar -C "$stage" -czf "$archive_path" .
      ;;
    zip)
      ( cd "$stage" && zip -qr "$ROOT_DIR/$archive_path" . )
      ;;
  esac

  # Per-target sum file - merged into SHA256SUMS after all jobs finish.
  # Avoids racing concurrent appenders on a shared file.
  ( cd "$OUT_DIR" && shasum -a 256 "$archive_name" > "sha-${short}.sum" )

  echo "    -> $archive_path"
}

# Every target cross-compiles on one host, so the targets build concurrently.
declare -a _PIDS=()
for target in $TARGETS; do
  archive_one "$target" &
  _PIDS+=($!)
done

_FAILED=0
for pid in "${_PIDS[@]}"; do
  wait "$pid" || _FAILED=1
done
rm -rf "$STAGE_ROOT"
[[ "$_FAILED" == "0" ]] || fail "a target failed to build"

# Merge per-target sums in the original target order for stable output.
: > "$OUT_DIR/SHA256SUMS"
for target in $TARGETS; do
  short="${target#bun-}"
  sum_file="$OUT_DIR/sha-${short}.sum"
  [[ -f "$sum_file" ]] || fail "no checksum was written for $target"
  cat "$sum_file" >> "$OUT_DIR/SHA256SUMS"
done
rm -f "$OUT_DIR"/sha-*.sum

echo
echo "SHA256SUMS:"
cat "$OUT_DIR/SHA256SUMS"
