#!/bin/sh
# Gets the backend plugins of plugins.pin for one platform:
#
#   scripts/fetch-plugins.sh <os>/<arch> <out dir>
#
# For example linux/amd64 or darwin/arm64. It writes <out dir>/plugin-json and
# <out dir>/plugin-temporal.
#
# A version pin downloads <name>_<version>_<os>_<arch>.tar.gz from the
# release and stops when its SHA-256 is not the pinned one. A ref pin fetches
# the commit and builds it with Go (CGO off, a static binary).
#
# Settings:
#   PIN=<file>              another pin file (default: plugins.pin)
#   PLUGIN_URL_BASE=<url>   replaces https://github.com/<repo>/releases/download/v<version>
#                           (a test gives a file:// folder)
#   PLUGINS_RELEASE=1       refuse a ref pin (the release workflow sets it)
#   PLUGINS_ONLY=<name>     get only this plugin
set -eu

die() { echo "fetch-plugins: $*" >&2; exit 1; }

platform="${1:-}"
out="${2:-}"
[ -n "$platform" ] && [ -n "$out" ] || die "usage: fetch-plugins.sh <os>/<arch> <out dir>"
os="${platform%%/*}"
arch="${platform#*/}"
arch="${arch%%/*}"
case "$os" in linux|darwin) ;; *) die "the OS '$os' is not linux or darwin." ;; esac
case "$arch" in amd64|arm64) ;; *) die "the architecture '$arch' is not amd64 or arm64." ;; esac

root="$(cd "$(dirname "$0")/.." && pwd)"
pin="${PIN:-$root/plugins.pin}"
[ -f "$pin" ] || die "the pin file $pin does not exist."
mkdir -p "$out"
out="$(cd "$out" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

# The value of key $2 in section [$1] of the pin file, or nothing.
pin_value() {
  awk -v section="[$1]" -v key="$2" '
    { sub(/#.*/, ""); gsub(/[ \t\r]/, "") }
    /^\[.*\]$/ { inside = ($0 == section); next }
    inside && index($0, key "=") == 1 { print substr($0, length(key) + 2); exit }
  ' "$pin"
}

download() {
  url="$1"; dest="$2"
  case "$url" in
    file://*) cp "${url#file://}" "$dest" 2>/dev/null || return 1 ;;
    *)
      if command -v curl >/dev/null 2>&1; then curl -fsSL -o "$dest" "$url" || return 1
      else wget -q -O "$dest" "$url" || return 1; fi ;;
  esac
}

fetch_release() {
  name="$1"; repo="$2"; version="$3"
  want="$(pin_value "$name" "sha256.${os}_${arch}" | tr 'A-F' 'a-f')"
  [ -n "$want" ] || die "$name: the pin has no sha256.${os}_${arch} for $os/$arch."
  archive="${name}_${version}_${os}_${arch}.tar.gz"
  url="${PLUGIN_URL_BASE:-https://github.com/$repo/releases/download/v$version}/$archive"
  download "$url" "$work/$archive" || die "$name: cannot download $url for $os/$arch."
  got="$(sha256 "$work/$archive")"
  [ "$got" = "$want" ] || die "$name: the SHA-256 of $archive for $os/$arch is $got, not the pinned $want."
  mkdir -p "$work/$name"
  tar -xzf "$work/$archive" -C "$work/$name"
  binary="$(find "$work/$name" -type f -name "$name" | head -n 1)"
  [ -n "$binary" ] || die "$name: $archive has no file $name."
  cp "$binary" "$out/$name"
  chmod 755 "$out/$name"
  echo "fetch-plugins: $name $version for $os/$arch" >&2
}

build_ref() {
  name="$1"; repo="$2"; ref="$3"
  [ -z "${PLUGINS_RELEASE:-}" ] || die "$name: the pin is ref=$ref. A release needs version= and its checksums."
  command -v go >/dev/null 2>&1 || die "$name: go is not installed: it builds ref=$ref from source."
  command -v git >/dev/null 2>&1 || die "$name: git is not installed: it fetches ref=$ref."
  src="$work/$name-src"
  git init -q "$src"
  git -C "$src" fetch -q --depth 1 "https://github.com/$repo.git" "$ref" || die "$name: cannot fetch $ref from $repo."
  git -C "$src" checkout -q FETCH_HEAD
  short="$(printf %s "$ref" | cut -c1-7)"
  (cd "$src" && CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build -trimpath -ldflags "-s -w -X main.version=0.0.0-$short" -o "$out/$name" .) \
    || die "$name: the build of $ref for $os/$arch failed."
  echo "fetch-plugins: $name $ref (built) for $os/$arch" >&2
}

for name in plugin-json plugin-temporal; do
  if [ -n "${PLUGINS_ONLY:-}" ] && [ "$PLUGINS_ONLY" != "$name" ]; then continue; fi
  repo="$(pin_value "$name" repo)"
  [ -n "$repo" ] || die "$name: the pin has no [$name] section with repo=."
  version="$(pin_value "$name" version)"
  version="${version#v}"
  ref="$(pin_value "$name" ref)"
  if [ -n "$version" ]; then fetch_release "$name" "$repo" "$version"
  elif [ -n "$ref" ]; then build_ref "$name" "$repo" "$ref"
  else die "$name: the pin has no version= and no ref=."; fi
done
