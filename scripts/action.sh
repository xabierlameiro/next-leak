#!/usr/bin/env bash
# The GitHub Action's one step: run next-leak, put its Markdown in the job
# summary and in a pull request comment, and exit with next-leak's own code.
set -uo pipefail

action_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
summary="${RUNNER_TEMP:-/tmp}/next-leak-summary.md"
run_json="${RUNNER_TEMP:-/tmp}/next-leak-run.json"
base_dir="${NEXT_LEAK_BASE_DIR:-${RUNNER_TEMP:-/tmp}/next-leak-base}"
marker="<!-- next-leak -->"

# The files a pull request changes, one per line; the base is fetched when the
# checkout does not have it. Fails, so that nothing is scanned, when git cannot say.
changed_files() {
  local sha
  for sha in "$1" "$2"; do
    [ -n "$sha" ] || return 1
    git cat-file -e "$sha^{commit}" 2> /dev/null || git fetch --no-tags --depth=1 origin "$sha" > /dev/null 2>&1 || return 1
  done
  git -c core.quotePath=false diff --name-only "$1" "$2"
}
rm -f "$summary" "$run_json"

if [ -n "${NEXT_LEAK_COMMAND:-}" ]; then
  # shellcheck disable=SC2206 # a command line, split on purpose
  command=($NEXT_LEAK_COMMAND)
else
  version="${NEXT_LEAK_VERSION:-}"
  if [ -z "$version" ]; then
    version="$(node -p "require('$action_dir/package.json').version")"
  fi
  command=(npx --yes "next-leak@$version")
fi

# run.json goes to a file, for the next run to compare with; the log gets the
# progress as it happens and the summary at the end.
options=(--markdown "$summary" --json)
if [ -f "$base_dir/run.json" ] && [ "${NEXT_LEAK_SAVE_BASE:-false}" != "true" ]; then
  options+=(--compare "$base_dir/run.json")
  # A pull request answers for what it made worse, not for what the base has.
  if [ -n "${NEXT_LEAK_FAIL_ON:-}" ] && [ "${NEXT_LEAK_ONLY_REGRESSIONS:-true}" = "true" ]; then
    options+=(--only-regressions)
  fi
fi
if [ -n "${NEXT_LEAK_FAIL_ON:-}" ]; then
  options+=(--fail-on "$NEXT_LEAK_FAIL_ON")
fi
if [ -n "${NEXT_LEAK_BUDGET:-}" ]; then
  options+=(--budget "$NEXT_LEAK_BUDGET")
fi
# shellcheck disable=SC2206 # extra options, split on purpose
extra=(${NEXT_LEAK_ARGS:-})
# The base run vouches for the runner: a harness that cannot see a planted
# leak there makes every "stable" compared against it worthless. Once per push
# to the default branch, so pull requests do not pay for it.
if [ "${NEXT_LEAK_SELF_CHECK:-true}" = "true" ] && [ "${NEXT_LEAK_SAVE_BASE:-false}" = "true" ] &&
  [[ " ${extra[*]} " != *" --self-check "* ]]; then
  options+=(--self-check)
fi

"${command[@]}" "${NEXT_LEAK_APP_DIR:-.}" "${options[@]}" "${extra[@]}" > "$run_json"
code=$?

# `scan`: a static read of the files the pull request changes. It never starts
# the app and never changes a verdict. Its only effect on the exit code: a
# non-zero code of the measured run is kept, and a scan whose scan-fail-on
# matched turns a 0 into 2.
scan_md="${RUNNER_TEMP:-/tmp}/next-leak-scan.md"
rm -f "$scan_md"
scan_code=0
case "${GITHUB_EVENT_NAME:-}" in
  pull_request | pull_request_target) scan_event=true ;;
  *) scan_event=false ;;
esac
if [ "${NEXT_LEAK_SCAN:-false}" = "true" ] && [ "$scan_event" = "true" ]; then
  changed_list="${RUNNER_TEMP:-/tmp}/next-leak-changed.txt"
  if changed_files "${NEXT_LEAK_BASE_SHA:-}" "${NEXT_LEAK_HEAD_SHA:-}" > "$changed_list" && [ -s "$changed_list" ]; then
    scan_options=(--json --changed "$changed_list" --markdown "$scan_md")
    if [ -n "${NEXT_LEAK_SCAN_FAIL_ON:-}" ]; then
      scan_options+=(--fail-on "$NEXT_LEAK_SCAN_FAIL_ON")
    fi
    "${command[@]}" scan "${NEXT_LEAK_APP_DIR:-.}" "${scan_options[@]}" > "${RUNNER_TEMP:-/tmp}/next-leak-scan.json"
    scan_code=$?
    if [ "$scan_code" -ne 0 ] && [ "$scan_code" -ne 2 ]; then
      echo "::warning::next-leak scan could not run (exit $scan_code); the pull request was not scanned"
      scan_code=0
    fi
  fi
fi
if [ "$code" -eq 0 ] && [ "$scan_code" -eq 2 ]; then
  code=2
fi

# The full report: the page with every curve and finding, kept as an artifact.
report=""
if [ -s "$run_json" ]; then
  report="$(node -e 'try { process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).bundle.htmlReport) } catch {}' "$run_json")"
fi

save_base=false
if [ "${NEXT_LEAK_SAVE_BASE:-false}" = "true" ] && [ -s "$run_json" ] && [ -f "$summary" ]; then
  mkdir -p "$base_dir"
  cp "$run_json" "$base_dir/run.json"
  save_base=true
fi

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  {
    echo "exit-code=$code"
    echo "summary=$summary"
    echo "save-base=$save_base"
    echo "report=$report"
  } >> "$GITHUB_OUTPUT"
fi

if [ ! -f "$summary" ] && [ ! -s "$scan_md" ]; then
  exit "$code"
fi

# The measured result first, the static scan after it, each only when present.
# A pull request from a fork gets the scan in the job summary alone, as the
# measured run does when its token cannot comment.
parts=()
[ -f "$summary" ] && parts+=("$summary")
[ -s "$scan_md" ] && parts+=("$scan_md")
for part in "${parts[@]}"; do
  cat "$part"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    cat "$part" >> "$GITHUB_STEP_SUMMARY"
  fi
done
comment_parts=()
[ -f "$summary" ] && comment_parts+=("$summary")
if [ -s "$scan_md" ] && [ "${NEXT_LEAK_FORK:-false}" != "true" ]; then
  comment_parts+=("$scan_md")
fi
comment_text=""
for part in "${comment_parts[@]}"; do
  comment_text="$(printf '%s%s' "${comment_text:+$comment_text$'\n\n'}" "$(cat "$part")")"
done

# One comment per pull request, rewritten on every run. A token that cannot
# write (a pull request from a fork) is not a reason to fail the measurement.
if [ "${NEXT_LEAK_COMMENT:-true}" = "true" ] && [ -n "${NEXT_LEAK_PR:-}" ] && [ -n "${GITHUB_REPOSITORY:-}" ] && [ -n "$comment_text" ]; then
  body="$(printf '%s\n\n%s' "$marker" "$comment_text")"
  if [ -f "$summary" ] && [ -n "$report" ] && [ -n "${NEXT_LEAK_REPORT_ARTIFACT:-}" ] && [ -n "${GITHUB_RUN_ID:-}" ]; then
    run_url="${GITHUB_SERVER_URL:-https://github.com}/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID"
    body="$(printf '%s\n\n%s' "$body" "Full report: \`report.html\` in the \`$NEXT_LEAK_REPORT_ARTIFACT\` artifact of [this run]($run_url).")"
  fi
  existing="$(gh api "repos/$GITHUB_REPOSITORY/issues/$NEXT_LEAK_PR/comments" --paginate \
    --jq "[.[] | select(.body | startswith(\"$marker\"))][0].id // empty" 2>/dev/null | head -n 1)"
  if [ -n "$existing" ]; then
    gh api -X PATCH "repos/$GITHUB_REPOSITORY/issues/comments/$existing" -f body="$body" > /dev/null \
      || echo "::warning::next-leak could not update its pull request comment"
  else
    gh api "repos/$GITHUB_REPOSITORY/issues/$NEXT_LEAK_PR/comments" -f body="$body" > /dev/null \
      || echo "::warning::next-leak could not comment on the pull request (the token needs pull-requests: write)"
  fi
fi

exit "$code"
