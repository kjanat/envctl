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
	function flush() { if (text != "") print text; text = last = before = "" }
	# Sets mark, size and rest when the line is a ``` or ~~~ fence.
	function fence(line) {
		sub(/^(   |  | )/, "", line)
		mark = substr(line, 1, 1)
		if (mark != "`" && mark != "~") return 0
		for (size = 1; substr(line, size + 1, 1) == mark; size++) {}
		rest = substr(line, size + 1)
		return size >= 3
	}
	# A code block ends at a fence of the same mark, at least as long.
	open {
		print
		if (fence($0) && mark == open && size >= opened && rest ~ /^[[:space:]]*$/) open = ""
		next
	}
	fence($0) && !(mark == "`" && rest ~ /`/) { flush(); print; open = mark; opened = size; next }
	/^[[:space:]]*$/ { flush(); table = 0; print; next }
	table { print; next }
	# A table delimiter row makes the line before it the header.
	/\|/ && /^[[:space:]]*\|?[[:space:]]*:?-+:?[[:space:]]*(\|[[:space:]]*:?-+:?[[:space:]]*)*\|?[[:space:]]*$/ {
		if (before != "") print before
		if (last != "") print last
		text = last = ""; table = 1; print; next
	}
	# A row of = or - under text makes it a heading.
	/^(   |  | )?(=+|-+)[[:space:]]*$/ { flush(); print; next }
	# Headings, quotes and table rows may be indented up to three spaces. A wrapped
	# line that starts with an issue number such as #64 is no heading.
	/^(   |  | )?(#+([ \t]|$)|\||>)/ || (text == "" && /^(    |\t)/) { flush(); print; next }
	# A list item starts its own line.
	/^[[:space:]]*([-*+]|[0-9]+[.)])[[:space:]]/ { flush(); before = ""; text = last = $0; next }
	{
		before = text; last = $0
		if (text != "") { sub(/^[[:space:]]+/, "", last); text = text " " last } else text = last
	}
	END { flush() }'
