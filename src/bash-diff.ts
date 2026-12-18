import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { type ParsedDiff, parseDiff } from "./core/diff.js";

// ---------------------------------------------------------------------------
// Constants & Types
// ---------------------------------------------------------------------------

export const BASH_DIFF_DETAILS_KEY = "__piDiff";
export const MAX_BASH_DIFF_FILES = 5;
export const BULK_CHANGE_THRESHOLD = 20;
export const MAX_BASH_DIFF_LINES_PER_FILE = 120;
export const MAX_BASH_DIFF_JSON_BYTES = 48 * 1024;
export const MAX_PRE_DIRTY_FILES = 20;
export const MAX_PRE_DIRTY_TOTAL_BYTES = 512 * 1024;
export const MAX_FILE_BYTES = 80 * 1024;

const GIT_TIMEOUT_MS = 2500;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8192;
const MAX_HASHABLE_OVERSIZE_BYTES = 2 * 1024 * 1024;

export type BashDiffFileStatus = "modified" | "added" | "deleted";

export interface BashDiffFileEntry {
	path: string;
	status: BashDiffFileStatus;
	added: number;
	removed: number;
	diff: ParsedDiff;
	truncatedLines?: number;
}

export interface BashDiffPayload {
	version: 1;
	kind: "diff" | "summary";
	files: BashDiffFileEntry[];
	totalFiles: number;
	totalAdded: number;
	totalRemoved: number;
	omittedFiles: number;
	ignoredFiles?: number;
	binaryFiles?: number;
	oversizeFiles?: number;
	note?: string;
}

export interface PreBashSnapshot {
	repoRoot: string;
	headSha: string | null;
	/** Repo-relative path -> sha256 / oversize fingerprint, or null if absent on disk. */
	dirtyHashes: Map<string, string | null>;
	/** Bounded pre-dirty UTF-8 texts for delta diffing when a dirty file is edited again. */
	dirtyTexts: Map<string, string>;
	/** Pre-dirty paths whose text was not cached (oversize, binary, or cache cap reached). */
	dirtyUncached: Set<string>;
	/** Lightweight fingerprints for ignored dirty paths so untouched lockfiles stay silent. */
	ignoredFingerprints: Map<string, string | null>;
}

const IGNORED_BASENAMES = new Set([
	"package-lock.json",
	"pnpm-lock.yaml",
	"yarn.lock",
	"bun.lock",
	"bun.lockb",
	"Cargo.lock",
	"Gemfile.lock",
	"poetry.lock",
	"uv.lock",
	"composer.lock",
	"Pipfile.lock",
	"go.sum",
	"flake.lock",
	"Podfile.lock",
	"Package.resolved",
	"shrinkwrap.yaml",
	"npm-shrinkwrap.json",
]);

const IGNORED_DIR_SEGMENTS = new Set([
	"node_modules",
	"dist",
	"build",
	".next",
	".nuxt",
	".svelte-kit",
	".turbo",
	".cache",
	".git",
	"coverage",
]);

const READ_ONLY_COMMANDS = new Set([
	"cat",
	"head",
	"tail",
	"ls",
	"ll",
	"la",
	"pwd",
	"echo",
	"printf",
	"which",
	"type",
	"wc",
	"sort",
	"cut",
	"tr",
	"grep",
	"egrep",
	"fgrep",
	"rg",
	"ag",
	"fd",
	"file",
	"stat",
	"du",
	"df",
	"printenv",
	"uname",
	"whoami",
	"id",
	"date",
	"true",
	"false",
	"test",
	"[",
	"diff",
	"cmp",
	"readlink",
	"realpath",
	"basename",
	"dirname",
	"nl",
	"bat",
	"tree",
	"jq",
]);

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
	"status",
	"diff",
	"log",
	"show",
	"rev-parse",
	"ls-files",
	"ls-tree",
	"cat-file",
	"blame",
	"describe",
	"shortlog",
	"rev-list",
	"merge-base",
	"name-rev",
	"symbolic-ref",
	"check-ignore",
	"for-each-ref",
]);

const GIT_VALUE_FLAGS = new Set([
	"-C",
	"-c",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--super-prefix",
	"--config-env",
]);

const GIT_HEAD_SWITCHING_SUBCOMMANDS = new Set([
	"checkout",
	"switch",
	"pull",
	"merge",
	"rebase",
	"reset",
	"cherry-pick",
	"am",
]);

const FIND_MUTATING_FLAGS = new Set([
	"-delete",
	"-exec",
	"-execdir",
	"-ok",
	"-okdir",
	"-fprint",
	"-fprint0",
	"-fprintf",
	"-fls",
]);

// ---------------------------------------------------------------------------
// Fast-path & Path/Content Filters
// ---------------------------------------------------------------------------

/**
 * Quote-aware splitter for simple single-line shell command lists (`&&`, `||`, `;`, `|`).
 * Returns null on unclosed quotes, backslashes outside single quotes, or any single `&`.
 */
function splitShellSegments(command: string): string[][] | null {
	const segments: string[][] = [];
	let currentSegment: string[] = [];
	let currentToken = "";
	let inToken = false;
	let quote: "'" | '"' | null = null;

	const flushToken = (): void => {
		if (inToken) {
			currentSegment.push(currentToken);
			currentToken = "";
			inToken = false;
		}
	};

	const flushSegment = (): boolean => {
		flushToken();
		if (currentSegment.length === 0) return false;
		segments.push(currentSegment);
		currentSegment = [];
		return true;
	};

	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (quote !== null) {
			if (ch === "\\" && quote === '"') return null;
			if (ch === quote) {
				quote = null;
			} else {
				currentToken += ch;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			inToken = true;
			continue;
		}
		if (ch === "\\") return null;
		if (ch === " " || ch === "\t") {
			flushToken();
			continue;
		}
		if (ch === ";") {
			if (!flushSegment()) return null;
			continue;
		}
		if (ch === "|") {
			if (!flushSegment()) return null;
			if (command[i + 1] === "|") i++;
			continue;
		}
		if (ch === "&") {
			// Only `&&` is a safe command separator; a lone `&` backgrounds a command.
			if (command[i + 1] !== "&") return null;
			if (!flushSegment()) return null;
			i++;
			continue;
		}
		currentToken += ch;
		inToken = true;
	}

	if (quote !== null) return null;
	if (!flushSegment()) return null;
	return segments;
}

/**
 * Conservative fast-path to skip git snapshotting on obvious read-only commands.
 * Any ambiguity (redirection, command substitution, unknown command, multiline,
 * background `&`, or complex escaping) returns false so edits are never missed.
 */
export function isLikelyReadOnlyBashCommand(command: string): boolean {
	const trimmed = command.trim();
	if (!trimmed) return true;
	if (/[\r\n`]|\$\(|<<|<\(|>\(/.test(trimmed)) return false;

	// Strip only harmless stderr-to-stdout / stderr-to-null redirections before rejecting any `>`.
	const withoutHarmlessStderr = trimmed.replace(/(?:^|\s)2>(?:&1|\/dev\/null)(?=\s|$)/g, " ");
	if (/[>]/.test(withoutHarmlessStderr)) return false;

	const segments = splitShellSegments(withoutHarmlessStderr);
	if (!segments) return false;
	for (const tokens of segments) {
		if (!isReadOnlyTokens(tokens)) return false;
	}
	return true;
}

function stripLeadingEnvAssignments(tokens: string[]): { cmd: string; args: string[] } | null {
	let index = 0;
	while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) {
		index++;
	}
	if (index >= tokens.length) return null;
	return { cmd: tokens[index], args: tokens.slice(index + 1) };
}

function isReadOnlyTokens(tokens: string[]): boolean {
	const parsed = stripLeadingEnvAssignments(tokens);
	if (!parsed) return false;
	const { cmd, args } = parsed;

	if (cmd === "git") return isReadOnlyGitArgs(args);
	if (cmd === "find") return args.every((arg) => !FIND_MUTATING_FLAGS.has(arg));
	if (cmd === "sort") {
		return args.every((arg) => !/^-[^-]*o/.test(arg) && arg !== "--output" && !arg.startsWith("--output="));
	}
	if (cmd === "tree") {
		return args.every((arg) => !/^-[^-]*o/.test(arg));
	}
	if (cmd === "fd") {
		return args.every(
			(arg) =>
				!/^-[^-]*[xX]/.test(arg) &&
				arg !== "--exec" &&
				!arg.startsWith("--exec=") &&
				arg !== "--exec-batch" &&
				!arg.startsWith("--exec-batch="),
		);
	}
	if (cmd === "rg") {
		return args.every((arg) => arg !== "--pre" && !arg.startsWith("--pre="));
	}
	return READ_ONLY_COMMANDS.has(cmd);
}

function extractGitSubcommand(args: string[]): { subcommand: string; hasUnsafeGlobalFlag: boolean } | null {
	let index = 0;
	let hasUnsafeGlobalFlag = false;
	while (index < args.length) {
		const token = args[index];
		if (!token.startsWith("-")) {
			return { subcommand: token, hasUnsafeGlobalFlag };
		}
		if (token === "-c" || token === "--config-env" || token.startsWith("-c=") || token.startsWith("--config-env=")) {
			hasUnsafeGlobalFlag = true;
		}
		if (GIT_VALUE_FLAGS.has(token)) {
			index += 2;
			continue;
		}
		index++;
	}
	return null;
}

function isReadOnlyGitArgs(args: string[]): boolean {
	const extracted = extractGitSubcommand(args);
	if (!extracted || extracted.hasUnsafeGlobalFlag) return false;
	if (!READ_ONLY_GIT_SUBCOMMANDS.has(extracted.subcommand)) return false;
	return args.every((arg) => arg !== "--output" && !arg.startsWith("--output="));
}

export function shouldIgnoreBashDiffPath(relPath: string): boolean {
	const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
	if (!normalized) return true;
	if (IGNORED_BASENAMES.has(basename(normalized))) return true;
	const parts = normalized.split("/");
	// Check directory segments (all except the final filename).
	for (let i = 0; i < parts.length - 1; i++) {
		if (IGNORED_DIR_SEGMENTS.has(parts[i])) return true;
	}
	return false;
}

export function isBinaryBuffer(buf: Buffer): boolean {
	const limit = Math.min(buf.length, BINARY_SNIFF_BYTES);
	for (let i = 0; i < limit; i++) {
		if (buf[i] === 0) return true;
	}
	return false;
}

// ---------------------------------------------------------------------------
// Payload Guard & Formatting Helpers
// ---------------------------------------------------------------------------

export function isBashDiffPayload(value: unknown): value is BashDiffPayload {
	if (!value || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return (
		record.version === 1 &&
		(record.kind === "diff" || record.kind === "summary") &&
		Array.isArray(record.files) &&
		typeof record.totalFiles === "number" &&
		typeof record.totalAdded === "number" &&
		typeof record.totalRemoved === "number" &&
		typeof record.omittedFiles === "number"
	);
}

export function getBashDiffPayload(details: unknown): BashDiffPayload | undefined {
	if (!details || typeof details !== "object") return undefined;
	const raw = (details as Record<string, unknown>)[BASH_DIFF_DETAILS_KEY];
	return isBashDiffPayload(raw) ? raw : undefined;
}

// ---------------------------------------------------------------------------
// Git & File Snapshotting
// ---------------------------------------------------------------------------

interface GitExecResult {
	ok: boolean;
	stdout: Buffer;
}

function execGit(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): Promise<GitExecResult> {
	return new Promise((resolve) => {
		execFile(
			"git",
			args,
			{
				cwd,
				encoding: "buffer",
				maxBuffer: GIT_MAX_BUFFER,
				timeout: timeoutMs,
				env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
			},
			(error, stdout) => {
				if (error) {
					resolve({ ok: false, stdout: Buffer.alloc(0) });
					return;
				}
				resolve({ ok: true, stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout) });
			},
		);
	});
}

function parseStatusPorcelainZ(stdout: Buffer): string[] {
	if (stdout.length === 0) return [];
	const tokens = stdout.toString("utf8").split("\0");
	const paths: string[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (!token || token.length < 4) continue;
		const x = token[0];
		const y = token[1];
		const filePath = token.slice(3);
		if (filePath) paths.push(filePath);
		// Renamed / copied porcelain -z entries emit a second NUL-terminated original path.
		if (x === "R" || x === "C" || y === "R" || y === "C") {
			const originalPath = tokens[i + 1];
			if (originalPath) paths.push(originalPath);
			i++;
		}
	}
	return paths;
}

function parseNulPathList(stdout: Buffer): string[] {
	if (stdout.length === 0) return [];
	return stdout
		.toString("utf8")
		.split("\0")
		.filter((entry) => entry.length > 0);
}

function sha256Hex(buf: Buffer): string {
	return createHash("sha256").update(buf).digest("hex");
}

interface DiskFileProbe {
	kind: "missing" | "nonfile" | "file" | "oversize";
	hash: string | null;
	buffer: Buffer | null;
}

async function probeDiskFile(absPath: string): Promise<DiskFileProbe> {
	try {
		const stats = await lstat(absPath);
		if (!stats.isFile()) {
			return { kind: "nonfile", hash: null, buffer: null };
		}
		if (stats.size > MAX_FILE_BYTES) {
			if (stats.size <= MAX_HASHABLE_OVERSIZE_BYTES) {
				const buf = await readFile(absPath);
				return { kind: "oversize", hash: `oversize:${stats.size}:${sha256Hex(buf)}`, buffer: null };
			}
			return { kind: "oversize", hash: `oversize:${stats.size}:${stats.mtimeMs}`, buffer: null };
		}
		const buf = await readFile(absPath);
		return { kind: "file", hash: sha256Hex(buf), buffer: buf };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") {
			return { kind: "missing", hash: null, buffer: null };
		}
		return { kind: "nonfile", hash: null, buffer: null };
	}
}

async function probeIgnoredFingerprint(absPath: string): Promise<string | null> {
	try {
		const stats = await lstat(absPath);
		if (!stats.isFile()) return null;
		return `${stats.size}:${stats.mtimeMs}`;
	} catch {
		return null;
	}
}

export async function capturePreBashSnapshot(cwd: string): Promise<PreBashSnapshot | null> {
	const topLevel = await execGit(cwd, ["rev-parse", "--show-toplevel"]);
	if (!topLevel.ok) return null;
	const repoRoot = topLevel.stdout.toString("utf8").trim();
	if (!repoRoot) return null;

	const [headRes, statusRes] = await Promise.all([
		execGit(repoRoot, ["rev-parse", "--verify", "HEAD"]),
		execGit(repoRoot, ["status", "--porcelain=v1", "-z", "-uall"]),
	]);
	if (!statusRes.ok) return null;

	const headSha = headRes.ok ? headRes.stdout.toString("utf8").trim() || null : null;
	const dirtyPaths = [...new Set(parseStatusPorcelainZ(statusRes.stdout))];

	const dirtyHashes = new Map<string, string | null>();
	const dirtyTexts = new Map<string, string>();
	const dirtyUncached = new Set<string>();
	const ignoredFingerprints = new Map<string, string | null>();
	let cachedBytes = 0;

	for (const relPath of dirtyPaths) {
		const absPath = join(repoRoot, relPath);
		if (shouldIgnoreBashDiffPath(relPath)) {
			ignoredFingerprints.set(relPath, await probeIgnoredFingerprint(absPath));
			continue;
		}

		const probe = await probeDiskFile(absPath);
		if (probe.kind === "nonfile") continue;
		dirtyHashes.set(relPath, probe.hash);

		if (probe.kind === "missing") continue;
		if (probe.kind === "oversize" || !probe.buffer || isBinaryBuffer(probe.buffer)) {
			dirtyUncached.add(relPath);
			continue;
		}
		if (dirtyTexts.size < MAX_PRE_DIRTY_FILES && cachedBytes + probe.buffer.length <= MAX_PRE_DIRTY_TOTAL_BYTES) {
			dirtyTexts.set(relPath, probe.buffer.toString("utf8"));
			cachedBytes += probe.buffer.length;
		} else {
			dirtyUncached.add(relPath);
		}
	}

	return {
		repoRoot,
		headSha,
		dirtyHashes,
		dirtyTexts,
		dirtyUncached,
		ignoredFingerprints,
	};
}

// ---------------------------------------------------------------------------
// Post-Bash Per-Call Diff Computation
// ---------------------------------------------------------------------------

function extractGitSubcommandsFromCommand(command: string): string[] | null {
	const lines = command
		.split(/[\r\n]+/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith("#"));
	const subcommands: string[] = [];
	for (const line of lines) {
		const segments = splitShellSegments(line);
		if (!segments) return null;
		for (const tokens of segments) {
			const parsed = stripLeadingEnvAssignments(tokens);
			if (!parsed || parsed.cmd !== "git") continue;
			const extracted = extractGitSubcommand(parsed.args);
			if (extracted) subcommands.push(extracted.subcommand);
		}
	}
	return subcommands;
}

function isPureOrEditGitCommitCommand(command: string): boolean {
	const subcommands = extractGitSubcommandsFromCommand(command);
	if (!subcommands) {
		// Complex shell syntax (heredoc/escaping): fall back to conservative suppression on HEAD move.
		return false;
	}
	const hasCommit = subcommands.includes("commit");
	const hasHeadSwitch = subcommands.some((sub) => GIT_HEAD_SWITCHING_SUBCOMMANDS.has(sub));
	return hasCommit && !hasHeadSwitch;
}

async function listHeadDeltaPaths(
	repoRoot: string,
	preHead: string | null,
	postHead: string | null,
): Promise<string[]> {
	if (!postHead) return [];
	if (preHead) {
		const res = await execGit(repoRoot, ["diff", "--name-only", "-z", preHead, postHead]);
		return res.ok ? parseNulPathList(res.stdout) : [];
	}
	const res = await execGit(repoRoot, ["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", "-z", postHead]);
	return res.ok ? parseNulPathList(res.stdout) : [];
}

type GitBlobProbe = { kind: "missing" } | { kind: "oversize"; size: number } | { kind: "blob"; buffer: Buffer };

async function probeGitBlob(repoRoot: string, ref: string | null, relPath: string): Promise<GitBlobProbe> {
	if (!ref) return { kind: "missing" };
	const sizeRes = await execGit(repoRoot, ["cat-file", "-s", `${ref}:${relPath}`]);
	if (!sizeRes.ok) return { kind: "missing" };
	const size = Number.parseInt(sizeRes.stdout.toString("utf8").trim(), 10);
	if (!Number.isFinite(size) || size > MAX_FILE_BYTES) {
		return { kind: "oversize", size: Number.isFinite(size) ? size : MAX_FILE_BYTES + 1 };
	}
	const showRes = await execGit(repoRoot, ["show", `${ref}:${relPath}`]);
	if (!showRes.ok) return { kind: "oversize", size };
	return { kind: "blob", buffer: showRes.stdout };
}

interface RawChangedFile {
	path: string;
	status: BashDiffFileStatus;
	oldText: string;
	newText: string;
}

export async function computePostBashDiff(preSnap: PreBashSnapshot, command: string): Promise<BashDiffPayload | null> {
	const [postHeadRes, postStatusRes] = await Promise.all([
		execGit(preSnap.repoRoot, ["rev-parse", "--verify", "HEAD"]),
		execGit(preSnap.repoRoot, ["status", "--porcelain=v1", "-z", "-uall"]),
	]);
	if (!postStatusRes.ok) return null;

	const postHeadSha = postHeadRes.ok ? postHeadRes.stdout.toString("utf8").trim() || null : null;
	const headChanged = preSnap.headSha !== postHeadSha;

	if (headChanged) {
		// Suppress branch switches, pulls, merges, rebases, resets, and checkouts.
		if (!isPureOrEditGitCommitCommand(command)) {
			return null;
		}
	}

	const postDirtyPaths = parseStatusPorcelainZ(postStatusRes.stdout);
	const candidateSet = new Set<string>([...preSnap.dirtyHashes.keys(), ...postDirtyPaths]);
	if (headChanged) {
		for (const p of await listHeadDeltaPaths(preSnap.repoRoot, preSnap.headSha, postHeadSha)) {
			candidateSet.add(p);
		}
	}

	if (candidateSet.size === 0) return null;

	const candidatePaths = [...candidateSet].sort();
	const changedFiles: RawChangedFile[] = [];
	let ignoredFiles = 0;
	let binaryFiles = 0;
	let oversizeFiles = 0;
	let bulkExtraChanged = 0;

	for (const relPath of candidatePaths) {
		const absPath = join(preSnap.repoRoot, relPath);
		if (shouldIgnoreBashDiffPath(relPath)) {
			const postFp = await probeIgnoredFingerprint(absPath);
			const preFp = preSnap.ignoredFingerprints.get(relPath) ?? null;
			if (preSnap.ignoredFingerprints.has(relPath)) {
				if (postFp !== preFp) ignoredFiles++;
			} else if (postFp !== null) {
				ignoredFiles++;
			}
			continue;
		}

		const postProbe = await probeDiskFile(absPath);
		if (postProbe.kind === "nonfile") continue;

		const wasPreDirty = preSnap.dirtyHashes.has(relPath);
		let preExisted = false;
		let preOversize = false;
		let preBinary = false;
		let preText: string | null = null;

		if (wasPreDirty) {
			const preHash = preSnap.dirtyHashes.get(relPath) ?? null;
			if (preHash === postProbe.hash) continue;
			preExisted = preHash !== null;
			if (preSnap.dirtyTexts.has(relPath)) {
				preText = preSnap.dirtyTexts.get(relPath) ?? "";
			} else if (preExisted && preSnap.dirtyUncached.has(relPath)) {
				// Pre-dirty file exceeded cache/size limits or was binary.
				preOversize = true;
			}
		} else {
			const preBlob = await probeGitBlob(preSnap.repoRoot, preSnap.headSha, relPath);
			if (preBlob.kind === "missing") {
				if (postProbe.kind === "missing") continue;
				preExisted = false;
				preText = "";
			} else if (preBlob.kind === "oversize") {
				preExisted = true;
				preOversize = true;
			} else {
				const preHash = sha256Hex(preBlob.buffer);
				if (preHash === postProbe.hash) continue;
				preExisted = true;
				if (isBinaryBuffer(preBlob.buffer)) {
					preBinary = true;
				} else {
					preText = preBlob.buffer.toString("utf8");
				}
			}
		}

		// From here we know the file's content actually changed during this bash call.
		const postBinary = postProbe.buffer !== null && isBinaryBuffer(postProbe.buffer);
		if (preBinary || postBinary) {
			binaryFiles++;
			continue;
		}

		if (preOversize || postProbe.kind === "oversize") {
			oversizeFiles++;
			continue;
		}

		if (changedFiles.length >= BULK_CHANGE_THRESHOLD) {
			bulkExtraChanged++;
			continue;
		}

		const oldText = preText ?? "";
		const newText = postProbe.buffer ? postProbe.buffer.toString("utf8") : "";
		if (oldText === newText) continue;

		const postExists = postProbe.kind === "file";
		const status: BashDiffFileStatus =
			!preExisted && postExists ? "added" : preExisted && !postExists ? "deleted" : "modified";
		changedFiles.push({ path: relPath, status, oldText, newText });
	}

	const totalChangedTextFiles = changedFiles.length + bulkExtraChanged;
	if (totalChangedTextFiles === 0) {
		return null;
	}

	if (totalChangedTextFiles > BULK_CHANGE_THRESHOLD) {
		return {
			version: 1,
			kind: "summary",
			files: [],
			totalFiles: totalChangedTextFiles,
			totalAdded: 0,
			totalRemoved: 0,
			omittedFiles: totalChangedTextFiles,
			...(ignoredFiles > 0 ? { ignoredFiles } : {}),
			...(binaryFiles > 0 ? { binaryFiles } : {}),
			...(oversizeFiles > 0 ? { oversizeFiles } : {}),
			note: `bulk change (${totalChangedTextFiles} files)`,
		};
	}

	let totalAdded = 0;
	let totalRemoved = 0;
	const entries: BashDiffFileEntry[] = [];

	for (let i = 0; i < changedFiles.length; i++) {
		const item = changedFiles[i];
		const parsed = parseDiff(item.oldText, item.newText, 3);
		totalAdded += parsed.added;
		totalRemoved += parsed.removed;

		if (i < MAX_BASH_DIFF_FILES) {
			const truncatedLines =
				parsed.lines.length > MAX_BASH_DIFF_LINES_PER_FILE ? parsed.lines.length - MAX_BASH_DIFF_LINES_PER_FILE : 0;
			const keptLines = truncatedLines > 0 ? parsed.lines.slice(0, MAX_BASH_DIFF_LINES_PER_FILE) : parsed.lines;
			const keptChars = keptLines.reduce((sum, line) => sum + line.content.length, 0);
			entries.push({
				path: item.path,
				status: item.status,
				added: parsed.added,
				removed: parsed.removed,
				diff: {
					lines: keptLines,
					added: parsed.added,
					removed: parsed.removed,
					chars: keptChars,
				},
				...(truncatedLines > 0 ? { truncatedLines } : {}),
			});
		}
	}

	const payload: BashDiffPayload = {
		version: 1,
		kind: entries.length > 0 ? "diff" : "summary",
		files: entries,
		totalFiles: changedFiles.length,
		totalAdded,
		totalRemoved,
		omittedFiles: Math.max(0, changedFiles.length - entries.length),
		...(ignoredFiles > 0 ? { ignoredFiles } : {}),
		...(binaryFiles > 0 ? { binaryFiles } : {}),
		...(oversizeFiles > 0 ? { oversizeFiles } : {}),
	};

	return enforcePayloadByteBudget(payload);
}

function enforcePayloadByteBudget(payload: BashDiffPayload): BashDiffPayload {
	while (Buffer.byteLength(JSON.stringify(payload), "utf8") > MAX_BASH_DIFF_JSON_BYTES && payload.files.length > 0) {
		const last = payload.files[payload.files.length - 1];
		if (last.diff.lines.length > 20) {
			const nextLen = Math.floor(last.diff.lines.length / 2);
			const dropped = last.diff.lines.length - nextLen;
			last.diff = {
				...last.diff,
				lines: last.diff.lines.slice(0, nextLen),
				chars: last.diff.lines.slice(0, nextLen).reduce((sum, line) => sum + line.content.length, 0),
			};
			last.truncatedLines = (last.truncatedLines ?? 0) + dropped;
		} else {
			payload.files.pop();
			payload.omittedFiles++;
		}
	}
	if (payload.files.length === 0) {
		payload.kind = "summary";
	}
	return payload;
}
