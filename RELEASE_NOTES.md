# @heyhuynhgiabuu/pi-diff v0.10.0

## Added

- **Per-call `bash` diff rendering** — observes top-level `bash` calls via `tool_call` and `tool_result` (using `GIT_OPTIONAL_LOCKS=0` porcelain `-z` snapshots), attaches a compact `details.__piDiff` payload without modifying `content` (preserving `structuredContent`), and wraps `"bash"` rendering via `pi.registerToolRenderer`.
- **Per-call delta & noise suppression** — computes only the current call's delta on pre-dirty files, ignores untouched pre-dirty files, fast-paths conservative read-only commands, suppresses pure `git commit`, branch switches/resets, lockfiles, generated dirs, binary/oversize files, parallel overlapping calls, and nested `parentToolCallId` calls, while still diffing combined edit+commit calls.
- **Bounded session & TUI output** — enforces bulk `>20`-file summary mode, 5-file / 120-line-per-file limits, and a `48 KiB` JSON budget with no raw `oldContent`/`newContent` stored. Collapsed rows stay synchronous, 1-line, foreground-only (compatible with `pi-tui` `Text` right-padding and `pi-pretty` `claudecode` grouping); expanded rows isolate `lastComponent` and render per-file Shiki split/unified diffs.
- **`disabledTools: ["bash"]`** — opt out of `bash` diff hooks and renderer via `pi-diff.json` (updated `pi-diff.schema.json`).

## Verification

- 205 tests pass across 11 files (`vitest`), including 15 real-git and renderer tests in `src/bash-diff.test.ts`.
- `npm run typecheck`, `npm run lint` (`biome check src/`), `npm run build`, and `npm pack --dry-run` pass cleanly.

## npm availability

The GitHub release is prepared separately from npm publication. npm publication is pending the maintainer's manual publish.

After v0.10.0 is published to npm:

```bash
pi install npm:@heyhuynhgiabuu/pi-diff@0.10.0
```
