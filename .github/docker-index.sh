#!/usr/bin/env bash
# Pushes the release binaries in a directory as one OCI index that is both an
# image and a store of the binaries:
#
#   docker run --rm -i ghcr.io/kjanat/envctl:<tag> redact --no-env < build.log
#   oras pull --platform darwin/arm64 ghcr.io/kjanat/envctl:<tag>  # ./usr/local/bin/envctl
#   sudo oras pull -o / --platform linux/amd64 ghcr.io/kjanat/envctl:<tag>
#
# linux/amd64 and linux/arm64 are distroless images with the static build.
# Every other binary is an artifact of its platform, which has no image. Either
# way the binary's layer holds usr/local/bin/envctl (envctl.exe on Windows),
# executable, and ORAS unpacks it; the base's layers have no file name, so ORAS
# skips them.
#
# Usage: docker-index.sh <image> <dist dir> <tag>... (logged in with oras)
# Prints the index digest. With ORAS_OCI_LAYOUT=1, <image> is an OCI image
# layout directory to try it in. With IMAGE_INFO=<file>, it also writes the
# base image and its Debian packages there as JSON, for the image SBOM.
# RELEASE_BASE_IMAGE_DIGEST selects the pin from the release commit. Local
# builds use the pin next to this script.
set -euo pipefail
shopt -s inherit_errexit

push_flags=()
[[ "${ORAS_OCI_LAYOUT:-}" == 1 ]] && push_flags=(--oci-layout)

image="$1"
dist="$2"
shift 2
base=gcr.io/distroless/static-debian13:nonroot
base_digest="${RELEASE_BASE_IMAGE_DIGEST-$(<"$(dirname -- "${BASH_SOURCE[0]}")/container-base-digest")}"
if [[ ! "${base_digest}" =~ ^sha256:[a-f0-9]{64}$ ]]; then
	echo "Invalid distroless base digest: ${base_digest}" >&2
	exit 1
fi
source_url="${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY:-kjanat/envctl}"
# OCI annotations on the index and every manifest, and labels in the images'
# configs. OCI_VERSION, OCI_REVISION, and OCI_CREATED add the release's, when set.
annotations="$(jq -nc --arg source "${source_url}" --arg version "${OCI_VERSION:-}" \
	--arg revision "${OCI_REVISION:-}" --arg created "${OCI_CREATED:-}" '{
    "org.opencontainers.image.title": "envctl",
    "org.opencontainers.image.description":
      "Edit one key in an env file without disturbing anything else, and keep secrets out of your terminal while you do it.",
    "org.opencontainers.image.source": $source,
    "org.opencontainers.image.url": $source,
    "org.opencontainers.image.documentation": "\($source)#readme",
    "org.opencontainers.image.licenses": "MIT"
  }
  + if $version == "" then {} else {"org.opencontainers.image.version": $version} end
  + if $revision == "" then {} else {"org.opencontainers.image.revision": $revision} end
  + if $created == "" then {} else {"org.opencontainers.image.created": $created} end')"
artifact_type=application/vnd.kjanat.envctl.binary
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

oci_manifest=application/vnd.oci.image.manifest.v1+json
oci_index=application/vnd.oci.image.index.v1+json
oci_layer=application/vnd.oci.image.layer.v1.tar+gzip
empty_digest=sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a

digest() {
	local sum
	sum="$(sha256sum <"$1")"
	echo "sha256:${sum%% *}"
}
size() { stat -c %s "$1"; }

# pushes a manifest by its digest, printing its descriptor
push_manifest() {
	local file="$1" platform="$2" type="${3:-}"
	local file_digest file_size
	file_digest="$(digest "${file}")"
	file_size="$(size "${file}")"
	oras manifest push "${push_flags[@]}" --media-type "${oci_manifest}" "${image}@${file_digest}" "${file}" >/dev/null
	jq -nc --arg digest "${file_digest}" --argjson size "${file_size}" --argjson platform "${platform}" \
		--arg type "${type}" --arg media_type "${oci_manifest}" \
		'{mediaType: $media_type, digest: $digest, size: $size, platform: $platform}
      + if $type == "" then {} else {artifactType: $type} end'
}

# pushes a layer of usr/local/bin/<file>, which ORAS unpacks into ./usr,
# printing its descriptor. Its digest annotation is of what a tar reader reads,
# which is no further than the end of the archive, so it's written without
# padding after it.
binary_layer() {
	local dir="$1" binary="$2" file="$3"
	mkdir -p "${dir}/root/usr/local/bin"
	install -m 0755 "${binary}" "${dir}/root/usr/local/bin/${file}"
	tar --create --file "${dir}/envctl.tar" --directory "${dir}/root" --sort=name --mtime=@0 \
		--owner=0 --group=0 --numeric-owner --mode=0755 \
		--blocking-factor=1 usr
	gzip -9 -n -c "${dir}/envctl.tar" >"${dir}/envctl.tar.gz"
	local tar_digest gz_digest gz_size
	tar_digest="$(digest "${dir}/envctl.tar")"
	gz_digest="$(digest "${dir}/envctl.tar.gz")"
	gz_size="$(size "${dir}/envctl.tar.gz")"
	oras blob push "${push_flags[@]}" "${image}" "${dir}/envctl.tar.gz" >/dev/null
	jq -nc --arg digest "${gz_digest}" --argjson size "${gz_size}" \
		--arg tar_digest "${tar_digest}" --arg media_type "${oci_layer}" \
		'{mediaType: $media_type, digest: $digest, size: $size, annotations: {
      "org.opencontainers.image.title": "usr",
      "io.deis.oras.content.unpack": "true",
      "io.deis.oras.content.digest": $tar_digest
    }}'
}

image_manifest() {
	local arch="$1" binary="$2"
	local dir="${work}/${arch}"
	mkdir -p "${dir}"

	# the base's config and layers, as OCI
	oras manifest fetch --platform "linux/${arch}" "${base%:*}@${base_digest}" >"${dir}/base.json"
	local config_digest
	config_digest="$(jq -r .config.digest "${dir}/base.json")"
	oras blob fetch --output "${dir}/base-config.json" "${base%:*}@${config_digest}"
	local layers='[]' layer_digests layer_digest layer_size
	layer_digests="$(jq -r '.layers[].digest' "${dir}/base.json")"
	mkdir -p "${dir}/fs"
	for layer_digest in ${layer_digests}; do
		oras blob fetch --output "${dir}/layer" "${base%:*}@${layer_digest}"
		oras blob push "${push_flags[@]}" "${image}" "${dir}/layer" >/dev/null
		# the base's package records, which distroless keeps one per file
		tar -xzf "${dir}/layer" -C "${dir}/fs" --wildcards '*var/lib/dpkg/status.d/*' 2>/dev/null || true
		layer_size="$(size "${dir}/layer")"
		layers="$(jq -c --arg digest "${layer_digest}" --argjson size "${layer_size}" --arg media_type "${oci_layer}" \
			'. + [{mediaType: $media_type, digest: $digest, size: $size}]' <<<"${layers}")"
	done

	local record
	for record in "${dir}/fs/var/lib/dpkg/status.d/"*; do
		[[ "${record}" == *.md5sums ]] && continue
		awk -F': ' '$1 == "Package" { p = $2 } $1 == "Version" { v = $2 } $1 == "Architecture" { a = $2 }
			END { print p "\t" v "\t" a }' "${record}" >>"${work}/packages.tsv"
	done

	local layer tar_digest
	layer="$(binary_layer "${dir}" "${binary}" envctl)"
	tar_digest="$(jq -r '.annotations["io.deis.oras.content.digest"]' <<<"${layer}")"
	layers="$(jq -c --argjson layer "${layer}" '. + [$layer]' <<<"${layers}")"

	# the base it's built on, by the digest of its manifest for this platform
	local image_annotations base_manifest_digest
	base_manifest_digest="$(digest "${dir}/base.json")"
	image_annotations="$(jq -c --arg name "${base}" --arg digest "${base_manifest_digest}" \
		'. + {"org.opencontainers.image.base.name": $name, "org.opencontainers.image.base.digest": $digest}' \
		<<<"${annotations}")"

	jq -c --arg diff_id "${tar_digest}" --argjson labels "${image_annotations}" '
    .rootfs.diff_ids += [$diff_id]
    | .config.Labels = ((.config.Labels // {}) + $labels)
    | .config.Entrypoint = ["/usr/local/bin/envctl"]
    | .config.Cmd = null
    | .config.WorkingDir = "/work"
    | .history += [{created: "1970-01-01T00:00:00Z", created_by: "COPY envctl /usr/local/bin/envctl"}]
  ' "${dir}/base-config.json" >"${dir}/config.json"
	oras blob push "${push_flags[@]}" "${image}" "${dir}/config.json" >/dev/null

	local new_config_digest new_config_size platform
	new_config_digest="$(digest "${dir}/config.json")"
	new_config_size="$(size "${dir}/config.json")"
	jq -nc --arg config_digest "${new_config_digest}" --argjson config_size "${new_config_size}" \
		--argjson layers "${layers}" --argjson annotations "${image_annotations}" --arg media_type "${oci_manifest}" '{
      schemaVersion: 2,
      mediaType: $media_type,
      config: {mediaType: "application/vnd.oci.image.config.v1+json", digest: $config_digest, size: $config_size},
      layers: $layers,
      annotations: $annotations
    }' >"${dir}/manifest.json"
	platform="$(jq -nc --arg arch "${arch}" '{os: "linux", architecture: $arch}')"
	push_manifest "${dir}/manifest.json" "${platform}"
}

artifact_manifest() {
	local platform="$1" binary="$2" file="$3" dir layer
	dir="${work}/$(basename "${binary}")"
	mkdir -p "${dir}"
	layer="$(binary_layer "${dir}" "${binary}" "${file}")"
	jq -nc --argjson layer "${layer}" --argjson annotations "${annotations}" --arg media_type "${oci_manifest}" \
		--arg empty "${empty_digest}" --arg type "${artifact_type}" '{
      schemaVersion: 2,
      mediaType: $media_type,
      artifactType: $type,
      config: {mediaType: "application/vnd.oci.empty.v1+json", digest: $empty, size: 2},
      layers: [$layer],
      annotations: $annotations
    }' >"${dir}/manifest.json"
	push_manifest "${dir}/manifest.json" "${platform}" "${artifact_type}"
}

printf '{}' >"${work}/empty.json"
empty="$(digest "${work}/empty.json")"
[[ "${empty}" == "${empty_digest}" ]]
oras blob push "${push_flags[@]}" "${image}" "${work}/empty.json" >/dev/null

manifests='[]'
shopt -s nullglob
for binary in "${dist}"/envctl-*-*; do
	name="$(basename "${binary}")"
	[[ "${name}" =~ ^envctl-([a-z0-9]+)-(amd64|arm64)(\.exe)?$ ]] || continue
	os="${BASH_REMATCH[1]}"
	arch="${BASH_REMATCH[2]}"
	exe="${BASH_REMATCH[3]}"
	if [[ "${os}" == linux ]]; then
		descriptor="$(image_manifest "${arch}" "${binary}")"
	else
		platform="$(jq -nc --arg os "${os}" --arg arch "${arch}" '{os: $os, architecture: $arch}')"
		descriptor="$(artifact_manifest "${platform}" "${binary}" "envctl${exe}")"
	fi
	manifests="$(jq -c --argjson descriptor "${descriptor}" '. + [$descriptor]' <<<"${manifests}")"
done
jq -e 'any(.platform.os == "linux" and .artifactType == null)' <<<"${manifests}" >/dev/null || {
	echo "No Linux build in ${dist}." >&2
	exit 1
}

jq -n --argjson manifests "${manifests}" --argjson annotations "${annotations}" --arg media_type "${oci_index}" '{
  schemaVersion: 2,
  mediaType: $media_type,
  manifests: $manifests,
  annotations: $annotations
}' >"${work}/index.json"
jq . "${work}/index.json" >&2
oras manifest push "${push_flags[@]}" --media-type "${oci_index}" "${image}:$1" "${work}/index.json" >/dev/null
for tag in "${@:2}"; do
	oras tag "${push_flags[@]}" "${image}:$1" "${tag}" >/dev/null
done

if [[ -n "${IMAGE_INFO:-}" ]]; then
	[[ "${base}" =~ -(debian)([0-9]+): ]]
	jq -n --arg name "${base%:*}" --arg tag "${base##*:}" --arg digest "${base_digest}" \
		--arg distro "${BASH_REMATCH[1]}-${BASH_REMATCH[2]}" --rawfile tsv "${work}/packages.tsv" \
		--argjson manifests "${manifests}" '{
      base: {name: $name, tag: $tag, digest: $digest},
      distro: $distro,
      manifests: ($manifests | map({platform: "\(.platform.os)/\(.platform.architecture)", digest, image: (.artifactType == null)})),
      packages: ($tsv | split("\n") | map(select(length > 0) | split("\t") | {name: .[0], version: .[1], arch: .[2]})
        | unique)
    }' >"${IMAGE_INFO}"
fi
digest "${work}/index.json"
