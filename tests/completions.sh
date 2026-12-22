#!/bin/sh
# Use the platform's native modern shell for the harness, not for the drivers.
if [ -z "${ENVCTL_COMPLETIONS_REEXEC-}" ]; then
	case $(uname -s) in
		Darwin) interpreter=/bin/zsh ;;
		*) interpreter=bash ;;
	esac
	exec env ENVCTL_COMPLETIONS_REEXEC=1 "$interpreter" "$0" "$@"
fi
unset ENVCTL_COMPLETIONS_REEXEC

if [ -n "${ZSH_VERSION-}" ]; then
	emulate ksh
else
	((BASH_VERSINFO[0] >= 4)) || {
		echo "completions.sh needs bash 4 or newer, this is ${BASH_VERSION}" >&2
		exit 2
	}
fi
# Asks each shell what it would offer, and the binary whether that is valid.
# Reading the generated scripts cannot catch an emitter that puts correct data
# in a place the shell applies too widely, which is the defect this exists for.
set -u

if [ -n "${ZSH_VERSION-}" ]; then
	read -rA shells <<<"${COMPLETIONS_SHELLS:-zsh fish}"
else
	read -ra shells <<<"${COMPLETIONS_SHELLS:-bash zsh fish}"
fi
((${#shells[@]})) || {
	echo 'COMPLETIONS_SHELLS is empty, so no shell would be checked' >&2
	exit 2
}

# The binary under test, from the first argument or ENVCTL.
bin=${1:-${ENVCTL:-}}
[[ -n ${bin} ]] || {
	echo 'usage: completions.sh <path-to-envctl>, or set ENVCTL' >&2
	exit 2
}
[[ ${bin} == /* || ${bin} == [A-Za-z]:* ]] || bin=${PWD}/${bin}
[[ -x ${bin} ]] || {
	echo "not executable: ${bin}" >&2
	exit 2
}
readonly bin

exec </dev/null

work=$(mktemp -d) || exit 2
trap 'rm -rf "${work}"' EXIT INT TERM

declare -i failed=0

fail() {
	printf '  FAIL  %s\n' "$*"
	failed+=1
}

# ---------------------------------------------------------------------------
# What exists, from the binary's own help
# ---------------------------------------------------------------------------

readonly help_out=${work}/help
"${bin}" --help >"${help_out}" 2>&1

awk '
	/^Commands:/ { in_cmd = 1; next }
	/^$/         { in_cmd = 0 }
	in_cmd && /^  [a-z]/ { print $1 }
' "${help_out}" >"${work}/commands"
command_names=()
while IFS= read -r command; do
	command_names+=("${command}")
done <"${work}/commands"

awk '
	/^Flags:/ { in_flag = 1; next }
	/^$/      { in_flag = 0 }
	in_flag && /^  --/ { print $1 }
' "${help_out}" >"${work}/flags"
flags=()
while IFS= read -r flag; do
	flags+=("${flag}")
done <"${work}/flags"

sed -n 's/^Aliases: //p' "${help_out}" >"${work}/aliasline"
tr ',' '\n' <"${work}/aliasline" >"${work}/aliassplit"
tr -d ' ' <"${work}/aliassplit" >"${work}/aliastrim"
sed 's/=/ /' <"${work}/aliastrim" >"${work}/aliases"
declare -A alias_of=()
alias_names=()
while read -r a c; do
	[[ -n ${a} ]] || continue
	alias_of[${a}]=${c}
	alias_names+=("${a}")
done <"${work}/aliases"

((${#command_names[@]} >= 5)) || {
	echo "could not read the command list from --help" >&2
	exit 2
}
((${#flags[@]} >= 5)) || {
	echo "could not read the flag list from --help" >&2
	exit 2
}

# ---------------------------------------------------------------------------
# The oracle: ask the parser itself
# ---------------------------------------------------------------------------

parser_accepts() {
	local out
	out=$("${bin}" "$1" "$2" 2>&1 >/dev/null)
	[[ ${out} != *"is only valid for"* ]]
}

# The parser names a flag's values when it rejects a bogus one, so ask it
# rather than reading them back out of anything generated.
declare -A flag_values=()
for f in "${flags[@]}"; do
	out=$("${bin}" get "${f}=__probe__" 2>&1 >/dev/null)
	[[ ${out} == *" takes "* && ${out} != *"takes no value"* ]] || continue
	flag_values[${f}]=$(sed -e 's/.* takes //' -e 's/, or / /' -e 's/ or / /' -e 's/,/ /g' <<<"${out}")
done
# Every command/flag pair is independent of the shell and probe context.
# Keep the parser as the oracle, but ask each question only once per suite.
declare -A valid_flags=() first_flag=()
for cmd in "${command_names[@]}"; do
	valid_flags[${cmd}]=$'\n'
	first_flag[${cmd}]=
	for f in "${flags[@]}"; do
		if parser_accepts "${cmd}" "${f}"; then
			valid_flags[${cmd}]+=${f}$'\n'
			[[ -n ${first_flag[${cmd}]} ]] || first_flag[${cmd}]=${f}
		fi
	done
done

# ---------------------------------------------------------------------------
# Drivers, one per shell
# ---------------------------------------------------------------------------

# All drivers take newline-delimited command lines on stdin and write one
# numbered result per probe. Bash and Fish can source the script just once.
bash_offers() {
	bash --norc --noprofile -c '
		# Read the entire plan before completion functions spawn subprocesses.
		# They must not inherit the input file or interfere with its offset.
		mapfile -t probes || exit 1
		exec </dev/null
		source "$1" >/dev/null || exit 1
		i=0
		for line in "${probes[@]}"; do
			((++i))
			COMP_LINE=$line
			COMP_POINT=${#COMP_LINE}
			read -ra COMP_WORDS <<<"$line"
			[[ $line == *" " ]] && COMP_WORDS+=("")
			COMP_CWORD=$(( ${#COMP_WORDS[@]} - 1 ))
			COMPREPLY=()
			_envctl >/dev/null
			printf "%s\n" ${COMPREPLY+"${COMPREPLY[@]}"} >"$2/bash.$i.raw" || exit 1
		done
	' _ "$1" "${work}"
}

fish_offers() {
	fish -c '
		source "$argv[1]"; or exit 1
		set -l i 0
		while read -l line
			set i (math $i + 1)
			complete -C "$line" | string replace -r "\t.*" "" >"$argv[2]/fish.$i.raw"
		end
		exit 0
	' "$1" "${work}"
}

zsh_normalize() {
	# The redrawn prompt line runs into the last candidate, so break it apart
	# before anything looks for a candidate as a whole word.
	sed -e $'s/\033\\[[0-9;]*[a-zA-Z]//g' -e $'s/\033[<>=]//g' -e $'s/\r//g' \
		-e 's/envctl /\
envctl /g' "$1"
}

# ---------------------------------------------------------------------------
# Checks
# ---------------------------------------------------------------------------

# A candidate set must contain every valid flag and no invalid one.
check_exact() {
	local shell=$1 context=$2 cmd=$3 got=$4 f
	got=$'\n'${got}$'\n'
	for f in "${flags[@]}"; do
		if [[ ${valid_flags[${cmd}]} == *$'\n'"${f}"$'\n'* ]]; then
			[[ ${got} == *$'\n'"${f}"$'\n'* ]] \
				|| fail "${shell}: [${context}] does not offer ${f}, which ${cmd} accepts"
		else
			[[ ${got} == *$'\n'"${f}"$'\n'* ]] \
				&& fail "${shell}: [${context}] offers ${f}, which ${cmd} rejects"
		fi
	done
}

# zsh renders a menu rather than a list, so assert the property that broke:
# nothing invalid appears, and something valid does.
check_rendered() {
	local shell=$1 context=$2 cmd=$3 got=$4 f seen=0
	for f in "${flags[@]}"; do
		if [[ ${valid_flags[${cmd}]} == *$'\n'"${f}"$'\n'* ]]; then
			grep -qw -- "${f}" <<<"${got}" && seen=1
		else
			grep -qw -- "${f}" <<<"${got}" \
				&& fail "${shell}: [${context}] offers ${f}, which ${cmd} rejects"
		fi
	done
	((seen)) || fail "${shell}: [${context}] offered none of ${cmd}'s flags"
}

# Keep the PTY bytes behind the first Zsh mismatch for diagnostics.
keep_first_fail() {
	((failed > $1)) || return 0
	[[ -e ${work}/zsh.firstfail ]] || cp "$2" "${work}/zsh.firstfail"
}

# Every value a flag enumerates must be offered after its "=", and nothing else.
check_values() {
	local shell=$1 context=$2 got=$3 flag=$4 spec=$5 v
	got=$'\n'${got}$'\n'
	for v in ${spec}; do
		[[ ${got} == *$'\n'"${v}"$'\n'* ]] \
			|| [[ ${got} == *$'\n'"${flag}=${v}"$'\n'* ]] \
			|| fail "${shell}: [${context}] does not offer ${v}"
	done
}

run_shell() {
	local shell=$1 script=${work}/script.$1 cmd first ctx got vflag v
	local -i before=${failed} pre=0
	command -v "${shell}" >/dev/null 2>&1 || {
		fail "${shell}: not installed, so nothing it offers was checked"
		return
	}
	"${bin}" completions "${shell}" >"${script}" || {
		fail "${shell}: generating the script failed"
		return
	}
	# Build the same probe plan for each shell.
	local -a contexts=() probe_commands=() values=()

	# Every command, plus each alias, which must offer what its command offers.
	local -a words=("${command_names[@]}" "${alias_names[@]}")
	local word
	for word in "${words[@]}"; do
		cmd=${alias_of[${word}]:-${word}}
		first=${first_flag[${cmd}]}

		for ctx in "envctl ${word} -" "envctl ${word} ${first} -"; do
			[[ -z ${first} && ${ctx} == *"${word}  -" ]] && continue
			contexts+=("${ctx}")
			probe_commands+=("${cmd}")
			values+=("")
		done
	done

	# A flag that enumerates values must offer them after its "=", in every
	# command that accepts it and before any command word.
	for cmd in "${command_names[@]}" ""; do
		for vflag in "${flags[@]}"; do
			[[ -n ${flag_values[${vflag}]:-} ]] || continue
			if [[ -n ${cmd} && ${valid_flags[${cmd}]} != *$'\n'"${vflag}"$'\n'* ]]; then
				continue
			fi
			ctx="envctl ${cmd:+${cmd} }${vflag}="
			contexts+=("${ctx}")
			probe_commands+=("${cmd}")
			values+=("${vflag}")
		done
	done

	printf '%s\n' "${contexts[@]}" >"${work}/${shell}.probes"
	local -a driver
	case ${shell} in
		bash) driver=(bash_offers "${script}") ;;
		fish) driver=(fish_offers "${script}") ;;
		zsh) driver=(zsh -f "$(dirname "$0")/zsh-completions.zsh" "${script}" "${work}") ;;
		*) fail "unknown shell ${shell}"; return ;;
	esac
	if ! "${driver[@]}" <"${work}/${shell}.probes" 2>"${work}/${shell}.err"; then
		fail "${shell}: completion driver failed"
		[[ ! -e ${work}/${shell}.raw ]] || od -c <"${work}/${shell}.raw"
		cat "${work}/${shell}.err"
		return
	fi
	local -i i
	local raw
	for ((i = 0; i < ${#contexts[@]}; i++)); do
		ctx=${contexts[i]}
		cmd=${probe_commands[i]}
		vflag=${values[i]}
		raw=${work}/${shell}.$((i + 1)).raw
		if [[ ! -f ${raw} ]]; then
			fail "${shell}: [${ctx}] missing probe result"
			continue
		fi
		pre=${failed}
		if [[ ${shell} == zsh ]]; then
			got=$(zsh_normalize "${raw}") || {
				fail "zsh: [${ctx}] missing terminal frame"
				continue
			}
			if [[ -z ${vflag} ]]; then
				check_rendered zsh "${ctx}" "${cmd}" "${got}"
			else
				for v in ${flag_values[${vflag}]}; do
					grep -qw -- "${v}" <<<"${got}" \
						|| fail "zsh: [${ctx}] does not offer ${v}"
				done
			fi
			keep_first_fail "${pre}" "${raw}"
		else
			got=$(<"${raw}")
			if [[ -z ${vflag} ]]; then
				check_exact "${shell}" "${ctx}" "${cmd}" "${got}"
			else
				check_values "${shell}" "${ctx}" "${got}" "${vflag}" "${flag_values[${vflag}]}"
			fi
		fi
	done

	# Keep the raw bytes from the first mismatch rather than a later probe.
	if [[ ${shell} == zsh ]] && ((failed > before)) && [[ -e ${work}/zsh.firstfail ]]; then
		printf '  --- pty output behind the first mismatch ---\n'
		od -c <"${work}/zsh.firstfail"
	fi
}

for shell in "${shells[@]}"; do
	run_shell "${shell}"
done

printf '\n'
if ((failed == 0)); then
	printf 'completions consistent with the parser (%s)\n' "${shells[*]}"
	exit 0
fi
printf '%d completion mismatches\n' "${failed}"
exit 1
