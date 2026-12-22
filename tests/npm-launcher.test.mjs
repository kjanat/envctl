// @ts-check
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("the npm launcher replaces itself and preserves arguments and exit status", {
	skip: process.platform === "win32" || typeof process.execve !== "function" || !["x64", "arm64"].includes(process.arch),
}, async () => {
	const dir = mkdtempSync(join(tmpdir(), "envctl-launcher-"));
	try {
		const launcher = join(dir, "envctl.mjs");
		copyFileSync(new URL("../distribution/npm/envctl.mjs", import.meta.url), launcher);
		mkdirSync(join(dir, "binaries"));
		const arch = process.arch === "x64" ? "amd64" : process.arch;
		symlinkSync(process.execPath, join(dir, "binaries", `envctl-${process.platform}-${arch}`));
		const child = spawn(process.execPath, [
			launcher, "-e", "console.log(JSON.stringify([process.pid, process.argv.slice(1)])); process.exitCode = 7",
			"--", "a b", "--flag",
		], { stdio: ["ignore", "pipe", "inherit"] });
		let output = "";
		child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
		assert.deepEqual(await once(child, "close"), [7, null]);
		assert.deepEqual(JSON.parse(output), [child.pid, ["a b", "--flag"]]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
