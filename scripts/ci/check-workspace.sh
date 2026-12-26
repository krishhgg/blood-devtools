#!/usr/bin/env bash
set -euo pipefail

CI_TMP_DIR=""

cleanup() {
  if [ -n "${CI_TMP_DIR}" ] && [ -d "${CI_TMP_DIR}" ]; then
    rm -rf -- "${CI_TMP_DIR}"
  fi
}

trap cleanup EXIT

usage() {
  cat <<'EOF'
usage: scripts/ci/check-workspace.sh [all|lock|check|test|lint] [--db DIR]

Runs the Blood DevTools workspace verification gate:
  lock   Verifies package.lock with zero drift (fails if package.lock is missing while any
         workspace package.blood declares non-empty deps or test_deps).
  check  Runs `blood check --json`, verifies `bdev.contract`, `bdev.app`, and every
         `pkg/*/package.blood` and `apps/*/package.blood` manifest are discovered by the
         workspace, and asserts zero diagnostics.
  test   Runs `BLOOD_NO_VERDICT_CACHE=1 blood test --json` and asserts uncached execution
         (`ok=true`, `exit_code=0`, `executed > 0`, `cached=0`, `failed=0`, `refused=0`).
  lint   Runs `blood lint --json` and asserts zero findings.
  all    Runs lock, check, test, and lint in sequence (default).
EOF
}

die() {
  printf 'ci-check: error: %s\n' "$*" >&2
  exit 1
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "required command not found in PATH: $1"
}

# Parse a root-level string field (e.g. `name: "..."` or `toolchain: "..."`) at brace depth 1,
# ignoring `//` line comments and nested blocks such as `Dep { name: "..." }`.
parse_manifest_string_field() {
  local manifest="$1"
  local key="$2"
  awk -v target_key="$key" '
    BEGIN { depth=0; count=0; val=""; bad=0; state=0; buf="" }
    function flush_ident(id) {
      if (depth == 1) {
        if (state == 2) { count++; bad = 1; state = 0; return }
        if (id == target_key) state = 1
        else state = 0
      }
    }
    {
      line = $0
      n = length(line)
      i = 1
      while (i <= n) {
        c = substr(line, i, 1)
        nxt = (i < n) ? substr(line, i + 1, 1) : ""
        if (c == "/" && nxt == "/") {
          if (buf != "") { flush_ident(buf); buf = "" }
          break
        }
        if (c == "\"") {
          if (buf != "") { flush_ident(buf); buf = "" }
          i++
          s = ""
          closed = 0
          while (i <= n) {
            sc = substr(line, i, 1)
            if (sc == "\\" && i < n) {
              s = s substr(line, i + 1, 1)
              i += 2
              continue
            }
            if (sc == "\"") { closed = 1; i++; break }
            s = s sc
            i++
          }
          if (!closed) { bad = 1; exit }
          if (depth == 1 && state == 2) {
            count++
            val = s
            state = 0
          } else if (depth == 1) {
            state = 0
          }
          continue
        }
        if (c ~ /[A-Za-z0-9_]/) {
          buf = buf c
          i++
          continue
        }
        if (buf != "") { flush_ident(buf); buf = "" }
        if (c == "{") {
          if (depth == 1 && state == 2) { count++; bad = 1; state = 0 }
          depth++
          if (depth != 1) state = 0
        } else if (c == "}") {
          if (depth == 1 && state == 2) { count++; bad = 1; state = 0 }
          depth--
          if (depth < 0) { bad = 1; exit }
          state = 0
        } else if (c == ":") {
          if (depth == 1 && state == 1) state = 2
          else if (depth == 1) state = 0
        } else if (c ~ /[ \t\r\n]/) {
          # whitespace allowed around key and colon
        } else {
          if (depth == 1 && state == 2) { count++; bad = 1; state = 0 }
          else if (depth == 1) state = 0
        }
        i++
      }
      if (buf != "") { flush_ident(buf); buf = "" }
    }
    END {
      if (count > 1) { print "DUP"; exit }
      if (bad || depth != 0) { print "BAD"; exit }
      if (count == 1) print "OK:" val
      else print "NONE"
    }
  ' "$manifest"
}

# Detect whether a package manifest declares a non-empty root-level `deps: [...]`
# or `test_deps: [...]` list at brace depth 1, ignoring `//` comments and string literals.
manifest_has_nonempty_deps() {
  local manifest="$1"
  awk '
    BEGIN { depth=0; state=0; bdepth=0; nonempty=0; bad=0; buf="" }
    function flush_ident(id) {
      if (bdepth > 0) {
        nonempty = 1
        return
      }
      if (depth == 1) {
        if (id == "deps" || id == "test_deps") state = 1
        else state = 0
      }
    }
    {
      line = $0
      n = length(line)
      i = 1
      while (i <= n) {
        c = substr(line, i, 1)
        nxt = (i < n) ? substr(line, i + 1, 1) : ""
        if (c == "/" && nxt == "/") {
          if (buf != "") { flush_ident(buf); buf = "" }
          break
        }
        if (c == "\"") {
          if (buf != "") { flush_ident(buf); buf = "" }
          if (bdepth > 0) nonempty = 1
          i++
          closed = 0
          while (i <= n) {
            sc = substr(line, i, 1)
            if (sc == "\\" && i < n) { i += 2; continue }
            if (sc == "\"") { closed = 1; i++; break }
            i++
          }
          if (!closed) { bad = 1; exit }
          if (depth == 1 && bdepth == 0) state = 0
          continue
        }
        if (c ~ /[A-Za-z0-9_]/) {
          buf = buf c
          i++
          continue
        }
        if (buf != "") { flush_ident(buf); buf = "" }
        if (bdepth > 0) {
          if (c == "[") {
            nonempty = 1
            bdepth++
          } else if (c == "]") {
            bdepth--
            if (bdepth == 0) state = 0
          } else if (c == "{") {
            nonempty = 1
            depth++
          } else if (c == "}") {
            nonempty = 1
            depth--
            if (depth < 0) { bad = 1; exit }
          } else if (c !~ /[ \t\r\n]/) {
            nonempty = 1
          }
        } else {
          if (c == "{") {
            depth++
            state = 0
          } else if (c == "}") {
            depth--
            if (depth < 0) { bad = 1; exit }
            state = 0
          } else if (c == ":") {
            if (depth == 1 && state == 1) state = 2
            else if (depth == 1) state = 0
          } else if (c == "[") {
            if (depth == 1 && state == 2) {
              bdepth = 1
              state = 3
            } else if (depth == 1) {
              state = 0
            }
          } else if (c !~ /[ \t\r\n]/) {
            if (depth == 1) state = 0
          }
        }
        i++
      }
      if (buf != "") { flush_ident(buf); buf = "" }
    }
    END {
      if (bad || depth != 0 || bdepth != 0) { print "BAD"; exit }
      if (nonempty) print "YES"
      else print "NO"
    }
  ' "$manifest"
}

check_toolchain() {
  [ -f workspace.blood ] || die "workspace.blood not found in $(pwd)"
  local parsed expected actual
  parsed="$(parse_manifest_string_field workspace.blood toolchain)"
  case "$parsed" in
    OK:*) expected="${parsed#OK:}" ;;
    DUP) die "duplicate toolchain pin in workspace.blood" ;;
    BAD) die "malformed toolchain pin in workspace.blood" ;;
    NONE) die "missing toolchain pin in workspace.blood" ;;
    *) die "unexpected parser output for workspace.blood toolchain: $parsed" ;;
  esac
  [ -n "$expected" ] || die "empty toolchain pin in workspace.blood"

  actual="$(blood --version)"
  case "$actual" in
    *"$expected"*) ;;
    *) die "blood --version ('$actual') does not match workspace.blood toolchain '$expected'" ;;
  esac
  printf 'toolchain: ok (%s)\n' "$actual"
}

run_lock() {
  if [ ! -f package.lock ]; then
    local manifests=()
    local manifest has_deps
    shopt -s nullglob
    manifests=(pkg/*/package.blood apps/*/package.blood)
    shopt -u nullglob

    for manifest in "${manifests[@]+${manifests[@]}}"; do
      has_deps="$(manifest_has_nonempty_deps "$manifest")"
      case "$has_deps" in
        YES)
          die "package.lock is missing, but $manifest declares non-empty deps (run 'blood pkg lock' and commit package.lock)"
          ;;
        NO) ;;
        BAD)
          die "malformed dependency declaration in $manifest"
          ;;
        *)
          die "unexpected parser output while checking deps in $manifest: $has_deps"
          ;;
      esac
    done

    printf 'lock: skipped (no package.lock present and no workspace package declares deps)\n'
    return 0
  fi

  printf 'lock: verifying package.lock with blood pkg fetch\n'
  blood pkg fetch
  blood pkg fetch --frozen

  if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    if git ls-files --error-unmatch package.lock >/dev/null 2>&1; then
      git diff --exit-code -- package.lock || die "package.lock has uncommitted drift after blood pkg fetch"
    fi
  fi
  printf 'lock: ok (package.lock verified with no drift)\n'
}

run_check() {
  local db_dir="$1"
  local tmp_dir="$2"
  local check_out="$tmp_dir/check.json"
  local check_err="$tmp_dir/check.err"
  local rc=0

  local pkg_manifests=()
  local app_manifests=()
  local manifests=()
  shopt -s nullglob
  pkg_manifests=(pkg/*/package.blood)
  app_manifests=(apps/*/package.blood)
  manifests=("${pkg_manifests[@]+${pkg_manifests[@]}}" "${app_manifests[@]+${app_manifests[@]}}")
  shopt -u nullglob

  if [ "${#pkg_manifests[@]}" -eq 0 ]; then
    die "no pkg/*/package.blood manifests found in workspace"
  fi
  if [ "${#app_manifests[@]}" -eq 0 ]; then
    die "no apps/*/package.blood manifests found in workspace"
  fi

  local expected_names=()
  local expected_manifests=()
  local manifest parsed pkg_name existing i
  for manifest in "${manifests[@]}"; do
    parsed="$(parse_manifest_string_field "$manifest" name)"
    case "$parsed" in
      OK:*) pkg_name="${parsed#OK:}" ;;
      DUP) die "duplicate package name in $manifest" ;;
      BAD) die "malformed package name in $manifest" ;;
      NONE) die "missing package name in $manifest" ;;
      *) die "unexpected parser output for $manifest: $parsed" ;;
    esac
    [ -n "$pkg_name" ] || die "empty package name in $manifest"

    for existing in "${expected_names[@]+${expected_names[@]}}"; do
      if [ "$existing" = "$pkg_name" ]; then
        die "duplicate workspace package name '$pkg_name' (found again in $manifest)"
      fi
    done

    expected_names+=("$pkg_name")
    expected_manifests+=("$manifest")
  done

  blood check --json --db "$db_dir" >"$check_out" 2>"$check_err" || rc=$?
  if [ -s "$check_err" ]; then
    cat "$check_err" >&2
  fi

  if ! jq -e . "$check_out" >/dev/null 2>&1; then
    cat "$check_out" >&2 || true
    die "blood check --json did not emit valid JSON (exit=$rc)"
  fi

  if [ "$rc" -ne 0 ] || ! jq -e '.ok == true and ((.diagnostics // []) | length) == 0' "$check_out" >/dev/null; then
    jq -r 'if (.message // "") != "" then .message else empty end' "$check_out" >&2 || true
    jq -r '(.diagnostics // [])[] | if type == "string" then . else tojson end' "$check_out" >&2 || true
    die "blood check failed (exit=$rc)"
  fi

  if ! jq -e --arg pkg "bdev.contract" '(.packages // []) | index($pkg) != null' "$check_out" >/dev/null; then
    die "required workspace package 'bdev.contract' was not discovered by blood check"
  fi
  if ! jq -e --arg pkg "bdev.app" '(.packages // []) | index($pkg) != null' "$check_out" >/dev/null; then
    die "required workspace application 'bdev.app' was not discovered by blood check"
  fi

  local missing=0
  for ((i = 0; i < ${#expected_names[@]}; i++)); do
    pkg_name="${expected_names[$i]}"
    manifest="${expected_manifests[$i]}"
    if ! jq -e --arg pkg "$pkg_name" '(.packages // []) | index($pkg) != null' "$check_out" >/dev/null; then
      printf 'ci-check: error: package %s (%s) was not discovered by blood check\n' "$pkg_name" "$manifest" >&2
      missing=1
    fi
  done

  if [ "$missing" -ne 0 ]; then
    local discovered_list
    discovered_list="$(jq -r '(.packages // []) | join(", ")' "$check_out")"
    die "workspace package discovery incomplete; blood check discovered: [${discovered_list}]"
  fi

  local discovered_summary
  discovered_summary="$(jq -r '(.packages // []) | join(", ")' "$check_out")"
  printf 'check: ok (expected_manifests=%d pkg=%d apps=%d discovered=[%s])\n' "${#expected_names[@]}" "${#pkg_manifests[@]}" "${#app_manifests[@]}" "$discovered_summary"
}

run_test() {
  local db_dir="$1"
  local tmp_dir="$2"
  local test_out="$tmp_dir/test.json"
  local test_err="$tmp_dir/test.err"
  local rc=0

  BLOOD_NO_VERDICT_CACHE=1 blood test --json --db "$db_dir" >"$test_out" 2>"$test_err" || rc=$?
  if [ -s "$test_err" ]; then
    cat "$test_err" >&2
  fi

  if ! jq -e . "$test_out" >/dev/null 2>&1; then
    cat "$test_out" >&2 || true
    die "blood test --json did not emit valid JSON (exit=$rc)"
  fi

  local summary
  summary="$(jq -r '"ok=\(.ok) exit_code=\(.exit_code) picked=\(.picked) executed=\(.executed) cached=\(.cached) passed=\(.passed) failed=\(.failed) skipped=\(.skipped) refused=\(.refused)"' "$test_out")"

  if [ "$rc" -ne 0 ] || ! jq -e '
    .ok == true
    and .exit_code == 0
    and (.executed | type == "number" and . > 0)
    and .cached == 0
    and .failed == 0
    and .refused == 0
  ' "$test_out" >/dev/null; then
    jq -r 'if (.message // "") != "" then .message else empty end' "$test_out" >&2 || true
    jq -r '(.refusals // [])[] | "REFUSED: \(.name): \(.why)"' "$test_out" >&2 || true
    jq -r '
      (.choices // [])[]
      | select(.observation != null and .observation.stop != "Complete")
      | "FAILED: \(.name) (stop=\(.observation.stop))\n\(.observation.detail)\(if (.observation.stdout // "") != "" then "\nstdout:\n\(.observation.stdout)" else "" end)\(if (.observation.stderr // "") != "" then "\nstderr:\n\(.observation.stderr)" else "" end)\(if (.observation.rerun // "") != "" then "\nrerun: \(.observation.rerun)" else "" end)"
    ' "$test_out" >&2 || true
    die "uncached blood test gate failed (exit=$rc $summary)"
  fi

  printf 'test: ok (%s)\n' "$summary"
}

run_lint() {
  local db_dir="$1"
  local tmp_dir="$2"
  local lint_out="$tmp_dir/lint.json"
  local lint_err="$tmp_dir/lint.err"
  local rc=0

  blood lint --json --db "$db_dir" >"$lint_out" 2>"$lint_err" || rc=$?
  if [ -s "$lint_err" ]; then
    cat "$lint_err" >&2
  fi

  if ! jq -e . "$lint_out" >/dev/null 2>&1; then
    cat "$lint_out" >&2 || true
    die "blood lint --json did not emit valid JSON (exit=$rc)"
  fi

  if [ "$rc" -ne 0 ] || ! jq -e '.count == 0 and ((.findings // []) | length) == 0' "$lint_out" >/dev/null; then
    jq -r 'if (.message // "") != "" then .message else empty end' "$lint_out" >&2 || true
    jq -r '
      (.findings // [])[]
      | "[\(.severity)/\(.rule)] \(.span.file // "?"):\(.span.line // "?"): \(.message)"
    ' "$lint_out" >&2 || true
    die "blood lint failed (exit=$rc count=$(jq -r '.count' "$lint_out"))"
  fi

  printf 'lint: ok (0 findings)\n'
}

main() {
  local mode="all"
  local db_dir="${BLOOD_CI_DB:-}"

  while [ $# -gt 0 ]; do
    case "$1" in
      all|lock|check|test|lint)
        mode="$1"
        shift
        ;;
      --db)
        [ $# -ge 2 ] || die "--db requires a directory path"
        db_dir="$2"
        shift 2
        ;;
      --db=*)
        db_dir="${1#--db=}"
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        die "unknown argument: $1"
        ;;
    esac
  done

  require_cmd blood
  require_cmd awk
  require_cmd jq

  CI_TMP_DIR="$(mktemp -d)"
  if [ -z "$db_dir" ]; then
    db_dir="$CI_TMP_DIR/blood-ci.db"
  fi

  case "$mode" in
    lock)
      check_toolchain
      run_lock
      ;;
    check)
      check_toolchain
      run_check "$db_dir" "$CI_TMP_DIR"
      ;;
    test)
      check_toolchain
      run_test "$db_dir" "$CI_TMP_DIR"
      ;;
    lint)
      check_toolchain
      run_lint "$db_dir" "$CI_TMP_DIR"
      ;;
    all)
      check_toolchain
      run_lock
      run_check "$db_dir" "$CI_TMP_DIR"
      run_test "$db_dir" "$CI_TMP_DIR"
      run_lint "$db_dir" "$CI_TMP_DIR"
      ;;
  esac
}

main "$@"
