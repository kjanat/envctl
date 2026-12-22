# envctl

Edit dotenv files and redact secrets from command output. See the
[envctl repository](https://github.com/kjanat/envctl) for usage and examples.

```sh
npx @kjanat/envctl --help
npm install -g @kjanat/envctl
```

One npm package includes all seven [release binaries](https://github.com/kjanat/envctl/releases):
Linux and macOS x64/arm64, Windows x64/arm64, and FreeBSD x64. The launcher
selects the local binary without an install script or another download. It
requires Node 22.15 or newer (23.11+ on the Node 23 line), replaces itself with
the executable on Unix, and starts the executable as a subprocess on Windows.
