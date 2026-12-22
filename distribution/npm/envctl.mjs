#!/usr/bin/env node
// @ts-check
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** @param {string} platform @param {string} arch */
function binaryName(platform, arch) {
	const os = platform === "win32" ? "windows" : platform;
	const cpu = arch === "x64" ? "amd64" : arch === "arm64" ? arch : undefined;
	return cpu && `envctl-${os}-${cpu}${os === "windows" ? ".exe" : ""}`;
}

function launch() {
	const name = binaryName(process.platform, process.arch);
	const binary = name && fileURLToPath(new URL(`./binaries/${name}`, import.meta.url));
	if (!binary || !existsSync(binary)) {
		console.error(`envctl: no bundled binary for ${process.platform}/${process.arch}`);
		process.exitCode = 1;
		return;
	}

	const args = process.argv.slice(2);
	if (process.platform !== "win32" && typeof process.execve === "function") {
		process.execve(binary, [binary, ...args]);
		return;
	}

	// Windows has no execve.
	const child = spawn(binary, args, { stdio: "inherit" });
	child.on("error", (error) => {
		console.error(`envctl: ${error.message}`);
		process.exitCode = 1;
	});
	child.on("close", (code) => {
		process.exitCode = code ?? 1;
	});
}

launch();
