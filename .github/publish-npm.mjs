// @ts-check
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { compareReleaseVersions, parseReleaseTag } from "./release-version.mjs";

/** @param {string} tag @param {typeof fetch} [request] */
export async function npmDistTag(tag, request = fetch) {
	const version = parseReleaseTag(tag);
	if (!version || version.build.length) throw new Error(`Invalid npm release tag: ${tag}`);
	if (version.prerelease.length) return "next";

	const response = await request("https://registry.npmjs.org/@kjanat%2fenvctl", {
		headers: { accept: "application/vnd.npm.install-v1+json" },
		signal: AbortSignal.timeout(15_000),
	});
	if (response.status === 404) return "latest";
	if (!response.ok) throw new Error(`Could not read npm dist-tags: HTTP ${response.status}`);

	const doc = await response.json();
	const distTags = doc?.["dist-tags"];
	if (!distTags || typeof distTags !== "object" || Array.isArray(distTags)) {
		throw new Error("npm did not return dist-tags");
	}
	if (!Object.hasOwn(distTags, "latest")) return "latest";
	const latest = typeof distTags.latest === "string" && parseReleaseTag(`v${distTags.latest}`);
	if (!latest) throw new Error("npm latest is not a valid version");
	return compareReleaseVersions(version, latest) < 0 ? "backfill" : "latest";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const [, , tag, tarball, ...extra] = process.argv;
	if (!tag || !tarball || extra.length) {
		throw new Error("Usage: node .github/publish-npm.mjs <release-tag> <npm-tarball>");
	}
	const distTag = await npmDistTag(tag);
	execFileSync("npm", ["publish", "--tag", distTag, "--ignore-scripts", "--", tarball], { stdio: "inherit" });
}
