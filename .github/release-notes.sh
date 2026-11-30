#!/usr/bin/env bash
# Prints the message body of release tag $1 as the Markdown of its GitHub
# release. Tag messages wrap at 72 columns and GitHub shows every line break,
# so each paragraph and list item is joined onto one line. Code blocks,
# headings, tables and quotes keep their lines.
set -euo pipefail
tag="$1"
body="$(git tag -l --format='%(contents:body)' "${tag}")"
[[ -n "${body}" ]] || {
	echo "tag ${tag} carries no message body to release with" >&2
	exit 1
}
printf '%s\n' "${body}" | awk '
	function flush() { if (text != "") print text; text = "" }
	/^```/ { flush(); print; code = !code; next }
	code { print; next }
	/^[[:space:]]*$/ { flush(); print; next }
	/^(#|\||>)/ || (text == "" && /^(    |\t)/) { flush(); print; next }
	# A list item starts its own line.
	/^[[:space:]]*([-*+]|[0-9]+[.)])[[:space:]]/ { flush(); text = $0; next }
	{
		line = $0
		if (text != "") { sub(/^[[:space:]]+/, "", line); text = text " " line } else text = line
	}
	END { flush() }'
