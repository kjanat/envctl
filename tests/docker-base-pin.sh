#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
scratch="$(mktemp -d)"
trap 'rm -rf "${scratch}"' EXIT
mkdir -p "${scratch}/bin" "${scratch}/dist"
printf 'binary fixture\n' >"${scratch}/dist/envctl-linux-amd64"
printf 'arm64 binary fixture\n' >"${scratch}/dist/envctl-linux-arm64"

base_digest="$(<.github/container-base-digest)"
REAL_ORAS="$(command -v oras)"
export REAL_ORAS
cat >"${scratch}/bin/oras" <<'SH'
#!/usr/bin/env bash
if [[ "$*" == 'resolve gcr.io/distroless/static-debian13:nonroot' ]]; then
	printf '%s\n' "${SIMULATED_BASE_TAG_DIGEST}"
	exit
fi
exec "${REAL_ORAS}" "$@"
SH
chmod +x "${scratch}/bin/oras"
export PATH="${scratch}/bin:${PATH}" ORAS_OCI_LAYOUT=1
unset RELEASE_BASE_IMAGE_DIGEST

build_index() {
	SIMULATED_BASE_TAG_DIGEST="$1" IMAGE_INFO="${scratch}/$2.json" \
		.github/docker-index.sh "${scratch}/$2" "${scratch}/dist" test
}

first="$(build_index "${base_digest}" first)"
moved_digest="sha256:$(printf 'moved tag fixture\n' | sha256sum | cut -d ' ' -f 1)"
after_move="$(RELEASE_BASE_IMAGE_DIGEST="${base_digest}" build_index "${moved_digest}" after-move)"
test "${first}" = "${after_move}"
for metadata in first after-move; do
	jq -e --arg digest "${base_digest}" '.base.digest == $digest' "${scratch}/${metadata}.json" >/dev/null
done
echo "Both builds produced ${first} with base ${base_digest}."
