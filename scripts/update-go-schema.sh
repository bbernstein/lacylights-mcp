#!/usr/bin/env bash
# Pin schema/lacylights-go.graphql to a lacylights-go release tag or commit.
#
# Usage: npm run schema:update -- <tag|40-char commit sha>
#
# Downloads internal/graphql/schema/schema.graphql from lacylights-go at the
# given tag or commit and writes two files:
#   schema/lacylights-go.graphql  a byte-for-byte copy of that file
#   schema/SOURCE                 where it came from (repo, path, tag, commit, sha256)
# An annotated tag is recorded as the commit it points to, not the tag object.
# Nothing is replaced until the download and hash have succeeded, so a typo or
# network error leaves the existing pin untouched. The two files are then moved
# into place one after the other (not as one step). If something stops the
# script between the two moves, the sha256 check in npm run validate:graphql
# reports the mismatch; run this script again to fix it.
#
# This copies only schema.graphql. lacylights-go's gqlgen.yml loads every
# internal/graphql/schema/*.graphql file, but today that folder holds just this
# one. If go ever splits its schema into more files, this script must download
# all of them.
#
# Optional environment variables (used by the offline tests only; a real pin
# always comes from bbernstein/lacylights-go):
#   GO_SCHEMA_REPO_URL  git URL passed to `git ls-remote`
#   GO_SCHEMA_RAW_BASE  base URL; the file is $GO_SCHEMA_RAW_BASE/<commit>/<path>
#   GO_SCHEMA_OUT_DIR   output folder (default: <repo root>/schema)
#
# Works with macOS bash 3.2 and BSD tools as well as GNU.
set -euo pipefail

REPO_SLUG="bbernstein/lacylights-go"
SCHEMA_PATH="internal/graphql/schema/schema.graphql"

# CDPATH= keeps cd quiet: with CDPATH set, cd prints the folder it found, and
# that text would end up in script_dir.
script_dir="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(dirname "$script_dir")"

GO_SCHEMA_REPO_URL="${GO_SCHEMA_REPO_URL:-https://github.com/${REPO_SLUG}.git}"
GO_SCHEMA_RAW_BASE="${GO_SCHEMA_RAW_BASE:-https://raw.githubusercontent.com/${REPO_SLUG}}"
GO_SCHEMA_OUT_DIR="${GO_SCHEMA_OUT_DIR:-${repo_root}/schema}"

usage() {
  echo "usage: npm run schema:update -- <tag|40-char commit sha>" >&2
  echo "  a tag may only contain letters, digits, '.', '_' and '-'" >&2
  exit 2
}

fail() {
  echo "$1" >&2
  exit 1
}

[ "$#" -eq 1 ] || usage
ref="$1"

sha_re='^[0-9a-f]{40}$'
sha256_re='^[0-9a-f]{64}$'
tag_re='^[A-Za-z0-9][A-Za-z0-9._-]*$'
hex_re='^[0-9A-Fa-f]+$'

# Git commit ids are lowercase; accept a full id typed in uppercase too.
if [[ "$ref" =~ $hex_re ]] && [ "${#ref}" -eq 40 ]; then
  ref="$(printf '%s' "$ref" | tr 'A-F' 'a-f')"
fi

if [[ "$ref" =~ $sha_re ]]; then
  commit="$ref"
  tag=""
elif [[ "$ref" =~ $tag_re ]]; then
  # git ls-remote treats its patterns as globs, so the charset check above
  # matters; lines are then picked by an exact match on the ref-name column.
  tag="$ref"
  if ! remote_refs="$(git ls-remote "$GO_SCHEMA_REPO_URL" "refs/tags/${tag}" "refs/tags/${tag}^{}")"; then
    fail "git ls-remote failed for ${GO_SCHEMA_REPO_URL}"
  fi
  # Prefer the peeled line (the commit an annotated tag points to).
  commit="$(printf '%s\n' "$remote_refs" | awk -v r="refs/tags/${tag}^{}" '$2 == r { print $1; exit }')"
  if [ -z "$commit" ]; then
    commit="$(printf '%s\n' "$remote_refs" | awk -v r="refs/tags/${tag}" '$2 == r { print $1; exit }')"
  fi
  if [ -z "$commit" ]; then
    # A short commit id looks like a tag name; say how to pin a commit.
    [[ "$tag" =~ $hex_re ]] && fail "unknown tag: ${tag} (to pin a commit, give its full 40-character id)"
    fail "unknown tag: ${tag}"
  fi
  [[ "$commit" =~ $sha_re ]] || fail "unexpected commit id for tag ${tag}: ${commit}"
else
  usage
fi

if command -v shasum >/dev/null 2>&1; then
  sha256_of() { shasum -a 256 "$1" | awk '{ print $1 }'; }
else
  sha256_of() { sha256sum "$1" | awk '{ print $1 }'; }
fi

mkdir -p "$GO_SCHEMA_OUT_DIR"
schema_tmp=""
source_tmp=""
cleanup() {
  if [ -n "$schema_tmp" ]; then rm -f "$schema_tmp"; fi
  if [ -n "$source_tmp" ]; then rm -f "$source_tmp"; fi
}
trap cleanup EXIT

schema_tmp="$(mktemp "${GO_SCHEMA_OUT_DIR}/.lacylights-go.graphql.XXXXXX")"
source_tmp="$(mktemp "${GO_SCHEMA_OUT_DIR}/.SOURCE.XXXXXX")"

url="${GO_SCHEMA_RAW_BASE}/${commit}/${SCHEMA_PATH}"
if ! curl -fsSL "$url" -o "$schema_tmp"; then
  fail "download failed: ${url}"
fi
[ -s "$schema_tmp" ] || fail "downloaded schema is empty: ${url}"

sha256="$(sha256_of "$schema_tmp")"
[[ "$sha256" =~ $sha256_re ]] || fail "could not compute sha256 of the downloaded schema"

# SOURCE always names the real go repo, even when the URL overrides are set.
# They exist only for the offline tests; pinning from a fork is not supported.
printf 'repo=%s\npath=%s\ntag=%s\ncommit=%s\nsha256=%s\n' \
  "$REPO_SLUG" "$SCHEMA_PATH" "$tag" "$commit" "$sha256" >"$source_tmp"

# mktemp creates files readable only by the owner; use normal file modes.
chmod 644 "$schema_tmp" "$source_tmp"
mv -f "$schema_tmp" "${GO_SCHEMA_OUT_DIR}/lacylights-go.graphql"
schema_tmp=""
mv -f "$source_tmp" "${GO_SCHEMA_OUT_DIR}/SOURCE"
source_tmp=""

echo "Pinned schema to ${tag:-$commit} (${commit}) sha256 ${sha256}"
