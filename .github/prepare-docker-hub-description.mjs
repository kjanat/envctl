// @ts-check
import { writeFileSync } from "node:fs";
import { argv } from "node:process";

/**
 * @param {string} repository
 * @param {string} revision
 * @param {string} releaseTag
 */
export async function prepareDockerHubDescription(repository, revision, releaseTag) {
	const source = await fetch(`https://raw.githubusercontent.com/${repository}/${revision}/README.md`, {
		signal: AbortSignal.timeout(30_000),
	});
	if (!source.ok) throw new Error(`README.md at ${revision}: HTTP ${source.status}`);

	return (await source.text()).replace(
		/^(\[[^\]]*\]: )(?!https?:|#|mailto:)(\S+)/gm,
		(_, label, path) => `${label}https://github.com/${repository}/blob/${releaseTag}/${path}`,
	);
}

if (import.meta.main) {
	const [repository, revision, releaseTag, outputPath] = argv.slice(2);
	if (!repository || !revision || !releaseTag || !outputPath) {
		throw new Error("Usage: prepare-docker-hub-description.mjs <repository> <revision> <release tag> <output path>");
	}
	const description = await prepareDockerHubDescription(repository, revision, releaseTag);
	writeFileSync(outputPath, description);
	console.log(`Prepared the Docker Hub description from ${releaseTag}'s README (${description.length} characters)`);
}
