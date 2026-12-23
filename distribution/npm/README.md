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
requires Node 22 or newer and forwards arguments, output, and exit status to
the native executable.
