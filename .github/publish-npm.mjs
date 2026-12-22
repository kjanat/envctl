// @ts-check
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { compareReleaseVersions, parseReleaseTag } from "./release-version.mjs";

/** Return the dist-tag for a new version, or null if already published. @param {string} tag @param {typeof fetch} [request] */
export async function npmDistTag(tag, request = fetch) {
	const version = parseReleaseTag(tag);
	if (!version || version.build.length) throw new Error(`Invalid npm release tag: ${tag}`);

	const response = await request("https://registry.npmjs.org/@kjanat%2fenvctl", {
		headers: { accept: "application/vnd.npm.install-v1+json" },
		cache: "no-store",
		signal: AbortSignal.timeout(15_000),
	});
	if (response.status === 404) return version.prerelease.length ? "next" : "latest";
	if (!response.ok) throw new Error(`Could not read npm package metadata: HTTP ${response.status}`);

	const doc = await response.json();
	const versions = doc?.versions;
	if (!versions || typeof versions !== "object" || Array.isArray(versions)) {
		throw new Error("npm did not return versions");
	}
	if (Object.hasOwn(versions, tag.slice(1))) return null;
	if (version.prerelease.length) return "next";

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
	if (distTag === null) {
		console.log(`@kjanat/envctl@${tag.slice(1)} is already published`);
	} else {
		execFileSync("npm", ["publish", "--tag", distTag, "--ignore-scripts", "--", tarball], { stdio: "inherit" });
	}
}
