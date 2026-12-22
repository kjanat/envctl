#!/usr/bin/env bash
# Run independent suites against the same immutable binary. Each owns its
# temporary files; replay complete logs in suite order and preserve failures.
set -u
root=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
suites=(run roundtrip completions)
if [[ ${ENVCTL_TEST_JOBS:-4} == 1 ]]; then
	for suite in "${suites[@]}"; do
		"${root}/${suite}.sh" "$@" || exit $?
	done
	exit 0
fi

work=$(mktemp -d) || exit 2
pids=()
cleanup() {
	local pid
	for pid in ${pids[@]+"${pids[@]}"}; do
		kill "${pid}" 2>/dev/null || true
		wait "${pid}" 2>/dev/null || true
	done
	rm -rf "${work}"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
for suite in "${suites[@]}"; do
	"${root}/${suite}.sh" "$@" >"${work}/${suite}.log" 2>&1 &
	pids+=("$!")
done

status=0
for ((i = 0; i < ${#suites[@]}; i++)); do
	rc=0
	wait "${pids[i]}" || rc=$?
	unset 'pids[i]'
	cat "${work}/${suites[i]}.log" || exit 2
	if ((rc != 0)); then
		printf '%s suite failed (status %d)\n' "${suites[i]}" "${rc}" >&2
		status=1
	fi
done
exit "${status}"
