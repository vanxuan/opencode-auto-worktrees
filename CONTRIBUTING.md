# Contributing

Contributions are welcome. Please keep the core testable and the entrypoint thin.

## Development loop

```sh
npm install
npm run check
```

`npm run check` runs the TypeScript typecheck and the `node:test` suite. Both must pass before a PR.

## Guidelines

- Keep writer and worktree logic behind the `Host` port in `src/types.ts`; add a fake in `test/helpers.ts` and a test for any behavior change.
- Do not import OpenCode APIs outside `src/adapter.ts` and `src/index.ts`.
- Treat all `ctx.options` values as untrusted; extend `parseOptions` and add a test.
- Verify behavior against the official OpenCode 2 docs at <https://opencode.ai/docs/build/plugins>; do not use V1 plugin examples as a source of truth.

## Reporting issues

Include the OpenCode version (`opencode --version`), the plugin version, your `opencode.jsonc` (redact secrets), relevant `~/.local/share/opencode/log/opencode.log` lines (`role=server`), and a minimal session reproduction.
