import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Text as TuiText, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	BASH_DIFF_DETAILS_KEY,
	BULK_CHANGE_THRESHOLD,
	capturePreBashSnapshot,
	computePostBashDiff,
	getBashDiffPayload,
	isBinaryBuffer,
	isLikelyReadOnlyBashCommand,
	MAX_BASH_DIFF_FILES,
	MAX_BASH_DIFF_JSON_BYTES,
	MAX_BASH_DIFF_LINES_PER_FILE,
	shouldIgnoreBashDiffPath,
} from "./bash-diff.js";
import { invalidatePiDiffConfig } from "./core/config.js";
import diffRendererExtension from "./index.js";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createTempGitRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-diff-bash-"));
	git(dir, ["init", "-b", "main"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test User"]);
	writeFileSync(join(dir, "app.ts"), "export const version = 1;\nexport const name = 'app';\n");
	writeFileSync(join(dir, "keep.ts"), "export const untouched = true;\n");
	git(dir, ["add", "."]);
	git(dir, ["commit", "-m", "init"]);
	return dir;
}

function must<T>(value: T | null | undefined, label = "value"): T {
	if (value === null || value === undefined) {
		throw new Error(`Expected ${label} to be defined`);
	}
	return value;
}

function createMockTheme() {
	const esc = String.fromCharCode(27);
	const fgByColor: Record<string, string> = {
		success: `${esc}[38;2;80;200;120m`,
		error: `${esc}[38;2;220;90;90m`,
		muted: `${esc}[38;2;140;140;150m`,
		toolTitle: `${esc}[38;2;230;230;240m`,
	};
	return {
		fg: (color: string, text: string) => `${fgByColor[color] ?? `${esc}[38;2;200;200;200m`}${text}${esc}[39m`,
		bold: (text: string) => `${esc}[1m${text}${esc}[22m`,
	};
}

function createMockPi() {
	const handlers = new Map<string, Array<(...args: any[]) => any>>();
	const tools: any[] = [];
	const toolRenderers: Array<(toolName: string, next: () => any) => any> = [];

	const api = {
		on(event: string, handler: (...args: any[]) => any) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerTool(tool: any) {
			tools.push(tool);
		},
		registerToolRenderer(resolver: (toolName: string, next: () => any) => any) {
			toolRenderers.push(resolver);
		},
	};

	const emit = async (event: string, payload: any, ctx?: any) => {
		const list = handlers.get(event) ?? [];
		let lastResult: any;
		for (const handler of list) {
			const res = await handler(payload, ctx);
			if (res !== undefined) lastResult = res;
		}
		return lastResult;
	};

	const resolveRenderer = (toolName: string, base: any) => {
		const resolve = (idx: number): any =>
			idx < toolRenderers.length ? toolRenderers[idx](toolName, () => resolve(idx + 1)) : base;
		return resolve(0);
	};

	return { api, handlers, tools, toolRenderers, emit, resolveRenderer };
}

describe("isLikelyReadOnlyBashCommand", () => {
	it("treats simple read-only commands and pipelines as read-only", () => {
		expect(isLikelyReadOnlyBashCommand("ls -la")).toBe(true);
		expect(isLikelyReadOnlyBashCommand("rg -n foo src | head -n 20")).toBe(true);
		expect(isLikelyReadOnlyBashCommand("git status && git diff --stat")).toBe(true);
		expect(isLikelyReadOnlyBashCommand("git -C sub log -n 5")).toBe(true);
		expect(isLikelyReadOnlyBashCommand("find src -name '*.ts' 2>/dev/null")).toBe(true);
		expect(isLikelyReadOnlyBashCommand("cat a.ts 2>&1 | wc -l")).toBe(true);
	});

	it("returns false for potentially mutating or ambiguous commands", () => {
		expect(isLikelyReadOnlyBashCommand("echo hi > out.txt")).toBe(false);
		expect(isLikelyReadOnlyBashCommand("cat a.ts | tee b.ts")).toBe(false);
		expect(isLikelyReadOnlyBashCommand('python3 -c \'open("a.ts","w").write("x")\'')).toBe(false);
		expect(isLikelyReadOnlyBashCommand("sed -i '' 's/a/b/' a.ts")).toBe(false);
		expect(isLikelyReadOnlyBashCommand("sed -n '1,10w out.txt' a.ts")).toBe(false);
		expect(isLikelyReadOnlyBashCommand("find . -name '*.tmp' -delete")).toBe(false);
		expect(isLikelyReadOnlyBashCommand("find . -exec rm {} +")).toBe(false);
		expect(isLikelyReadOnlyBashCommand("git commit -m 'msg'")).toBe(false);
		expect(isLikelyReadOnlyBashCommand("git checkout -b feat")).toBe(false);
		expect(isLikelyReadOnlyBashCommand("sort -o a.ts a.ts")).toBe(false);
		expect(isLikelyReadOnlyBashCommand("sort -uo a.ts a.ts")).toBe(false);
		expect(isLikelyReadOnlyBashCommand("echo $(touch pwn)")).toBe(false);
		expect(isLikelyReadOnlyBashCommand("cat a.ts\nrm -f b.ts")).toBe(false);
		// Hardened false-positive cases (command wrappers, flags that write/exec, single &, quoted tricks)
		expect(isLikelyReadOnlyBashCommand("command rm -f app.ts")).toBe(false);
		expect(isLikelyReadOnlyBashCommand("env FOO=1 node edit.mjs")).toBe(false);
		expect(isLikelyReadOnlyBashCommand('fd -e ts -x sed -i "" "s/a/b/"')).toBe(false);
		expect(isLikelyReadOnlyBashCommand("uniq input.txt output.txt")).toBe(false);
		expect(isLikelyReadOnlyBashCommand("tree -o out.txt")).toBe(false);
		expect(isLikelyReadOnlyBashCommand("rg --pre ./mutate.sh pat")).toBe(false);
		expect(isLikelyReadOnlyBashCommand("echo ok & rm app.ts")).toBe(false);
		expect(isLikelyReadOnlyBashCommand('FOO="x ls y" rm app.ts')).toBe(false);
		expect(isLikelyReadOnlyBashCommand('git -C "a status b" commit -m x')).toBe(false);
		expect(isLikelyReadOnlyBashCommand("git diff --output=patch.diff")).toBe(false);
		expect(isLikelyReadOnlyBashCommand("git -c diff.external=./pwn.sh diff")).toBe(false);
	});
});

describe("shouldIgnoreBashDiffPath & isBinaryBuffer", () => {
	it("ignores lockfiles and generated directories", () => {
		expect(shouldIgnoreBashDiffPath("package-lock.json")).toBe(true);
		expect(shouldIgnoreBashDiffPath("packages/web/pnpm-lock.yaml")).toBe(true);
		expect(shouldIgnoreBashDiffPath("dist/index.js")).toBe(true);
		expect(shouldIgnoreBashDiffPath("apps/web/.next/cache.js")).toBe(true);
		expect(shouldIgnoreBashDiffPath("vendor/node_modules/pkg/index.js")).toBe(true);
		expect(shouldIgnoreBashDiffPath("src/index.ts")).toBe(false);
		expect(shouldIgnoreBashDiffPath("src/distribution.ts")).toBe(false);
	});

	it("detects binary buffers via NUL bytes", () => {
		expect(isBinaryBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))).toBe(true);
		expect(isBinaryBuffer(Buffer.from("export const ok = true;\n", "utf8"))).toBe(false);
	});
});

describe("bash diff snapshot & computation in real git repos", () => {
	let repoDir: string;

	beforeEach(() => {
		repoDir = createTempGitRepo();
	});

	afterEach(() => {
		rmSync(repoDir, { recursive: true, force: true });
	});

	it("diffs modified, added, and deleted files while skipping untouched pre-dirty files", async () => {
		// Pre-dirty untouched file
		writeFileSync(join(repoDir, "keep.ts"), "export const untouched = 'dirty-before';\n");

		const snap = must(await capturePreBashSnapshot(repoDir), "pre-snapshot");

		// Simulate bash modifying app.ts, adding new.ts, and deleting a tracked file
		writeFileSync(join(repoDir, "app.ts"), "export const version = 2;\nexport const name = 'app';\n");
		writeFileSync(join(repoDir, "new.ts"), "export const created = 42;\n");

		const payload = must(await computePostBashDiff(snap, "node edit.mjs"), "diff payload");
		expect(payload.kind).toBe("diff");
		expect(payload.totalFiles).toBe(2);
		expect(payload.files.map((f) => `${f.status}:${f.path}`)).toEqual(["modified:app.ts", "added:new.ts"]);
		// Untouched pre-dirty file must NOT appear
		expect(payload.files.some((f) => f.path === "keep.ts")).toBe(false);

		// Also verify deleting a tracked file
		const snap2 = must(await capturePreBashSnapshot(repoDir), "pre-snapshot 2");
		unlinkSync(join(repoDir, "app.ts"));
		const payload2 = must(await computePostBashDiff(snap2, "rm app.ts"), "delete payload");
		expect(payload2.files.map((f) => `${f.status}:${f.path}`)).toEqual(["deleted:app.ts"]);
	});

	it("computes only the per-call delta when editing an already-dirty file", async () => {
		writeFileSync(join(repoDir, "app.ts"), "export const version = 10;\nexport const name = 'app';\n");
		const snap = must(await capturePreBashSnapshot(repoDir), "pre-snapshot");

		writeFileSync(join(repoDir, "app.ts"), "export const version = 20;\nexport const name = 'app';\n");
		const payload = must(await computePostBashDiff(snap, "python3 update.py"), "delta payload");
		expect(payload.files).toHaveLength(1);
		const delLines = payload.files[0].diff.lines.filter((l) => l.type === "del").map((l) => l.content);
		const addLines = payload.files[0].diff.lines.filter((l) => l.type === "add").map((l) => l.content);
		// Delta must be 10 -> 20, NOT HEAD (1) -> 20
		expect(delLines).toEqual(["export const version = 10;"]);
		expect(addLines).toEqual(["export const version = 20;"]);
	});

	it("suppresses pure git commit when no on-disk content changed, but diffs edit+commit", async () => {
		writeFileSync(join(repoDir, "app.ts"), "export const version = 2;\nexport const name = 'app';\n");
		const snapPureCommit = must(await capturePreBashSnapshot(repoDir), "pure commit snapshot");
		git(repoDir, ["add", "app.ts"]);
		git(repoDir, ["commit", "-m", "bump version"]);

		const purePayload = await computePostBashDiff(snapPureCommit, "git add app.ts && git commit -m 'bump'");
		expect(purePayload).toBeNull();

		// Now edit + commit in a single bash call (including words like "reset" / "am" in commit message)
		const snapEditCommit = must(await capturePreBashSnapshot(repoDir), "edit+commit snapshot");
		writeFileSync(join(repoDir, "app.ts"), "export const version = 3;\nexport const name = 'app';\n");
		git(repoDir, ["add", "app.ts"]);
		git(repoDir, ["commit", "-m", "I am fixing reset bug"]);

		const editCommitPayload = must(
			await computePostBashDiff(
				snapEditCommit,
				"node bump.mjs && git add app.ts && git commit -m 'I am fixing reset bug'",
			),
			"edit+commit payload",
		);
		expect(editCommitPayload.files.map((f) => f.path)).toEqual(["app.ts"]);
		expect(editCommitPayload.totalAdded).toBe(1);
		expect(editCommitPayload.totalRemoved).toBe(1);
	});

	it("suppresses branch switches and git reset HEAD moves", async () => {
		git(repoDir, ["checkout", "-b", "feature"]);
		writeFileSync(join(repoDir, "app.ts"), "export const version = 99;\n");
		git(repoDir, ["add", "app.ts"]);
		git(repoDir, ["commit", "-m", "feature commit"]);

		const snap = must(await capturePreBashSnapshot(repoDir), "branch switch snapshot");
		git(repoDir, ["checkout", "main"]);
		expect(await computePostBashDiff(snap, "git checkout main")).toBeNull();

		// Also verify git reset --hard HEAD~1 is suppressed
		git(repoDir, ["checkout", "feature"]);
		const snapReset = must(await capturePreBashSnapshot(repoDir), "reset snapshot");
		git(repoDir, ["reset", "--hard", "HEAD~1"]);
		expect(await computePostBashDiff(snapReset, "git reset --hard HEAD~1")).toBeNull();
	});

	it("handles unborn HEAD, filenames with spaces, and git mv renames", async () => {
		const freshDir = mkdtempSync(join(tmpdir(), "pi-diff-unborn-"));
		try {
			git(freshDir, ["init", "-b", "main"]);
			git(freshDir, ["config", "user.email", "test@example.com"]);
			git(freshDir, ["config", "user.name", "Test User"]);

			const unbornSnap = must(await capturePreBashSnapshot(freshDir), "unborn snapshot");
			expect(unbornSnap.headSha).toBeNull();
			writeFileSync(join(freshDir, "hello world.ts"), "export const greeting = 'hi';\n");
			const unbornPayload = must(await computePostBashDiff(unbornSnap, "node write.mjs"), "unborn payload");
			expect(unbornPayload.files.map((f) => `${f.status}:${f.path}`)).toEqual(["added:hello world.ts"]);

			git(freshDir, ["add", "."]);
			git(freshDir, ["commit", "-m", "initial"]);

			// git mv rename of a filename with spaces
			const mvSnap = must(await capturePreBashSnapshot(freshDir), "mv snapshot");
			git(freshDir, ["mv", "hello world.ts", "renamed file.ts"]);
			const mvPayload = must(
				await computePostBashDiff(mvSnap, "git mv 'hello world.ts' 'renamed file.ts'"),
				"mv payload",
			);
			expect(mvPayload.files.map((f) => `${f.status}:${f.path}`)).toEqual([
				"deleted:hello world.ts",
				"added:renamed file.ts",
			]);
		} finally {
			rmSync(freshDir, { recursive: true, force: true });
		}
	});

	it("suppresses lockfiles, binary files, bulk changes, and enforces the 48 KiB JSON budget", async () => {
		// Lockfile + binary only -> null
		const snapIgnored = must(await capturePreBashSnapshot(repoDir), "ignored snapshot");
		writeFileSync(join(repoDir, "package-lock.json"), '{"lockfileVersion": 3}\n');
		mkdirSync(join(repoDir, "dist"), { recursive: true });
		writeFileSync(join(repoDir, "dist", "bundle.js"), "console.log(1);\n");
		writeFileSync(join(repoDir, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x01]));
		expect(await computePostBashDiff(snapIgnored, "npm run build")).toBeNull();

		// Bulk > BULK_CHANGE_THRESHOLD -> summary mode with files: []
		const snapBulk = must(await capturePreBashSnapshot(repoDir), "bulk snapshot");
		for (let i = 0; i < BULK_CHANGE_THRESHOLD + 3; i++) {
			writeFileSync(join(repoDir, `bulk-${String(i).padStart(2, "0")}.ts`), `export const n = ${i};\n`);
		}
		const bulkPayload = must(await computePostBashDiff(snapBulk, "node gen.mjs"), "bulk payload");
		expect(bulkPayload.kind).toBe("summary");
		expect(bulkPayload.files).toEqual([]);
		expect(bulkPayload.totalFiles).toBe(BULK_CHANGE_THRESHOLD + 3);

		// Clean up bulk files and test 5-file cap + 120-line cap + 48 KiB JSON cap
		for (let i = 0; i < BULK_CHANGE_THRESHOLD + 3; i++) {
			unlinkSync(join(repoDir, `bulk-${String(i).padStart(2, "0")}.ts`));
		}
		const snapCapped = must(await capturePreBashSnapshot(repoDir), "capped snapshot");
		const longLine = "x".repeat(300);
		for (let i = 0; i < MAX_BASH_DIFF_FILES + 2; i++) {
			const lines = Array.from({ length: 150 }, (_, idx) => `const line_${idx} = "${longLine}";`).join("\n");
			writeFileSync(join(repoDir, `big-${i}.ts`), `${lines}\n`);
		}
		const cappedPayload = must(await computePostBashDiff(snapCapped, "node gen-big.mjs"), "capped payload");
		expect(cappedPayload.totalFiles).toBe(MAX_BASH_DIFF_FILES + 2);
		expect(cappedPayload.files.length).toBeLessThanOrEqual(MAX_BASH_DIFF_FILES);
		for (const file of cappedPayload.files) {
			expect(file.diff.lines.length).toBeLessThanOrEqual(MAX_BASH_DIFF_LINES_PER_FILE);
		}
		const serializedBytes = Buffer.byteLength(JSON.stringify(cappedPayload), "utf8");
		expect(serializedBytes).toBeLessThanOrEqual(MAX_BASH_DIFF_JSON_BYTES);
		// Ensure full file contents are never stored on the payload
		expect(JSON.stringify(cappedPayload)).not.toContain("oldContent");
		expect(JSON.stringify(cappedPayload)).not.toContain("newContent");
	});

	it("fails open outside git repositories", async () => {
		const nonGitDir = mkdtempSync(join(tmpdir(), "pi-diff-nogit-"));
		try {
			expect(await capturePreBashSnapshot(nonGitDir)).toBeNull();
		} finally {
			rmSync(nonGitDir, { recursive: true, force: true });
		}
	});
});

describe("extension lifecycle, concurrency, details-only return, disabledTools, and bash renderer", () => {
	let repoDir: string;
	let cwdSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		repoDir = createTempGitRepo();
		cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(repoDir);
		invalidatePiDiffConfig();
	});

	afterEach(() => {
		cwdSpy.mockRestore();
		invalidatePiDiffConfig();
		rmSync(repoDir, { recursive: true, force: true });
	});

	it("attaches details.__piDiff in normal Pi event order without touching content", async () => {
		const mockPi = createMockPi();
		await diffRendererExtension(mockPi.api as never);

		await mockPi.emit("tool_execution_start", { toolCallId: "c1", toolName: "bash" });
		const tcRes = await mockPi.emit(
			"tool_call",
			{ toolCallId: "c1", toolName: "bash", input: { command: "node patch.mjs" } },
			{ cwd: repoDir },
		);
		expect(tcRes).toBeUndefined();

		writeFileSync(join(repoDir, "app.ts"), "export const version = 7;\nexport const name = 'app';\n");

		const trRes = await mockPi.emit("tool_result", {
			toolCallId: "c1",
			toolName: "bash",
			details: { truncation: { truncated: false } },
		});
		await mockPi.emit("tool_execution_end", { toolCallId: "c1", toolName: "bash", isError: false });

		expect(trRes).toBeDefined();
		expect(Object.keys(trRes)).toEqual(["details"]);
		expect(trRes.details.truncation).toEqual({ truncated: false });
		const payload = getBashDiffPayload(trRes.details);
		expect(payload?.totalFiles).toBe(1);
		expect(payload?.files[0]?.path).toBe("app.ts");
	});

	it("skips diff attribution on parallel overlapping tool calls and cleans up blocked calls", async () => {
		const mockPi = createMockPi();
		await diffRendererExtension(mockPi.api as never);

		// Parallel overlap: c1 starts, c2 starts while c1 is running -> both suppressed
		await mockPi.emit("tool_execution_start", { toolCallId: "c1", toolName: "bash" });
		await mockPi.emit(
			"tool_call",
			{ toolCallId: "c1", toolName: "bash", input: { command: "node a.mjs" } },
			{ cwd: repoDir },
		);
		await mockPi.emit("tool_execution_start", { toolCallId: "c2", toolName: "bash" });
		await mockPi.emit(
			"tool_call",
			{ toolCallId: "c2", toolName: "bash", input: { command: "node b.mjs" } },
			{ cwd: repoDir },
		);

		writeFileSync(join(repoDir, "app.ts"), "export const version = 8;\nexport const name = 'app';\n");

		const r1 = await mockPi.emit("tool_result", { toolCallId: "c1", toolName: "bash", details: {} });
		await mockPi.emit("tool_execution_end", { toolCallId: "c1", toolName: "bash", isError: false });
		const r2 = await mockPi.emit("tool_result", { toolCallId: "c2", toolName: "bash", details: {} });
		await mockPi.emit("tool_execution_end", { toolCallId: "c2", toolName: "bash", isError: false });

		expect(r1).toBeUndefined();
		expect(r2).toBeUndefined();

		// Blocked call (tool_call -> tool_execution_end with no tool_result) must not poison the next call
		await mockPi.emit("tool_execution_start", { toolCallId: "blocked", toolName: "bash" });
		await mockPi.emit(
			"tool_call",
			{ toolCallId: "blocked", toolName: "bash", input: { command: "rm -rf /" } },
			{ cwd: repoDir },
		);
		await mockPi.emit("tool_execution_end", { toolCallId: "blocked", toolName: "bash", isError: true });

		await mockPi.emit("tool_execution_start", { toolCallId: "c3", toolName: "bash" });
		await mockPi.emit(
			"tool_call",
			{ toolCallId: "c3", toolName: "bash", input: { command: "node c.mjs" } },
			{ cwd: repoDir },
		);
		writeFileSync(join(repoDir, "app.ts"), "export const version = 9;\nexport const name = 'app';\n");
		const r3 = await mockPi.emit("tool_result", { toolCallId: "c3", toolName: "bash", details: {} });
		await mockPi.emit("tool_execution_end", { toolCallId: "c3", toolName: "bash", isError: false });
		expect(getBashDiffPayload(r3?.details)?.files[0]?.path).toBe("app.ts");
	});

	it("skips nested codemode bash calls and honors disabledTools: ['bash']", async () => {
		const mockPi = createMockPi();
		await diffRendererExtension(mockPi.api as never);

		await mockPi.emit(
			"tool_call",
			{ toolCallId: "cm/1", parentToolCallId: "cm", toolName: "bash", input: { command: "node a.mjs" } },
			{ cwd: repoDir },
		);
		writeFileSync(join(repoDir, "app.ts"), "export const version = 11;\n");
		const nestedRes = await mockPi.emit("tool_result", {
			toolCallId: "cm/1",
			parentToolCallId: "cm",
			toolName: "bash",
			details: {},
		});
		expect(nestedRes).toBeUndefined();

		// disabledTools: ["bash"] registers no bash hooks or renderer
		writeFileSync(join(repoDir, "pi-diff.json"), JSON.stringify({ disabledTools: ["bash"] }));
		invalidatePiDiffConfig();
		const disabledPi = createMockPi();
		await diffRendererExtension(disabledPi.api as never);
		expect(disabledPi.handlers.has("tool_call")).toBe(false);
		expect(disabledPi.handlers.has("tool_result")).toBe(false);
		expect(disabledPi.toolRenderers).toHaveLength(0);
	});

	it("renders collapsed sync 1-line fg summary and expanded per-file diff with isolated lastComponent", async () => {
		const mockPi = createMockPi();
		await diffRendererExtension(mockPi.api as never);

		const snap = must(await capturePreBashSnapshot(repoDir), "renderer snapshot");
		writeFileSync(join(repoDir, "app.ts"), "export const version = 42;\nexport const name = 'app';\n");
		const payload = must(await computePostBashDiff(snap, "node patch.mjs"), "renderer payload");

		const baseLastComponents: unknown[] = [];
		const baseRenderer = {
			renderResult(_result: any, options: any, _theme: any, ctx: any) {
				baseLastComponents.push(ctx.lastComponent);
				const comp = ctx.lastComponent ?? {
					kind: "base",
					line: "",
					render() {
						return [this.line];
					},
					invalidate: () => {},
				};
				comp.line = options.expanded ? "bash stdout line" : "  ⎿  1 line · ◷ 0.1s";
				return comp;
			},
		};

		const resolved = mockPi.resolveRenderer("bash", baseRenderer);
		const theme = createMockTheme();
		const state: Record<string, unknown> = {};
		const invalidate = vi.fn();
		const toolResult = {
			content: [{ type: "text", text: "bash stdout line" }],
			details: { [BASH_DIFF_DETAILS_KEY]: payload },
		};

		// 1. Collapsed: strictly synchronous, single line, zero background ANSI codes, no invalidate
		const collapsed = resolved.renderResult(toolResult, { expanded: false, isPartial: false }, theme, {
			state,
			invalidate,
		});
		const ansiRe = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
		const collapsedLines = collapsed.render(100);
		expect(collapsedLines).toHaveLength(1);
		expect(collapsedLines[0].replace(ansiRe, "")).toContain("+1 -1 (1 file)");
		const bgAnsiRe = new RegExp(`${String.fromCharCode(27)}\\[(?:4[0-8]|10[0-7])`);
		expect(collapsedLines[0]).not.toMatch(bgAnsiRe);
		expect(invalidate).not.toHaveBeenCalled();

		// 2. Expanded: renders base output + diff, triggers async render -> invalidate
		const expanded = resolved.renderResult(toolResult, { expanded: true, isPartial: false }, theme, {
			state,
			invalidate,
		});
		const firstPass = expanded.render(100);
		expect(firstPass[0]).toBe("bash stdout line");

		await vi.waitFor(() => {
			expect(invalidate).toHaveBeenCalled();
		});

		const renderedAfterAsync = expanded.render(100).join("\n").replace(ansiRe, "");
		expect(renderedAfterAsync).toContain("app.ts");
		expect(renderedAfterAsync).toContain("version = 42");

		// 3. Round-trip back to collapsed: baseRenderer always receives its own isolated component
		resolved.renderResult(toolResult, { expanded: false, isPartial: false }, theme, { state, invalidate });
		expect(baseLastComponents[0]).toBeUndefined();
		expect((baseLastComponents[1] as any)?.kind).toBe("base");
		expect((baseLastComponents[2] as any)?.kind).toBe("base");

		// 4. Real pi-tui Text base row (right-padded to 80 cols) keeps summary on 1 line <= 80 cols
		const tuiTextBase = {
			renderResult() {
				return new TuiText("ok", 0, 0);
			},
		};
		const paddedComp = mockPi
			.resolveRenderer("bash", tuiTextBase)
			.renderResult(toolResult, { expanded: false, isPartial: false }, theme, { state: {}, invalidate });
		const paddedLines = paddedComp.render(80);
		expect(paddedLines).toHaveLength(1);
		expect(paddedLines[0].replace(ansiRe, "")).toContain("ok · +1 -1 (1 file)");
		expect(visibleWidth(paddedLines[0])).toBeLessThanOrEqual(80);

		// 5. Narrow terminal truncates baseLine instead of erasing diff summary or spilling to 2 lines
		const longBase = {
			renderResult() {
				return new TuiText("x".repeat(75), 0, 0);
			},
		};
		const narrowComp = mockPi
			.resolveRenderer("bash", longBase)
			.renderResult(toolResult, { expanded: false, isPartial: false }, theme, { state: {}, invalidate });
		const narrowLines = narrowComp.render(80);
		expect(narrowLines).toHaveLength(1);
		expect(narrowLines[0].replace(ansiRe, "")).toContain("+1 -1 (1 file)");
		expect(visibleWidth(narrowLines[0])).toBeLessThanOrEqual(80);

		// 6. Blank padded base line does not emit stray leading separator; ANSI-reset trailing spaces are trimmed
		const esc = String.fromCharCode(27);
		const blankBase = {
			renderResult: () => ({ render: () => ["     "], invalidate: () => {} }),
		};
		const blankLines = mockPi
			.resolveRenderer("bash", blankBase)
			.renderResult(toolResult, { expanded: false, isPartial: false }, theme, { state: {}, invalidate })
			.render(80);
		expect(blankLines).toHaveLength(1);
		expect(blankLines[0].replace(ansiRe, "")).toBe("+1 -1 (1 file)");

		const sgrPaddedBase = {
			renderResult: () => ({
				render: () => [`${esc}[38;2;200;200;200mok${" ".repeat(78)}${esc}[39m`],
				invalidate: () => {},
			}),
		};
		const sgrLines = mockPi
			.resolveRenderer("bash", sgrPaddedBase)
			.renderResult(toolResult, { expanded: false, isPartial: false }, theme, { state: {}, invalidate })
			.render(80);
		expect(sgrLines).toHaveLength(1);
		expect(sgrLines[0].replace(ansiRe, "")).toBe("ok · +1 -1 (1 file)");
		expect(visibleWidth(sgrLines[0])).toBeLessThanOrEqual(80);
	});
});
