// @ts-check
import { prepareDockerHubDescription } from "#github/prepare-docker-hub-description.mjs";
import assert from "node:assert/strict";
import test from "node:test";

test("prepares the release commit's README even for a prerelease", async (t) => {
	const fetchReadme = t.mock.method(globalThis, "fetch", async () =>
		new Response(
			"envctl\n\n[examples]: docs/examples.md\n[https]: https://example.com\n"
				+ "[http]: http://example.com\n[anchor]: #usage\n[email]: mailto:info@example.com\n",
		));

	assert.equal(
		await prepareDockerHubDescription("example/envctl", "release-commit", "v1.0.0-rc.1"),
		"envctl\n\n[examples]: https://github.com/example/envctl/blob/v1.0.0-rc.1/docs/examples.md\n"
			+ "[https]: https://example.com\n[http]: http://example.com\n[anchor]: #usage\n[email]: mailto:info@example.com\n",
	);
	assert.equal(fetchReadme.mock.callCount(), 1);
	assert.equal(
		fetchReadme.mock.calls[0].arguments[0],
		"https://raw.githubusercontent.com/example/envctl/release-commit/README.md",
	);
});

test("a missing README fails description preparation", async (t) => {
	t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
	await assert.rejects(
		prepareDockerHubDescription("example/envctl", "release-commit", "v1.0.0"),
		/README\.md at release-commit: HTTP 404/,
	);
});

test("a timeout fails description preparation", async (t) => {
	const timeout = new DOMException("The operation timed out", "TimeoutError");
	t.mock.method(globalThis, "fetch", async () => {
		throw timeout;
	});
	await assert.rejects(prepareDockerHubDescription("example/envctl", "release-commit", "v1.0.0"), timeout);
});
