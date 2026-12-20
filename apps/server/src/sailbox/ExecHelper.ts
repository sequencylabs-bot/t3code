// oxlint-disable effecttsgo/node-builtin-import -- spawns external execution helper and MCP-only HTTP listener directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  ANTIGRAVITY_DEFAULT_MODEL,
  type CheckpointScopeId,
  type CustomModelSetting,
  type ModelCapabilities,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  ProviderSetupError,
  type ProviderThreadId,
  type RunId,
  type ServerProviderModel,
  type ThreadId,
} from "@t3tools/contracts";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { providerModelsFromSettings } from "@t3tools/provider-core/server/snapshotProbe";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import type { AgentScopeCommand } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";

export type ExecHelperAgent = "claude" | "codex" | "antigravity";

export class ExecHelperError extends Schema.TaggedError<ExecHelperError>()("ExecHelperError", {
  subcommand: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return this.detail;
  }
}

const isHelperError = Schema.is(ExecHelperError);
const MCP_METHODS = new Set(["GET", "POST", "DELETE"]);
const MCP_UPLOAD_RE = /^\/api\/attachments\/upload\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const AGENT_FOR: Record<string, ExecHelperAgent> = {
  claudeAgent: "claude",
  claude: "claude",
  codex: "codex",
  antigravity: "antigravity",
  acp: "antigravity",
};
const HOME_ENV_FOR: Record<string, string> = {
  claudeAgent: "CLAUDE_CONFIG_DIR",
  codex: "CODEX_HOME",
  antigravity: "GEMINI_HOME",
};
const cwdToThread = new Map<string, string>();
const EMPTY_CAPS = createModelCapabilities({ optionDescriptors: [] });
const envOf = () => process.env;
const cwdOf = () => process.cwd();
const helperBin = (env = process.env) => env.T3_EXEC_HELPER?.trim() || undefined;
const flags = (pairs: ReadonlyArray<readonly [string, string | undefined]>) =>
  pairs.flatMap(([k, v]) => (v ? [k, v] : []));
const asList = (raw: unknown, key: string): ReadonlyArray<unknown> => {
  if (Array.isArray(raw)) return raw;
  const nested = raw && typeof raw === "object" ? (raw as Record<string, unknown>)[key] : null;
  return Array.isArray(nested) ? nested : [];
};
const orUndef = <A, E, R>(e: Effect.Effect<A, E, R>) =>
  e.pipe(Effect.orElseSucceed(() => undefined));

export const isEnabled = (env = process.env) => helperBin(env) !== undefined;
export const disablePullRequestCreate = (env = process.env) =>
  env.T3_DISABLE_PULL_REQUEST_CREATE?.trim() === "1";

export function mcpOnlyPort(env = process.env): number | undefined {
  const raw = env.T3_MCP_ONLY_PORT?.trim();
  const n = raw && /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : NaN;
  return n >= 1 && n <= 65_535 ? n : undefined;
}

const isAllowedMcpReq = (method?: string, url?: string): boolean => {
  if (!method || !url) return false;
  const path = url.split("?", 1)[0] ?? "";
  if (path.includes("%") || path.includes("\\") || path.includes("..")) return false;
  const m = method.toUpperCase();
  return (path === "/mcp" && MCP_METHODS.has(m)) || (m === "POST" && MCP_UPLOAD_RE.test(path));
};

const rememberCwd = (threadId?: string, cwd?: string) => {
  const t = threadId?.trim();
  const c = cwd?.trim();
  if (!t || !c) return;
  if (cwdToThread.size >= 512) cwdToThread.clear();
  cwdToThread.set(NodePath.resolve(c), t);
};

function wrapCmd(
  agent: ExecHelperAgent | "terminal",
  mode: "session" | "utility" | "terminal",
  command: string,
  args: ReadonlyArray<string>,
  opts: {
    readonly threadId?: string | undefined;
    readonly cwd?: string | undefined;
    readonly env?: NodeJS.ProcessEnv | undefined;
  },
) {
  const helper = helperBin(opts.env) ?? helperBin();
  if (!helper) return { command, args };
  const cwd = opts.cwd?.trim() || cwdOf();
  const threadId = opts.threadId?.trim() || undefined;
  rememberCwd(threadId, cwd);
  if (mode === "terminal" || agent === "terminal") {
    return {
      command: helper,
      args: [
        "terminal",
        ...flags([
          ["--thread", threadId],
          ["--cwd", cwd],
        ]),
      ],
    };
  }
  const port = mcpOnlyPort(opts.env) ?? mcpOnlyPort();
  const head = flags([
    ["--agent", agent],
    ["--mode", mode],
    ["--thread", threadId],
    ["--cwd", cwd],
    ["--mcp-port", port === undefined ? undefined : String(port)],
  ]);
  return { command: helper, args: ["exec", ...head, "--", command, ...args] };
}

export function wrapAgentScope(input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly name: string;
  readonly threadId?: string | undefined;
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}): AgentScopeCommand | undefined {
  if (!isEnabled(input.env) && !isEnabled()) return undefined;
  const agent =
    AGENT_FOR[input.name] ??
    (input.name === "terminal" && input.threadId?.trim() ? "terminal" : undefined);
  if (!agent) return undefined;
  return wrapCmd(
    agent,
    agent === "terminal" ? "terminal" : "session",
    input.command,
    input.args,
    input,
  );
}

export const resolveUtilityCommand = (
  agent: ExecHelperAgent,
  cwd: string,
  command: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  lookupEnv = env,
) => {
  const t = isEnabled(env)
    ? wrapCmd(agent, "utility", command, args, { cwd, env })
    : { command, args };
  return resolveSpawnCommand(t.command, t.args, { env: lookupEnv });
};

const runHelper = (
  sub: string,
  args: ReadonlyArray<string>,
  timeout: number,
  env?: NodeJS.ProcessEnv,
) =>
  Effect.suspend(() => {
    const helper = helperBin(env) ?? helperBin();
    const fail = (detail: string, cause?: unknown) =>
      new ExecHelperError({ subcommand: sub, detail, cause });
    if (!helper) return Effect.fail(fail("T3_EXEC_HELPER is not set."));
    const mergedEnv = Object.fromEntries(
      Object.entries({ ...envOf(), ...env }).filter(([, v]) => v !== undefined),
    );
    return Effect.tryPromise({
      try: (signal) =>
        new Promise<string>((resolve, reject) => {
          const opts = { env: mergedEnv, timeout, maxBuffer: 16 * 1024 * 1024, signal };
          NodeChildProcess.execFile(helper, [sub, ...args], opts, (err, out, serr) =>
            err ? reject(fail(serr.trim() || out.trim() || err.message, err)) : resolve(out),
          );
        }),
      catch: (cause) => (isHelperError(cause) ? cause : fail(String(cause), cause)),
    });
  });

const resolveCtx = Effect.fnUntraced(function* (input: {
  readonly threadId?: ThreadId | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly cwd?: string | undefined;
  readonly instanceId?: ProviderInstanceId | undefined;
}) {
  if (!isEnabled()) return undefined;
  let { projectId, cwd, instanceId } = input;
  if ((!cwd || !instanceId) && input.threadId) {
    const orch = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);
    const thread = Option.isSome(orch)
      ? yield* orUndef(orch.value.getThreadShell(input.threadId))
      : undefined;
    if (thread) {
      projectId ??= thread.projectId;
      cwd ??= thread.worktreePath ?? undefined;
      instanceId ??= thread.modelSelection.instanceId;
    }
  }
  if (!cwd && projectId) {
    const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
    const p = Option.isSome(projects)
      ? yield* orUndef(projects.value.getById(projectId))
      : undefined;
    if (p && Option.isSome(p)) cwd = p.value.workspaceRoot;
  }
  if (!cwd) return undefined;
  const sSvc = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const settings =
    instanceId && Option.isSome(sSvc) ? yield* orUndef(sSvc.value.getSettings) : undefined;
  const instance = instanceId ? settings?.providerInstances[instanceId] : undefined;
  const homeDir = NodeOS.homedir();
  const env: NodeJS.ProcessEnv = {
    ...envOf(),
    ...(input.threadId ? { T3CODE_THREAD_ID: input.threadId } : {}),
  };
  for (const v of instance?.environment ?? []) {
    if (typeof v.value === "string") env[v.name] = expandHomePath(v.value, homeDir);
    else delete env[v.name];
  }
  const rawHome = (instance?.config as { homePath?: unknown } | undefined)?.homePath;
  const home =
    typeof rawHome === "string" && rawHome.trim()
      ? expandHomePath(rawHome.trim(), homeDir)
      : undefined;
  const envKey = instance?.driver ? HOME_ENV_FOR[instance.driver] : undefined;
  if (home && envKey) env[envKey] = home;
  rememberCwd(input.threadId, cwd);
  const configDir = home ?? (envKey ? env[envKey]?.trim() || undefined : undefined);
  return { threadId: input.threadId, cwd, env, configDir, driver: instance?.driver };
});

export const runBeforeTurn = Effect.fn("ExecHelper.runBeforeTurn")(function* (input: {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly providerThreadId: ProviderThreadId;
  readonly runId: RunId;
  readonly cwd?: string | undefined;
}) {
  const agent = AGENT_FOR[input.driver];
  const ctx = agent ? yield* resolveCtx(input) : undefined;
  if (!agent || !ctx) return;
  const cfg = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const attach = Option.isSome(cfg) ? cfg.value.attachmentsDir : undefined;
  const args = flags([
    ["--agent", agent],
    ["--thread", input.threadId],
    ["--cwd", ctx.cwd],
    ["--attachments", attach],
  ]);
  yield* runHelper("before-turn", args, 120_000, ctx.env).pipe(
    Effect.mapError(
      (cause) => new ProviderAdapter.ProviderAdapterTurnStartError({ ...input, cause }),
    ),
  );
});

export const runAfterTurn = Effect.fn("ExecHelper.runAfterTurn")(function* (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly scopeId: CheckpointScopeId;
}) {
  if (!isEnabled()) return;
  const store = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const proj = Option.isSome(store)
    ? yield* orUndef(store.value.getThreadProjection(input.threadId))
    : undefined;
  if (!proj) return;
  const run = proj.runs.find((c) => c.id === input.runId);
  const pThread =
    proj.providerThreads.find((c) => c.id === run?.providerThreadId) ?? proj.providerThreads.at(-1);
  const scopeCwd = proj.checkpointScopes.find((s) => s.id === input.scopeId)?.cwd;
  const ctx = yield* resolveCtx({
    threadId: input.threadId,
    projectId: proj.thread.projectId,
    cwd: scopeCwd ?? proj.thread.worktreePath ?? undefined,
    instanceId: run?.providerInstanceId ?? pThread?.providerInstanceId,
  });
  const agent = AGENT_FOR[pThread?.driver ?? ctx?.driver ?? ""];
  if (!ctx || !agent) return;
  const session =
    pThread?.nativeThreadRef?.nativeId ??
    proj.attempts.findLast((a) => a.runId === input.runId)?.nativeThreadId ??
    pThread?.providerSessionId ??
    undefined;
  const args = flags([
    ["--agent", agent],
    ["--thread", input.threadId],
    ["--cwd", ctx.cwd],
    ["--session", session],
    ["--config-dir", ctx.configDir],
  ]);
  yield* runHelper("after-turn", args, 120_000, ctx.env).pipe(
    Effect.catch((e) =>
      Effect.logWarning("Execution helper after-turn failed", { ...input, detail: e.message }),
    ),
  );
});

export const refreshGitForThread = Effect.fn("ExecHelper.refreshGitForThread")(function* (
  threadId?: ThreadId,
) {
  const ctx = threadId ? yield* resolveCtx({ threadId }) : undefined;
  if (!ctx || !threadId) return;
  yield* runHelper("refresh-git", ["--thread", threadId, "--cwd", ctx.cwd], 60_000, ctx.env).pipe(
    Effect.catch((e) =>
      Effect.logWarning("Execution helper refresh-git failed", { threadId, detail: e.message }),
    ),
  );
});

export const fetchFile = Effect.fn("ExecHelper.fetchFile")(function* (input: {
  readonly threadId?: string | undefined;
  readonly cwd: string;
  readonly path: string;
  readonly rewriteHtml?: boolean | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}): Effect.fn.Return<string | null> {
  if (!isEnabled(input.env) && !isEnabled()) return null;
  const tid = input.threadId?.trim() || cwdToThread.get(NodePath.resolve(input.cwd));
  const args = [
    ...flags([
      ["--thread", tid],
      ["--cwd", input.cwd],
      ["--path", input.path],
    ]),
    ...(input.rewriteHtml ? ["--rewrite-html"] : []),
  ];
  const env = { ...input.env, ...(tid ? { T3CODE_THREAD_ID: tid } : {}) };
  const out = (yield* orUndef(runHelper("fetch-file", args, 30_000, env))) ?? "";
  return out.trim() || null;
});

export const stageHtmlPath = Effect.fnUntraced(function* (
  threadId: ThreadId | undefined,
  filePath: string,
) {
  const ctx = threadId ? yield* resolveCtx({ threadId }) : undefined;
  return ctx
    ? ((yield* fetchFile({ ...ctx, path: filePath, rewriteHtml: true })) ?? filePath)
    : filePath;
});

export const stageFirstCandidate = Effect.fnUntraced(function* (
  threadId: ThreadId | undefined,
  candidates: ReadonlyArray<string>,
) {
  const ctx = threadId && candidates.length > 0 ? yield* resolveCtx({ threadId }) : undefined;
  if (!ctx) return undefined;
  const fs = yield* FileSystem.FileSystem;
  for (const path of candidates) {
    const staged = yield* fetchFile({ ...ctx, path });
    const info = staged ? yield* orUndef(fs.stat(staged)) : undefined;
    if (staged && info?.type === "File") return { filePath: staged, size: Number(info.size) };
  }
  return undefined;
});

export const preparePreviewAct = Effect.fnUntraced(function* <T extends object>(
  action: string,
  decoded: T,
): Effect.fn.Return<T> {
  if (!isEnabled()) return decoded;
  const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  const threadId = Option.isSome(scope) ? scope.value.thread?.threadId : undefined;
  yield* refreshGitForThread(threadId);
  if (action !== "upload" || !threadId || !("paths" in decoded) || !Array.isArray(decoded.paths))
    return decoded;
  const ctx = yield* resolveCtx({ threadId });
  if (!ctx) return decoded;
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const paths = yield* Effect.forEach(decoded.paths as ReadonlyArray<string>, (path) =>
    Effect.gen(function* () {
      const ok = Option.isSome(fs) ? Boolean(yield* orUndef(fs.value.exists(path))) : false;
      return ok ? path : ((yield* fetchFile({ ...ctx, path })) ?? path);
    }),
  );
  return { ...decoded, paths };
});

export const stageWorkspaceTarget = Effect.fnUntraced(function* (
  cwd: string,
  relativePath: string,
  resolveRealpath: (target: string) => Promise<string>,
) {
  if (!isEnabled()) return null;
  const homeDir = yield* HostProcess.HomeDirectory;
  const isHome = relativePath.startsWith("~/") || relativePath.startsWith("~\\");
  const path = isHome
    ? expandHomePath(relativePath, homeDir)
    : NodePath.isAbsolute(relativePath)
      ? relativePath
      : NodePath.resolve(cwd, relativePath);
  const staged = yield* fetchFile({ cwd, path });
  const realTargetPath = staged
    ? yield* orUndef(Effect.tryPromise({ try: () => resolveRealpath(staged), catch: () => null }))
    : undefined;
  return realTargetPath ? { relativePath, realTargetPath, outsideRoot: true } : null;
});

const decodeProbe = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.String,
      authenticated: Schema.Boolean,
      codexModels: Schema.optional(Schema.NullOr(Schema.Unknown)),
      antigravityModels: Schema.optional(Schema.NullOr(Schema.Unknown)),
    }),
  ),
);

export const probe = Effect.fn("ExecHelper.probe")(function* (
  agent: ExecHelperAgent,
  env?: NodeJS.ProcessEnv,
) {
  const out = yield* runHelper("probe", ["--agent", agent], 15_000, env);
  const p = yield* decodeProbe(out.trim()).pipe(
    Effect.mapError(
      (cause) => new ExecHelperError({ subcommand: "probe", detail: "Invalid probe JSON.", cause }),
    ),
  );
  return {
    version: p.version,
    authenticated: p.authenticated,
    codexModels: p.codexModels ?? null,
    antigravityModels: p.antigravityModels ?? null,
  };
});

export const probeProviderStatus = Effect.fnUntraced(function* (
  agent: "claude" | "codex",
  env: NodeJS.ProcessEnv,
  checkedAt: string,
  versionMessage?: (version: string | null) => string | undefined,
) {
  const res = yield* probe(agent, env).pipe(Effect.result);
  if (Result.isFailure(res)) {
    const errProbe = {
      installed: false,
      version: null,
      status: "error" as const,
      auth: { status: "unknown" as const },
      message: res.failure.message,
    };
    return { ok: false as const, version: null, codexModels: null as unknown, probe: errProbe };
  }
  const version = res.success.version || null;
  const authed = res.success.authenticated;
  const label = agent === "claude" ? "Claude Code" : "Codex CLI";
  const msg = authed
    ? versionMessage?.(version)
    : `${label} is not signed in in the execution environment.`;
  return {
    ok: true as const,
    version,
    codexModels: res.success.codexModels,
    probe: {
      installed: true,
      version,
      status: authed ? ("ready" as const) : ("error" as const),
      auth: { status: authed ? ("authenticated" as const) : ("unauthenticated" as const) },
      ...(msg ? { message: msg } : {}),
      usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" }),
    },
  };
});

export function parseCodexModels(
  raw: unknown,
  mapCaps: (model: CodexSchema.V2ModelListResponse__Model) => ModelCapabilities,
): ReadonlyArray<ServerProviderModel> {
  return asList(raw, "data").flatMap((item): ReadonlyArray<ServerProviderModel> => {
    if (!item || typeof item !== "object") return [];
    const r = item as Record<string, unknown>;
    if (typeof r.model === "string" && typeof r.displayName === "string") {
      const m = {
        ...(r as unknown as CodexSchema.V2ModelListResponse__Model),
        supportedReasoningEfforts: Array.isArray(r.supportedReasoningEfforts)
          ? (r.supportedReasoningEfforts as CodexSchema.V2ModelListResponse__Model["supportedReasoningEfforts"])
          : [],
        defaultReasoningEffort:
          typeof r.defaultReasoningEffort === "string"
            ? (r.defaultReasoningEffort as CodexSchema.V2ModelListResponse__Model["defaultReasoningEffort"])
            : "medium",
      };
      return [
        {
          slug: m.model,
          name: m.displayName,
          isCustom: false,
          ...(m.isDefault ? { isDefault: true } : {}),
          ...(m.inputModalities?.includes("audio") ? { supportsAudioInput: true } : {}),
          capabilities: mapCaps(m),
        },
      ];
    }
    return typeof r.slug === "string" && typeof r.name === "string"
      ? [r as unknown as ServerProviderModel]
      : [];
  });
}

const parseAntigravityModels = (raw: unknown): ReadonlyArray<ServerProviderModel> =>
  asList(raw, "models").flatMap((item): ReadonlyArray<ServerProviderModel> => {
    if (typeof item === "string" && item.trim()) {
      return [{ slug: item.trim(), name: item.trim(), isCustom: false, capabilities: EMPTY_CAPS }];
    }
    if (!item || typeof item !== "object") return [];
    const r = item as Record<string, unknown>;
    const slug = [r.slug, r.id, r.modelId]
      .find((v): v is string => typeof v === "string" && v.trim().length > 0)
      ?.trim();
    if (!slug) return [];
    const caps = (r.capabilities as ModelCapabilities | undefined) ?? EMPTY_CAPS;
    return [
      {
        slug,
        name: typeof r.name === "string" ? r.name : slug,
        isCustom: false,
        ...(r.isDefault === true ? { isDefault: true } : {}),
        capabilities: caps,
      },
    ];
  });

export const probeAntigravityInit = Effect.fnUntraced(function* (
  instanceId: ProviderInstanceId,
  env: NodeJS.ProcessEnv,
) {
  const probed = yield* probe("antigravity", env).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderSetupError({ instanceId, operation: "resolve", detail: cause.message, cause }),
    ),
  );
  const models = parseAntigravityModels(probed.antigravityModels);
  return {
    protocolVersion: 1,
    authenticated: probed.authenticated,
    ...(models.length > 0 ? { models } : {}),
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true, audio: true, embeddedContext: true },
      sessionCapabilities: { list: {}, resume: {} },
    },
    authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
    agentInfo: {
      name: "antigravity-acp",
      title: "Google Antigravity",
      version: probed.version || "unknown",
    },
  };
});

export function seedAntigravityModels<
  TDraft extends {
    readonly installed: boolean;
    readonly models: ReadonlyArray<ServerProviderModel>;
  },
>(
  draft: TDraft,
  catalog: ModelCatalog.ProviderCatalog | null | undefined,
  customModels: ReadonlyArray<CustomModelSetting>,
  env: NodeJS.ProcessEnv,
): TDraft {
  if (!isEnabled(env) || !draft.installed) return draft;
  const fallback: ReadonlyArray<ServerProviderModel> = [
    {
      slug: ANTIGRAVITY_DEFAULT_MODEL,
      name: "Antigravity Default",
      isCustom: false,
      isDefault: true,
      aliases: [ANTIGRAVITY_DEFAULT_MODEL],
      capabilities: EMPTY_CAPS,
    },
  ];
  const base =
    draft.models.length > 0
      ? draft.models
      : catalog?.models.length
        ? catalog.models.map((e) => ModelCatalog.catalogServerModel(catalog, e))
        : fallback;
  return { ...draft, models: providerModelsFromSettings(base, customModels, EMPTY_CAPS) };
}

export function layerMcpOnlyListener(
  wrapServer: (server: NodeHttp.Server) => NodeHttp.Server,
  getMain: () => NodeHttp.Server | undefined,
): Layer.Layer<never, Error> {
  const port = mcpOnlyPort();
  if (port === undefined) return Layer.empty;
  const send = (res: NodeHttp.ServerResponse, code: number, body: string) => {
    res.writeHead(code, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(body);
  };
  const open = Effect.callback<NodeHttp.Server, Error>((resume) => {
    const aux = wrapServer(
      NodeHttp.createServer((req, res) => {
        if (!isAllowedMcpReq(req.method, req.url)) return send(res, 403, "Forbidden\n");
        const main = getMain();
        if (!main) return send(res, 503, "Service Unavailable\n");
        main.emit("request", req, res);
      }),
    );
    aux.on("upgrade", (_req, sock) => {
      sock.write(
        "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 10\r\n\r\nForbidden\n",
      );
      sock.destroy();
    });
    const onErr = (e: Error) => resume(Effect.fail(e));
    aux.once("error", onErr);
    aux.listen(port, "127.0.0.1", () => {
      aux.off("error", onErr);
      resume(Effect.succeed(aux));
    });
  }).pipe(
    Effect.tap(() => Effect.logInfo("MCP-only HTTP listener started", { host: "127.0.0.1", port })),
  );
  return Layer.effectDiscard(
    Effect.acquireRelease(open, (aux) =>
      Effect.callback<void>((r) => void aux.close(() => r(Effect.void))),
    ),
  );
}
