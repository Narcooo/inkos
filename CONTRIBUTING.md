# Contributing to InkOS

Use Node.js 22.16 or later and pnpm 9 or later. Run `pnpm install --frozen-lockfile` from the repository root. CI covers Node 22 and 24 on Linux and Windows.

## Choose the right layer

- [Core](packages/core/) owns work identity, authorization, revision selection, execution and recovery. See the [creative workflow contract](spec/creative-harness-v2.md) and [acceptance criteria](docs/harness-result-first-redesign.md).
- [Built-in skills](packages/core/skills/) supply creative methods. Profile requirements and linked references affect production behavior. [The host integration skill](skills/SKILL.md) explains how an external agent uses InkOS.
- [CLI](packages/cli/) and [Studio](packages/studio/) share the same work and revision semantics. Register CLI commands in `packages/cli/src/index.ts`, provide structured `--json` output and support single-book detection where applicable.

## Check a change

Use strict TypeScript and two-space indentation. Surface failures with their causes. Cover user-visible behavior with Vitest flows in the relevant package. Replace external model calls with controlled test responses. Keep real-model and editorial acceptance separate from automated checks.

```sh
pnpm build
pnpm test
pnpm typecheck
pnpm run verify:publish-manifests
```

For focused tests use `pnpm --filter <package> test` with `@actalk/inkos-core`, `@actalk/inkos` or `@actalk/inkos-studio`. Published manifests need registry-installable dependency versions. The workspace links local packages through configuration.

Keep commits focused and independently reviewable. Use `type: description` and include the verification results and remaining limitations in the pull request.
