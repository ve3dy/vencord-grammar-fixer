/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { DATA_DIR } from "@main/utils/constants";
import { type ChildProcessWithoutNullStreams, spawn } from "child_process";
import { createHash, randomUUID } from "crypto";
import { app } from "electron";
import { accessSync, constants as fsConstants, readdirSync, statSync } from "fs";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "fs/promises";
import { homedir, tmpdir } from "os";
import { delimiter, dirname, join } from "path";
import { StringDecoder } from "string_decoder";

import type { LoginContext, OAuthCredentials, OAuthProvider } from "./types";
import { decodeJwt, sleep } from "./util";

// Official Google Antigravity CLI (`agy`) over the Agent Client Protocol (ACP) stdio transport.
// Ported from oh-my-pi's `antigravity-cli` provider and adapted for Electron's main process.

const AGY_OAUTH_CLIENT_ID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
const TOKEN_REL_PATH = join("antigravity-cli", "antigravity-oauth-token");
const AGENT_NAME = "grammar-fixer";
const AGENT_DEFINITION = [
    "---",
    `name: ${AGENT_NAME}`,
    "description: Stateless text completion without tools.",
    "mainAgent: true",
    "subagent: false",
    "tools: []",
    "inheritCustomizations: false",
    "excludeDefaultComponents: true",
    "---",
    ""
].join("\n");

const PROBE_TIMEOUT_MS = 5_000;
const LOGIN_START_TIMEOUT_MS = 30_000;
const LOGIN_FINISH_TIMEOUT_MS = 60_000;
const RPC_SETUP_TIMEOUT_MS = 30_000;
const CLOSE_SESSION_TIMEOUT_MS = 2_000;
const CANCEL_GRACE_MS = 1_500;
const IDLE_STOP_MS = 5 * 60_000;
const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const MAX_AUTH_OUTPUT_BYTES = 64 * 1024;
const MAX_STDERR_CHARS = 4_096;
const AUTH_RETRY_WINDOW_MS = 2_000;
const AUTH_RETRY_DELAY_MS = 250;

const CHROMIUM_NOISE_LINE = "Opening in existing browser session.";
const LOWEST_EFFORTS = ["off", "none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const EFFORT_SUFFIX = /^(.+)-(off|none|minimal|low|medium|high|xhigh|max)$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const THOUGHT_CONFIG_IDS = new Set(["thought_level", "thinking_level", "reasoning_effort"]);

// agy >= 1.5.14 retries silently and ends a failed turn with one "⚠ <error>" line; older builds stream retry lines
const FINAL_NOTICE = /^\s*⚠\uFE0F?[^\S\n]*([^\n]+?)\s*$/;
const RETRY_NOTICE = /(?:^|\n)[^\S\n]*(?:⚠\uFE0F?[^\S\n]*)?API error \(attempt \d+\):[^\S\n]*([^\n]+)/g;

const MODELS = [
    { id: "gemini-4-neon", name: "Gemini 4 Neon" },
    { id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
    { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
    { id: "gemini-4-argon", name: "Gemini 4 Argon" },
    { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
    { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
    { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
    { id: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" }
];

const stateRoot = () => join(DATA_DIR, "GrammarFixer", "antigravity-acp");

// --- Binary discovery & process helpers ---

let cachedBinary: string | undefined;

function expandHome(input: string) {
    if (input === "~") return homedir();
    if (input.startsWith("~/") || input.startsWith("~\\")) return join(homedir(), input.slice(2));
    return input;
}

function isExecutableFile(filePath: string) {
    try {
        if (!statSync(filePath).isFile()) return false;
        accessSync(filePath, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
        return true;
    } catch {
        return false;
    }
}

/** Lists versioned binaries installed under `<dir>/<version>/<bin>`, newest semver first */
function managedBinaries(dir: string, binName: string) {
    try {
        const versions = readdirSync(dir, { withFileTypes: true })
            .filter(entry => entry.isDirectory() && /^\d+\.\d+\.\d+/.test(entry.name))
            .map(entry => entry.name)
            .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        return versions.map(ver => join(dir, ver, binName));
    } catch {
        return [];
    }
}

function candidateBinaries(): string[] {
    const seen = new Set<string>();
    const list: string[] = [];
    const add = (p: string | undefined) => {
        if (!p) return;
        const expanded = expandHome(p.trim());
        if (expanded && !seen.has(expanded)) {
            seen.add(expanded);
            list.push(expanded);
        }
    };

    // 1. Explicit env overrides
    add(process.env.AGY_ACP_BIN);
    add(process.env.PI_AGY_PATH);

    // 2. PATH entries
    const pathEnv = process.env.PATH ?? process.env.Path ?? "";
    const names = process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy.bat", "agy"] : ["agy"];
    for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
        for (const bin of names) add(join(dir, bin));
    }

    // 3. Common install locations (Electron launched from GUI often inherits a minimal PATH)
    const home = homedir();
    if (process.platform === "win32") {
        add(join(home, ".local", "bin", "agy.exe"));
        add(join(home, ".local", "bin", "agy.cmd"));
        if (process.env.LOCALAPPDATA) add(join(process.env.LOCALAPPDATA, "Programs", "agy", "agy.exe"));
        if (process.env.APPDATA) add(join(process.env.APPDATA, "npm", "agy.cmd"));
        add(join(home, ".antigravity", "bin", "agy.exe"));
        for (const p of managedBinaries(join(home, ".omp", "antigravity-cli", "bin"), "agy.exe")) add(p);
    } else {
        add(join(home, ".local", "bin", "agy"));
        add("/opt/homebrew/bin/agy");
        add("/usr/local/bin/agy");
        add(join(home, ".antigravity", "bin", "agy"));
        add(join(home, ".gemini", "bin", "agy"));
        for (const p of managedBinaries(join(home, ".omp", "antigravity-cli", "bin"), "agy")) add(p);
    }

    return list;
}

function mergeNoProxy(existing: string | undefined) {
    const entries = (existing ?? "").split(",").map(s => s.trim()).filter(Boolean);
    for (const host of ["localhost", "127.0.0.1", "::1"]) {
        if (!entries.includes(host)) entries.push(host);
    }
    return entries.join(",");
}

/**
 * Env for agy child processes only: `SSH_TTY` selects isolated file-only credential
 * storage so GrammarFixer never reads or overwrites the user's global keychain or `~/.gemini`.
 */
function acpEnv(): NodeJS.ProcessEnv {
    const noProxy = mergeNoProxy(process.env.NO_PROXY ?? process.env.no_proxy);
    return {
        ...process.env,
        SSH_TTY: "vencord-grammar-fixer-file-auth",
        AGY_CLI_DISABLE_AUTO_UPDATE: "1",
        NO_PROXY: noProxy,
        no_proxy: noProxy
    };
}

function spawnBinary(binary: string, args: string[], options: { cwd?: string; env: NodeJS.ProcessEnv; detached?: boolean; }): ChildProcessWithoutNullStreams {
    const isWinCmd = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(binary);
    if (isWinCmd) {
        if (/["%\r\n]/.test(binary)) throw new Error("Antigravity CLI path contains unsupported characters");
        const comspec = process.env.ComSpec || "cmd.exe";
        return spawn(comspec, ["/d", "/s", "/e:on", "/v:off", "/c", `call "${binary}"`, ...args], {
            cwd: options.cwd,
            env: options.env,
            stdio: ["pipe", "pipe", "pipe"],
            shell: false,
            windowsHide: true,
            windowsVerbatimArguments: true
        });
    }

    return spawn(binary, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
        detached: options.detached ?? false
    });
}

function killProcessTree(child: ChildProcessWithoutNullStreams, force = false) {
    const { pid } = child;
    if (!pid || child.exitCode !== null || child.killed) return;

    if (process.platform === "win32") {
        try {
            const killer = spawn("taskkill", ["/PID", String(pid), "/T", ...(force ? ["/F"] : [])], { stdio: "ignore", windowsHide: true });
            killer.unref();
        } catch {
            try { child.kill(force ? "SIGKILL" : "SIGTERM"); } catch { }
        }
        return;
    }

    const sig = force ? "SIGKILL" : "SIGTERM";
    try {
        // Detached POSIX processes lead their own process group (-pid kills child + language server)
        process.kill(-pid, sig);
    } catch {
        try { child.kill(sig); } catch { }
    }
}

function probeBinary(candidate: string, signal?: AbortSignal): Promise<boolean> {
    if (!isExecutableFile(candidate)) return Promise.resolve(false);
    return new Promise<boolean>(resolve => {
        let settled = false;
        let stdout = "";
        let child: ChildProcessWithoutNullStreams;
        try {
            child = spawnBinary(candidate, ["acp", "--version"], { env: acpEnv() });
        } catch {
            resolve(false);
            return;
        }

        const finish = (ok: boolean) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            resolve(ok);
        };
        const onAbort = () => {
            killProcessTree(child, true);
            finish(false);
        };
        const timer = setTimeout(() => {
            killProcessTree(child, true);
            finish(false);
        }, PROBE_TIMEOUT_MS);

        signal?.addEventListener("abort", onAbort, { once: true });
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
            if (stdout.length < 256) stdout += chunk;
        });
        child.on("error", () => finish(false));
        child.on("exit", code => finish(code === 0 && /\d+\.\d+\.\d+/.test(stdout)));
    });
}

export async function resolveAgyBinary(signal?: AbortSignal): Promise<string> {
    if (cachedBinary && isExecutableFile(cachedBinary)) return cachedBinary;
    cachedBinary = undefined;

    for (const candidate of candidateBinaries()) {
        if (signal?.aborted) throw new Error("Request cancelled");
        if (await probeBinary(candidate, signal)) {
            cachedBinary = candidate;
            return candidate;
        }
    }

    throw new Error("Antigravity CLI (agy) wasn't found. Install it from https://antigravity.google (or set AGY_ACP_BIN) and try again.");
}

// --- Auth URL / code / credential helpers ---

/** Buffers streaming stdout/stderr from `agy acp --login` until a complete Google auth URL arrives */
export class AgyAuthUrlParser {
    private pending = "";

    push(chunk: string, end = false): string | undefined {
        this.pending += chunk;
        if (this.pending.length > MAX_AUTH_OUTPUT_BYTES)
            throw new Error("Antigravity CLI sign in output exceeded its limit");

        const match = /https:\/\/accounts\.google\.com\/[^\s\x1b]+(?=[\s\x1b])/.exec(this.pending + (end ? "\n" : ""));
        if (match) {
            let url: URL;
            try {
                url = new URL(match[0]);
            } catch {
                throw new Error("Antigravity CLI returned an invalid authorization URL");
            }
            if (url.searchParams.get("client_id") !== AGY_OAUTH_CLIENT_ID)
                throw new Error("Antigravity CLI returned an unexpected OAuth client");
            return url.href;
        }

        const newline = this.pending.lastIndexOf("\n");
        if (newline >= 0) this.pending = this.pending.slice(newline + 1);
        return undefined;
    }
}

export function parseAgyAuthCode(input: string): string {
    let code = input.trim();
    if (/^https?:\/\//i.test(code)) {
        try {
            code = new URL(code).searchParams.get("code") ?? "";
        } catch {
            code = "";
        }
    }
    if (!code || /[\r\n]/.test(code))
        throw new Error("Paste the authorization code or the callback URL containing a code");
    return code;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

function tokenIdentity(idToken: unknown): { email?: string; accountId?: string; } {
    if (typeof idToken !== "string") return {};
    const claims = decodeJwt(idToken);
    return {
        email: nonempty(claims.email) ? claims.email : undefined,
        accountId: nonempty(claims.sub) ? claims.sub : undefined
    };
}

export function parseStoredAgyCredentials(value: unknown): OAuthCredentials {
    const stored = isRecord(value) ? value : undefined;
    const token = isRecord(stored?.token) ? stored.token : undefined;
    if (stored?.auth_method !== "consumer")
        throw new Error("Antigravity CLI requires a consumer Google login; sign in again");

    const expires = typeof token?.expiry === "string" ? Date.parse(token.expiry) : Number.NaN;
    if (!nonempty(token?.access_token) || !Number.isFinite(expires) || expires <= 0)
        throw new Error("Antigravity CLI didn't export a valid access token; sign in again");
    if (!nonempty(token?.refresh_token))
        throw new Error("Antigravity CLI didn't export a refresh token; sign in again");

    const id = tokenIdentity(stored.id_token);
    const email = id.email ?? (nonempty(stored.id_token_email) ? stored.id_token_email : undefined);
    return {
        access: token.access_token,
        refresh: token.refresh_token,
        label: email,
        extra: {
            ...(id.accountId && { accountId: id.accountId }),
            expiry: new Date(expires).toISOString()
        }
    };
}

function accountKey(creds: OAuthCredentials) {
    const identity = creds.label
        ? `email:${creds.label.trim().toLowerCase()}`
        : creds.extra?.accountId
            ? `sub:${creds.extra.accountId}`
            : "default";
    return createHash("sha256").update(identity).digest("hex").slice(0, 16);
}

function credentialVersion(creds: OAuthCredentials) {
    return createHash("sha256")
        .update(JSON.stringify([creds.access, creds.refresh ?? "", creds.expires ?? 0, creds.label ?? ""]))
        .digest("hex");
}

let lastStagedKey: string | undefined;

async function stageAccountDir(creds: OAuthCredentials, version: string): Promise<string> {
    const accountDir = join(stateRoot(), accountKey(creds));
    const key = `${accountDir}:${version}`;
    if (lastStagedKey === key) return accountDir;

    const tokenFile = join(accountDir, TOKEN_REL_PATH);
    const agentFile = join(accountDir, "config", "agents", `${AGENT_NAME}.md`);
    const tempFile = `${tokenFile}.${randomUUID()}.tmp`;

    await mkdir(dirname(tokenFile), { recursive: true, mode: 0o700 });
    await mkdir(dirname(agentFile), { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
        await chmod(accountDir, 0o700).catch(() => { });
        await chmod(dirname(tokenFile), 0o700).catch(() => { });
    }

    // Preserve a fresher access token that agy already refreshed natively on disk for the same refresh token
    let alreadyFresh = false;
    if (creds.refresh) {
        try {
            const existing = JSON.parse(await readFile(tokenFile, "utf8"));
            const existingToken = isRecord(existing) && isRecord(existing.token) ? existing.token : undefined;
            const existingExpiry = typeof existingToken?.expiry === "string" ? Date.parse(existingToken.expiry) : Number.NaN;
            if (existingToken?.refresh_token === creds.refresh && nonempty(existingToken.access_token) && Number.isFinite(existingExpiry) && existingExpiry > Date.now() + 60_000) {
                alreadyFresh = true;
            }
        } catch { }
    }

    if (!alreadyFresh) {
        const expiry = creds.extra?.expiry ?? (creds.expires ? new Date(creds.expires).toISOString() : "1970-01-01T00:00:00.000Z");
        const payload = JSON.stringify({
            token: {
                access_token: creds.access,
                token_type: "Bearer",
                ...(creds.refresh && { refresh_token: creds.refresh }),
                expiry
            },
            auth_method: "consumer",
            ...(creds.label && { id_token_email: creds.label })
        });

        try {
            await writeFile(tempFile, payload, { mode: 0o600, flag: "wx" });
            await rename(tempFile, tokenFile);
        } finally {
            await rm(tempFile, { force: true }).catch(() => { });
        }
    }
    const existingAgent = await readFile(agentFile, "utf8").catch(() => undefined);
    if (existingAgent !== AGENT_DEFINITION) await writeFile(agentFile, AGENT_DEFINITION, { mode: 0o600 });

    lastStagedKey = key;
    return accountDir;
}

// --- Official `agy acp --login` (agy refreshes access tokens natively via refresh_token) ---

function withDeadline<T>(work: Promise<T>, signal: AbortSignal, ms: number, timeoutMessage: string): Promise<T> {
    const { promise, reject } = Promise.withResolvers<never>();
    const onAbort = () => reject(new Error("Sign in cancelled"));
    const timer = setTimeout(() => reject(new Error(timeoutMessage)), ms);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();

    return Promise.race([work, promise]).finally(() => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
    });
}

async function loginWithAgy(ctx: LoginContext): Promise<OAuthCredentials> {
    const binary = await resolveAgyBinary(ctx.signal);
    const loginDir = await mkdtemp(join(tmpdir(), "grammar-fixer-agy-login-"));
    if (process.platform !== "win32") await chmod(loginDir, 0o700).catch(() => { });

    let child: ChildProcessWithoutNullStreams | undefined;
    const onAbort = () => { if (child) killProcessTree(child, true); };
    ctx.signal.addEventListener("abort", onAbort, { once: true });

    try {
        if (ctx.signal.aborted) throw new Error("Sign in cancelled");
        // Omit --app-data-dir so agy writes to its default relative subdirectory `<loginDir>/antigravity-cli`
        child = spawnBinary(binary, [
            "acp",
            "--login",
            "--gemini-dir",
            loginDir
        ], { env: acpEnv(), detached: process.platform !== "win32" });
        child.stdin.on("error", () => { });

        const urlDeferred = Promise.withResolvers<string>();
        const exitDeferred = Promise.withResolvers<number>();
        urlDeferred.promise.catch(() => { });
        exitDeferred.promise.catch(() => { });
        let foundUrl = false;

        const watchStream = (stream: NodeJS.ReadableStream) => {
            const parser = new AgyAuthUrlParser();
            const decoder = new StringDecoder("utf8");
            stream.on("data", (chunk: Buffer) => {
                if (foundUrl) return;
                try {
                    const url = parser.push(decoder.write(chunk));
                    if (url) {
                        foundUrl = true;
                        urlDeferred.resolve(url);
                    }
                } catch (err) {
                    foundUrl = true;
                    urlDeferred.reject(err);
                }
            });
            stream.on("end", () => {
                if (foundUrl) return;
                try {
                    const url = parser.push(decoder.end(), true);
                    if (url) {
                        foundUrl = true;
                        urlDeferred.resolve(url);
                    }
                } catch (err) {
                    foundUrl = true;
                    urlDeferred.reject(err);
                }
            });
        };

        watchStream(child.stdout);
        watchStream(child.stderr);
        child.on("error", err => {
            urlDeferred.reject(err);
            exitDeferred.reject(err);
        });
        child.on("exit", code => {
            if (!foundUrl) urlDeferred.reject(new Error("Antigravity CLI exited before producing a sign in URL"));
            exitDeferred.resolve(code ?? 1);
        });

        const authUrl = await withDeadline(urlDeferred.promise, ctx.signal, LOGIN_START_TIMEOUT_MS, "Antigravity CLI sign in timed out while starting");
        const pasted = await ctx.prompt("Sign in with Google, then paste the authorization code or callback URL.", authUrl);
        const code = parseAgyAuthCode(pasted);

        child.stdin.write(`${code}\n`);
        child.stdin.end();

        const exitCode = await withDeadline(exitDeferred.promise, ctx.signal, LOGIN_FINISH_TIMEOUT_MS, "Antigravity CLI sign in timed out while finishing");
        if (exitCode !== 0) throw new Error("Antigravity CLI sign in failed, try signing in again");

        const tokenPath = join(loginDir, TOKEN_REL_PATH);
        const info = await stat(tokenPath).catch(() => undefined);
        if (!info || info.size > 1024 * 1024) throw new Error("Antigravity CLI didn't save credentials, try signing in again");
        const raw = JSON.parse(await readFile(tokenPath, "utf8"));
        return parseStoredAgyCredentials(raw);
    } finally {
        ctx.signal.removeEventListener("abort", onAbort);
        if (child) killProcessTree(child, true);
        await rm(loginDir, { recursive: true, force: true }).catch(() => { });
    }
}

async function handOffRefreshToAgy(creds: OAuthCredentials): Promise<OAuthCredentials> {
    if (!creds.refresh) throw new Error("Your Antigravity session expired, sign in again");
    return {
        ...creds,
        expires: undefined,
        extra: {
            ...creds.extra,
            expiry: creds.extra?.expiry ?? (creds.expires ? new Date(creds.expires).toISOString() : "1970-01-01T00:00:00.000Z")
        }
    };
}

// --- Pure Node.js NDJSON JSON-RPC 2.0 ACP client ---

class AcpRpcError extends Error {
    constructor(message: string, readonly code?: number) {
        super(message);
    }
}

interface ConfigOption {
    id: string;
    category?: string;
    type?: string;
    currentValue?: string;
    options?: { value: string; name?: string; }[];
}

interface SessionNewResult {
    sessionId: string;
    configOptions?: ConfigOption[];
    models?: { currentModelId?: string; availableModels?: { modelId: string; name?: string; }[]; };
}

interface SessionUpdateParams {
    sessionId?: string;
    update?: {
        sessionUpdate?: string;
        content?: { type?: string; text?: string; };
    };
}

/** Resolves the model ID and lowest thinking effort to configure on an ACP session */
export function resolveAcpModelSelection(requested: string, configOptions?: ConfigOption[]) {
    const modelOpt = configOptions?.find(o => o.type === "select" && (o.category === "model" || o.id === "model"));
    const thoughtOpt = configOptions?.find(o => o.type === "select" && (o.category === "thought_level" || THOUGHT_CONFIG_IDS.has(o.id)));
    const suffix = EFFORT_SUFFIX.exec(requested);
    const base = suffix ? suffix[1] : requested;
    const explicitEffort = suffix ? suffix[2] : undefined;

    let targetModel = requested;
    if (modelOpt?.options?.length) {
        const values = modelOpt.options.map(o => o.value);
        if (values.includes(requested)) {
            targetModel = requested;
        } else if (values.includes(base)) {
            targetModel = base;
        } else {
            const suffixed = LOWEST_EFFORTS.map(level => `${base}-${level}`).find(id => values.includes(id));
            if (!suffixed)
                throw new Error(`Model "${requested}" isn't available on your Antigravity account. Pick another model in GrammarFixer settings.`);
            targetModel = suffixed;
        }
    }

    return { modelOpt, thoughtOpt, targetModel, explicitEffort };
}

export function pickLowestEffort(thoughtOpt: ConfigOption | undefined, preferred?: string): string | undefined {
    const values = thoughtOpt?.options?.map(o => o.value);
    if (!values?.length) return undefined;
    if (preferred && values.includes(preferred)) return preferred;
    return LOWEST_EFFORTS.find(level => values.includes(level));
}

/** Strips agy retry notices and turns fatal agy `⚠ <error>` warning replies into errors */
export function extractAcpReply(rawText: string, userText = ""): string {
    const trimmed = rawText.trim();
    const userStartsWithWarning = userText.trimStart().startsWith("⚠");

    const finalMatch = !userStartsWithWarning ? FINAL_NOTICE.exec(trimmed) : null;
    if (finalMatch)
        throw new Error(`Antigravity ACP error: ${finalMatch[1].trim()}`);

    let lastNotice: string | undefined;
    const cleaned = rawText.replace(RETRY_NOTICE, (_, detail: string) => {
        lastNotice = detail.trim();
        return "";
    }).trim();

    if (!cleaned) {
        if (lastNotice) throw new Error(`Antigravity ACP error: ${lastNotice}`);
        throw new Error("Antigravity ACP didn't return any text");
    }

    const cleanedNotice = !userStartsWithWarning ? FINAL_NOTICE.exec(cleaned) : null;
    if (cleanedNotice)
        throw new Error(`Antigravity ACP error: ${cleanedNotice[1].trim()}`);

    return cleaned;
}

class AcpClient {
    readonly spawnedAt = Date.now();
    supportsSystemAppend = false;

    private child: ChildProcessWithoutNullStreams;
    private nextId = 1;
    private pending = new Map<number, { resolve(value: any): void; reject(err: Error): void; }>();
    private onUpdate?: (params: SessionUpdateParams) => void;
    private buffer = "";
    private stderrTail = "";
    private closed = false;
    private forceKillTimer?: NodeJS.Timeout;

    constructor(binary: string, readonly accountDir: string, readonly credVersion: string) {
        this.child = spawnBinary(binary, [
            "acp",
            "--stdio",
            "--agent",
            AGENT_NAME,
            "--gemini-dir",
            accountDir,
            "--include-default-customizations=false",
            "--disable-telemetry"
        ], {
            cwd: tmpdir(),
            env: acpEnv(),
            detached: process.platform !== "win32"
        });
        this.child.stdin.on("error", () => { });

        const decoder = new StringDecoder("utf8");
        this.child.stdout.on("data", (chunk: Buffer) => this.onStdout(decoder.write(chunk)));
        this.child.stdout.on("end", () => this.onStdout(decoder.end(), true));
        this.child.stderr.setEncoding("utf8");
        this.child.stderr.on("data", (chunk: string) => {
            this.stderrTail = (this.stderrTail + chunk).slice(-MAX_STDERR_CHARS);
        });
        this.child.on("error", err => {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") cachedBinary = undefined;
            this.failAll(err);
        });
        this.child.on("exit", (code, signal) => {
            const detail = this.stderrTail.trim();
            const reason = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
            this.failAll(new Error(`Antigravity ACP exited unexpectedly (${reason})${detail ? `: ${detail.slice(-300)}` : ""}`));
        });
    }

    get isAlive() {
        return !this.closed && this.child.exitCode === null && !this.child.killed;
    }

    setUpdateListener(listener?: (params: SessionUpdateParams) => void) {
        this.onUpdate = listener;
    }

    private onStdout(chunk: string, flush = false) {
        if (this.closed) return;
        this.buffer += chunk;
        if (Buffer.byteLength(this.buffer, "utf8") > MAX_FRAME_BYTES) {
            this.failAll(new Error("Antigravity ACP output exceeded frame size limit"));
            this.close(true);
            return;
        }

        let newline: number;
        while ((newline = this.buffer.indexOf("\n")) !== -1) {
            const line = this.buffer.slice(0, newline).replace(/\r$/, "");
            this.buffer = this.buffer.slice(newline + 1);
            this.handleLine(line);
        }
        if (flush && this.buffer.trim()) {
            this.handleLine(this.buffer.replace(/\r$/, ""));
            this.buffer = "";
        }
    }

    private handleLine(line: string) {
        const trimmed = line.trim();
        if (!trimmed || trimmed === CHROMIUM_NOISE_LINE) return;

        let msg: Record<string, any>;
        try {
            msg = JSON.parse(trimmed);
        } catch {
            this.failAll(new Error(`Antigravity ACP sent invalid JSON: ${trimmed.slice(0, 200)}`));
            this.close(true);
            return;
        }

        // Server-to-client request: refuse all tool permission prompts as defense in depth
        if ("id" in msg && typeof msg.method === "string") {
            if (msg.method === "session/request_permission") {
                this.writeMessage({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } });
            } else {
                this.writeMessage({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not supported" } });
            }
            return;
        }

        // Response to a client request
        if ("id" in msg && typeof msg.id === "number") {
            const waiter = this.pending.get(msg.id);
            if (!waiter) return;
            this.pending.delete(msg.id);
            if (msg.error) {
                const errMsg = typeof msg.error.message === "string" ? msg.error.message : JSON.stringify(msg.error);
                waiter.reject(new AcpRpcError(errMsg, typeof msg.error.code === "number" ? msg.error.code : undefined));
            } else {
                waiter.resolve(msg.result);
            }
            return;
        }

        // Streaming notification
        if (msg.method === "session/update" && isRecord(msg.params))
            this.onUpdate?.(msg.params as SessionUpdateParams);
    }

    private writeMessage(message: object) {
        if (!this.isAlive || this.child.stdin.destroyed || !this.child.stdin.writable) return false;
        try {
            this.child.stdin.write(`${JSON.stringify(message)}\n`);
            return true;
        } catch {
            return false;
        }
    }

    notify(method: string, params: object) {
        this.writeMessage({ jsonrpc: "2.0", method, params });
    }

    request<T = any>(method: string, params: object, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
        if (!this.isAlive) return Promise.reject(new Error("Antigravity ACP process is not running"));
        if (signal?.aborted) return Promise.reject(new Error("Request cancelled"));

        const id = this.nextId++;
        const { promise, resolve, reject } = Promise.withResolvers<T>();

        const cleanup = () => {
            this.pending.delete(id);
            if (timer) clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
        };
        const onAbort = () => {
            cleanup();
            reject(new Error("Request cancelled"));
        };
        const timer = timeoutMs
            ? setTimeout(() => {
                cleanup();
                reject(new Error(`Antigravity ACP timed out during ${method}`));
            }, timeoutMs)
            : undefined;

        signal?.addEventListener("abort", onAbort, { once: true });
        this.pending.set(id, {
            resolve(value) { cleanup(); resolve(value); },
            reject(err) { cleanup(); reject(err); }
        });

        if (!this.writeMessage({ jsonrpc: "2.0", id, method, params })) {
            cleanup();
            return Promise.reject(new Error("Couldn't write to Antigravity ACP"));
        }

        return promise;
    }

    async initialize(signal: AbortSignal) {
        const res = await this.request<{ protocolVersion?: number; agentCapabilities?: Record<string, any>; }>(
            "initialize",
            {
                protocolVersion: 1,
                clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
                clientInfo: { name: "vencord-grammar-fixer", title: "Vencord Grammar Fixer", version: "1.0.0" }
            },
            signal,
            RPC_SETUP_TIMEOUT_MS
        );
        if (res?.protocolVersion !== 1)
            throw new Error(`Unsupported Antigravity ACP protocol version: ${res?.protocolVersion ?? "unknown"}`);
        this.supportsSystemAppend = res.agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true;
    }

    private failAll(error: Error) {
        this.closed = true;
        if (this.forceKillTimer) {
            clearTimeout(this.forceKillTimer);
            this.forceKillTimer = undefined;
        }
        for (const waiter of this.pending.values()) waiter.reject(error);
        this.pending.clear();
    }

    close(force = false) {
        if (this.closed && !force) return;
        this.failAll(new Error("Antigravity ACP connection closed"));
        killProcessTree(this.child, force);
        if (!force && this.child.exitCode === null) {
            this.forceKillTimer = setTimeout(() => killProcessTree(this.child, true), CANCEL_GRACE_MS);
            this.forceKillTimer.unref();
        }
    }
}

// --- Warm process pool & lifecycle cleanup ---

let warmClient: AcpClient | undefined;
let idleTimer: NodeJS.Timeout | undefined;
let queue: Promise<unknown> = Promise.resolve();
let exitHookRegistered = false;

function cancelIdleStop() {
    if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
    }
}

function armIdleStop() {
    cancelIdleStop();
    if (!warmClient?.isAlive) return;
    idleTimer = setTimeout(() => {
        idleTimer = undefined;
        stopWarmClient(false);
    }, IDLE_STOP_MS);
    idleTimer.unref();
}

function stopWarmClient(force = false) {
    cancelIdleStop();
    const client = warmClient;
    warmClient = undefined;
    client?.close(force);
}

function ensureExitHooks() {
    if (exitHookRegistered) return;
    exitHookRegistered = true;
    app?.once?.("before-quit", () => stopWarmClient(true));
    process.once("exit", () => stopWarmClient(true));
}

async function acquireClient(accountDir: string, credVersion: string, signal: AbortSignal): Promise<AcpClient> {
    ensureExitHooks();
    cancelIdleStop();

    if (warmClient?.isAlive && warmClient.accountDir === accountDir && warmClient.credVersion === credVersion)
        return warmClient;

    stopWarmClient(false);
    const binary = await resolveAgyBinary(signal);
    const client = new AcpClient(binary, accountDir, credVersion);
    try {
        await client.initialize(signal);
    } catch (err) {
        client.close(true);
        throw err;
    }
    warmClient = client;
    return client;
}

async function cleanupConversationFiles(accountDir: string, sessionId: string) {
    if (!UUID_PATTERN.test(sessionId)) return;
    const base = join(accountDir, "antigravity-cli", "conversations", `${sessionId}.db`);
    await Promise.all([
        rm(base, { force: true }).catch(() => { }),
        rm(`${base}-wal`, { force: true }).catch(() => { }),
        rm(`${base}-shm`, { force: true }).catch(() => { }),
        rm(`${base}.checkpoints`, { force: true }).catch(() => { })
    ]);
}

function isAuthError(err: unknown) {
    return err instanceof AcpRpcError && (err.code === -32000 || /not logged in|not signed in|unauthenticated|authentication required|invalid_grant/i.test(err.message));
}

function hasModelRoster(created: SessionNewResult) {
    return Boolean(
        created.configOptions?.some(o => o.type === "select" && (o.category === "model" || o.id === "model") && o.options?.length)
        || created.models?.availableModels?.length
    );
}

async function runTurn(creds: OAuthCredentials, { model, system, text, signal }: { model: string; system: string; text: string; signal: AbortSignal; }): Promise<{ reply: string; cleanup(): Promise<void>; }> {
    const version = credentialVersion(creds);
    const accountDir = await stageAccountDir(creds, version);
    const client = await acquireClient(accountDir, version, signal);

    let sessionId: string | undefined;
    let promptSettled = true;
    try {
        const sessionParams: Record<string, unknown> = {
            cwd: tmpdir(),
            mcpServers: [],
            ...(client.supportsSystemAppend && {
                _meta: {
                    antigravity: {
                        systemPrompt: { append: system },
                        enabledTools: [],
                        eagerMcpServers: []
                    }
                }
            })
        };

        let created: SessionNewResult;
        try {
            created = await client.request<SessionNewResult>("session/new", sessionParams, signal, RPC_SETUP_TIMEOUT_MS);
        } catch (err) {
            // Brief startup race right after spawn while agy loads staged credentials
            if (isAuthError(err) && !/invalid_grant/i.test(err instanceof Error ? err.message : "") && Date.now() - client.spawnedAt < AUTH_RETRY_WINDOW_MS && client.isAlive) {
                await sleep(AUTH_RETRY_DELAY_MS, signal);
                created = await client.request<SessionNewResult>("session/new", sessionParams, signal, RPC_SETUP_TIMEOUT_MS);
            } else {
                throw err;
            }
        }

        // agy can open a session without any models when credentials are invalid/revoked or still initializing
        if (!hasModelRoster(created) && Date.now() - client.spawnedAt < AUTH_RETRY_WINDOW_MS && client.isAlive) {
            await client.request("session/close", { sessionId: created.sessionId }, undefined, CLOSE_SESSION_TIMEOUT_MS).catch(() => { });
            await cleanupConversationFiles(accountDir, created.sessionId);
            await sleep(AUTH_RETRY_DELAY_MS, signal);
            created = await client.request<SessionNewResult>("session/new", sessionParams, signal, RPC_SETUP_TIMEOUT_MS);
        }

        ({ sessionId } = created);
        if (!hasModelRoster(created)) {
            stopWarmClient(true);
            throw new Error("Antigravity ACP couldn't load any models for your account. Sign in again in GrammarFixer settings.");
        }

        let { configOptions } = created;
        const { modelOpt, targetModel, explicitEffort } = resolveAcpModelSelection(model, configOptions);

        if (modelOpt) {
            if (modelOpt.currentValue !== targetModel) {
                const updated = await client.request<{ configOptions?: ConfigOption[]; }>(
                    "session/set_config_option",
                    { sessionId, configId: modelOpt.id, value: targetModel },
                    signal,
                    RPC_SETUP_TIMEOUT_MS
                );
                if (updated?.configOptions?.length) ({ configOptions } = updated);
            }

            const { thoughtOpt } = resolveAcpModelSelection(targetModel, configOptions);
            const targetEffort = pickLowestEffort(thoughtOpt, explicitEffort);
            if (thoughtOpt && targetEffort && thoughtOpt.currentValue !== targetEffort) {
                await client.request(
                    "session/set_config_option",
                    { sessionId, configId: thoughtOpt.id, value: targetEffort },
                    signal,
                    RPC_SETUP_TIMEOUT_MS
                );
            }
        } else if (created.models?.availableModels?.length) {
            const available = created.models.availableModels.map(m => m.modelId);
            const suffix = EFFORT_SUFFIX.exec(model);
            const base = suffix ? suffix[1] : model;
            const target = available.includes(model)
                ? model
                : LOWEST_EFFORTS.map(level => `${base}-${level}`).find(id => available.includes(id)) ?? model;
            if (created.models.currentModelId !== target) {
                await client.request("session/set_model", { sessionId, modelId: target }, signal, RPC_SETUP_TIMEOUT_MS);
            }
        }

        let output = "";
        client.setUpdateListener(params => {
            if (params.sessionId !== sessionId) return;
            const { update } = params;
            if (update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && typeof update.content.text === "string")
                output += update.content.text;
        });

        const promptText = client.supportsSystemAppend ? text : `${system}\n\n${text}`;
        promptSettled = false;
        const promptPromise = client.request<{ stopReason?: string; }>(
            "session/prompt",
            { sessionId, prompt: [{ type: "text", text: promptText }] }
        );
        promptPromise.catch(() => { });

        const onAbort = () => {
            if (sessionId) client.notify("session/cancel", { sessionId });
        };
        signal.addEventListener("abort", onAbort, { once: true });

        try {
            if (signal.aborted) {
                onAbort();
                throw new Error("Request cancelled");
            }
            const aborted = Promise.withResolvers<never>();
            const rejectOnAbort = () => aborted.reject(new Error("Request cancelled"));
            signal.addEventListener("abort", rejectOnAbort, { once: true });
            try {
                await Promise.race([promptPromise, aborted.promise]);
                promptSettled = true;
            } finally {
                signal.removeEventListener("abort", rejectOnAbort);
            }
        } catch (err) {
            if (signal.aborted) {
                // Give agy a short window to acknowledge cancellation before killing the warm process
                const settled = await Promise.race([
                    promptPromise.then(() => true, () => true),
                    new Promise<boolean>(r => setTimeout(() => r(false), CANCEL_GRACE_MS))
                ]);
                promptSettled = settled;
            }
            throw err;
        } finally {
            signal.removeEventListener("abort", onAbort);
            client.setUpdateListener(undefined);
        }

        const reply = extractAcpReply(output, text);
        const closedSessionId = sessionId;
        return {
            reply,
            async cleanup() {
                if (closedSessionId && client.isAlive) {
                    await client.request("session/close", { sessionId: closedSessionId }, undefined, CLOSE_SESSION_TIMEOUT_MS).catch(() => { });
                }
                if (closedSessionId) await cleanupConversationFiles(accountDir, closedSessionId);
                armIdleStop();
            }
        };
    } catch (err) {
        if (isAuthError(err)) {
            lastStagedKey = undefined;
            stopWarmClient(true);
            throw new Error("Your Antigravity sign in expired or was revoked. Sign in again in GrammarFixer settings.");
        }
        if (!promptSettled || !client.isAlive) {
            lastStagedKey = undefined;
            stopWarmClient(true);
        }
        if (sessionId && client.isAlive && promptSettled) {
            await client.request("session/close", { sessionId }, undefined, CLOSE_SESSION_TIMEOUT_MS).catch(() => { });
        }
        if (sessionId) await cleanupConversationFiles(accountDir, sessionId);
        armIdleStop();
        throw err;
    }
}

export const googleAntigravity: OAuthProvider = {
    id: "google-antigravity",
    name: "Google Antigravity (ACP)",
    models: MODELS,
    defaultModel: "gemini-4-neon",

    login: loginWithAgy,
    refresh: handOffRefreshToAgy,

    complete(creds, req) {
        // Serialize requests onto the warm ACP process; teardown runs on the queue tail after the reply resolves
        let teardown: Promise<void> = Promise.resolve();
        const run = queue.catch(() => { }).then(async () => {
            const { reply, cleanup } = await runTurn(creds, req);
            teardown = cleanup();
            return reply;
        });
        queue = run.then(() => teardown, () => teardown);
        return run;
    },

    async onSignOut() {
        lastStagedKey = undefined;
        stopWarmClient(true);
        await rm(stateRoot(), { recursive: true, force: true }).catch(() => { });
    }
};
