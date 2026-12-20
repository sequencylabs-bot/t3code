// oxlint-disable effecttsgo/node-builtin-import -- spawns external execution helper and auxiliary MCP-only HTTP listener directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  ANTIGRAVITY_DEFAULT_MODEL,
  type CheckpointScopeId,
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
export type ExecHelperWrapAgent = ExecHelperAgent | "terminal";
export type ExecHelperMode = "session" | "utility" | "terminal";

export class ExecHelperError extends Schema.TaggedError<ExecHelperError>()("ExecHelperError", {
  subcommand: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}
const isExecHelperError = Schema.is(ExecHelperError);

const MCP_METHODS = new Set(["GET", "POST", "DELETE"]);
const MCP_UPLOAD_PATH = /^\/api\/attachments\/upload\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const DRIVER_AGENT: Record<string, ExecHelperAgent> = {
  claudeAgent: "claude",
  claude: "claude",
  codex: "codex",
  antigravity: "antigravity",
  acp: "antigravity",
};
const DRIVER_HOME_ENV: Record<string, string> = {
  claudeAgent: "CLAUDE_CONFIG_DIR",
  codex: "CODEX_HOME",
  antigravity: "GEMINI_HOME",
};
const cwdToThread = new Map<string, string>();
const defaultEnv = (): NodeJS.ProcessEnv => process.env;
const defaultCwd = (): string => process.cwd();
const flag = (name: string, value: string | undefined): ReadonlyArray<string> =>
  value ? [name, value] : [];

export const helperPath = (env: NodeJS.ProcessEnv = process.env): string | undefined =>
  env.T3_EXEC_HELPER?.trim() || undefined;

export const isEnabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
  helperPath(env) !== undefined;

export function mcpOnlyPort(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env.T3_MCP_ONLY_PORT?.trim();
  const parsed = raw && /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : NaN;
  return parsed >= 1 && parsed <= 65_535 ? parsed : undefined;
}

export const disablePullRequestCreate = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env.T3_DISABLE_PULL_REQUEST_CREATE?.trim() === "1";

export function isAllowedMcpOnlyRequest(method?: string, rawUrl?: string): boolean {
  if (!method || !rawUrl) return false;
  const rawPath = rawUrl.split("?", 1)[0] ?? "";
  if (rawPath.includes("%") || rawPath.includes("\\") || rawPath.includes("..")) return false;
  const upper = method.toUpperCase();
  return (
    (rawPath === "/mcp" && MCP_METHODS.has(upper)) ||
    (upper === "POST" && MCP_UPLOAD_PATH.test(rawPath))
  );
}

const rememberCwd = (threadId?: string, cwd?: string): void => {
  const t = threadId?.trim();
  const c = cwd?.trim();
  if (!t || !c) return;
  if (cwdToThread.size >= 512) cwdToThread.clear();
  cwdToThread.set(NodePath.resolve(c), t);
};

function resolveInstanceEnv(instance?: {
  readonly driver?: string;
  readonly environment?: ReadonlyArray<{ readonly name: string; readonly value: unknown }>;
  readonly config?: unknown;
}) {
  const homeDir = NodeOS.homedir();
  const env: NodeJS.ProcessEnv = { ...defaultEnv() };
  for (const v of instance?.environment ?? []) {
    if (typeof v.value === "string") env[v.name] = expandHomePath(v.value, homeDir);
    else delete env[v.name];
  }
  const rawHome =
    instance?.config && typeof instance.config === "object" && "homePath" in instance.config
      ? String((instance.config as { homePath?: unknown }).homePath ?? "").trim()
      : "";
  const home = rawHome ? expandHomePath(rawHome, homeDir) : undefined;
  const envKey = instance?.driver ? DRIVER_HOME_ENV[instance.driver] : undefined;
  if (home && envKey) env[envKey] = home;
  return { env, configDir: home ?? (envKey ? env[envKey]?.trim() || undefined : undefined) };
}

export function wrapProcess(input: {
  readonly agent: ExecHelperWrapAgent;
  readonly mode: ExecHelperMode;
  readonly threadId?: string | undefined;
  readonly cwd?: string | undefined;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env?: NodeJS.ProcessEnv | undefined;
}): { readonly command: string; readonly args: ReadonlyArray<string> } {
  const helper = helperPath(input.env) ?? helperPath();
  if (!helper) return { command: input.command, args: input.args };
  const cwd = input.cwd?.trim() || defaultCwd();
  const threadId = input.threadId?.trim() || undefined;
  rememberCwd(threadId, cwd);
  if (input.mode === "terminal" || input.agent === "terminal") {
    return { command: helper, args: ["terminal", ...flag("--thread", threadId), "--cwd", cwd] };
  }
  const port = mcpOnlyPort(input.env) ?? mcpOnlyPort();
  return {
    command: helper,
    args: [
      "exec",
      "--agent",
      input.agent,
      "--mode",
      input.mode,
      ...flag("--thread", threadId),
      "--cwd",
      cwd,
      ...flag("--mcp-port", port === undefined ? undefined : String(port)),
      "--",
      input.command,
      ...input.args,
    ],
  };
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
  const agent: ExecHelperWrapAgent | undefined =
    DRIVER_AGENT[input.name] ??
    (input.name === "terminal" && input.threadId?.trim() ? "terminal" : undefined);
  return agent
    ? wrapProcess({ ...input, agent, mode: agent === "terminal" ? "terminal" : "session" })
    : undefined;
}

export const resolveUtilityCommand = (
  agent: ExecHelperAgent,
  cwd: string,
  command: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  lookupEnv: NodeJS.ProcessEnv = env,
) => {
  const target = isEnabled(env)
    ? wrapProcess({ agent, mode: "utility", cwd, command, args, env })
    : { command, args };
  return resolveSpawnCommand(target.command, target.args, { env: lookupEnv });
};

const runHelper = (
  subcommand: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Effect.Effect<string, ExecHelperError> =>
  Effect.suspend(() => {
    const helper = helperPath(env) ?? helperPath();
    if (!helper) {
      return Effect.fail(new ExecHelperError({ subcommand, detail: "T3_EXEC_HELPER is not set." }));
    }
    const mergedEnv = Object.fromEntries(
      Object.entries({ ...defaultEnv(), ...env }).filter(([, v]) => v !== undefined),
    );
    return Effect.tryPromise({
      try: (signal) =>
        new Promise<string>((resolve, reject) => {
          NodeChildProcess.execFile(
            helper,
            [subcommand, ...args],
            { env: mergedEnv, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, signal },
            (err, stdout, stderr) => {
              if (!err) resolve(stdout);
              else {
                reject(
                  new ExecHelperError({
                    subcommand,
                    detail: stderr.trim() || stdout.trim() || err.message,
                    cause: err,
                  }),
                );
              }
            },
          );
        }),
      catch: (cause) =>
        isExecHelperError(cause)
          ? cause
          : new ExecHelperError({ subcommand, detail: String(cause), cause }),
    });
  });

const resolveProjectCwd = Effect.fnUntraced(function* (projectId: ProjectId, cwd?: string) {
  if (cwd) return cwd;
  const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
  if (Option.isNone(projects)) return undefined;
  const project = yield* projects.value
    .getById(projectId)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  return Option.isSome(project) ? project.value.workspaceRoot : undefined;
});

const resolveSettingsInstance = Effect.fnUntraced(function* (instanceId?: ProviderInstanceId) {
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const settings =
    instanceId && Option.isSome(serverSettings)
      ? yield* serverSettings.value.getSettings.pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
  const instance = instanceId ? settings?.providerInstances[instanceId] : undefined;
  return { ...resolveInstanceEnv(instance), driver: instance?.driver };
});

const resolveThreadContext = Effect.fnUntraced(function* (threadId: ThreadId) {
  if (!isEnabled()) return undefined;
  const orchestrator = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);
  if (Option.isNone(orchestrator)) return undefined;
  const thread = yield* orchestrator.value
    .getThreadShell(threadId)
    .pipe(Effect.orElseSucceed(() => null));
  if (!thread) return undefined;
  const cwd = yield* resolveProjectCwd(thread.projectId, thread.worktreePath ?? undefined);
  if (!cwd) return undefined;
  const { env } = yield* resolveSettingsInstance(thread.modelSelection.instanceId);
  return { threadId, cwd, env: { ...env, T3CODE_THREAD_ID: threadId } };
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
  if (!isEnabled()) return;
  const agent = DRIVER_AGENT[input.driver];
  const cwd = yield* resolveProjectCwd(input.projectId, input.cwd);
  if (!agent || !cwd) return;
  const { env } = yield* resolveSettingsInstance(input.instanceId);
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const attachmentsDir = Option.isSome(serverConfig)
    ? serverConfig.value.attachmentsDir
    : undefined;
  rememberCwd(input.threadId, cwd);
  yield* runHelper(
    "before-turn",
    [
      "--agent",
      agent,
      "--thread",
      input.threadId,
      "--cwd",
      cwd,
      ...flag("--attachments", attachmentsDir),
    ],
    120_000,
    { ...env, T3CODE_THREAD_ID: input.threadId },
  ).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderAdapter.ProviderAdapterTurnStartError({
          driver: input.driver,
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          runId: input.runId,
          cause,
        }),
    ),
  );
});

export const runAfterTurn = Effect.fn("ExecHelper.runAfterTurn")(function* (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly scopeId: CheckpointScopeId;
}) {
  if (!isEnabled()) return;
  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const projection = Option.isSome(projections)
    ? yield* projections.value
        .getThreadProjection(input.threadId)
        .pipe(Effect.orElseSucceed(() => undefined))
    : undefined;
  if (!projection) return;
  const run = projection.runs.find((c) => c.id === input.runId);
  const pThread =
    (run?.providerThreadId != null
      ? projection.providerThreads.find((c) => c.id === run.providerThreadId)
      : undefined) ?? projection.providerThreads.at(-1);
  const { env, configDir, driver } = yield* resolveSettingsInstance(
    run?.providerInstanceId ?? pThread?.providerInstanceId,
  );
  const agent = DRIVER_AGENT[pThread?.driver ?? driver ?? ""];
  const cwd = yield* resolveProjectCwd(
    projection.thread.projectId,
    projection.checkpointScopes.find((s) => s.id === input.scopeId)?.cwd ??
      projection.thread.worktreePath ??
      undefined,
  );
  if (!agent || !cwd) return;
  const sessionId =
    pThread?.nativeThreadRef?.nativeId ??
    projection.attempts.findLast((a) => a.runId === input.runId)?.nativeThreadId ??
    pThread?.providerSessionId ??
    undefined;
  rememberCwd(input.threadId, cwd);
  yield* runHelper(
    "after-turn",
    [
      "--agent",
      agent,
      "--thread",
      input.threadId,
      "--cwd",
      cwd,
      ...flag("--session", sessionId),
      ...flag("--config-dir", configDir),
    ],
    120_000,
    { ...env, T3CODE_THREAD_ID: input.threadId },
  ).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Execution helper after-turn failed before checkpoint capture", {
        ...input,
        cwd,
        agent,
        detail: error.message,
      }),
    ),
  );
});

export const refreshGitForThread = Effect.fn("ExecHelper.refreshGitForThread")(function* (
  threadId: ThreadId | undefined,
) {
  if (!isEnabled() || !threadId) return;
  const ctx = yield* resolveThreadContext(threadId);
  if (!ctx) return;
  rememberCwd(ctx.threadId, ctx.cwd);
  yield* runHelper(
    "refresh-git",
    ["--thread", ctx.threadId, "--cwd", ctx.cwd],
    60_000,
    ctx.env,
  ).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Execution helper refresh-git failed.", {
        threadId,
        cwd: ctx.cwd,
        detail: error.message,
      }),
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
  const threadId = input.threadId?.trim() || cwdToThread.get(NodePath.resolve(input.cwd));
  const out = yield* runHelper(
    "fetch-file",
    [
      ...flag("--thread", threadId),
      "--cwd",
      input.cwd,
      "--path",
      input.path,
      ...(input.rewriteHtml ? ["--rewrite-html"] : []),
    ],
    30_000,
    { ...input.env, ...(threadId ? { T3CODE_THREAD_ID: threadId } : {}) },
  ).pipe(Effect.orElseSucceed(() => ""));
  return out.trim() || null;
});

export const stageHtmlPath = Effect.fnUntraced(function* (
  threadId: ThreadId | undefined,
  filePath: string,
) {
  const ctx = isEnabled() && threadId ? yield* resolveThreadContext(threadId) : undefined;
  return ctx
    ? ((yield* fetchFile({ ...ctx, path: filePath, rewriteHtml: true })) ?? filePath)
    : filePath;
});

export const stageFirstCandidate = Effect.fnUntraced(function* (
  threadId: ThreadId | undefined,
  candidates: ReadonlyArray<string>,
) {
  const ctx =
    isEnabled() && threadId && candidates.length > 0
      ? yield* resolveThreadContext(threadId)
      : undefined;
  if (!ctx) return undefined;
  const fs = yield* FileSystem.FileSystem;
  for (const candidate of candidates) {
    const staged = yield* fetchFile({ ...ctx, path: candidate });
    const info = staged ? yield* fs.stat(staged).pipe(Effect.option) : Option.none();
    if (staged && Option.isSome(info) && info.value.type === "File") {
      return { filePath: staged, size: Number(info.value.size) };
    }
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
  if (action !== "upload" || !threadId || !("paths" in decoded) || !Array.isArray(decoded.paths)) {
    return decoded;
  }
  const ctx = yield* resolveThreadContext(threadId);
  if (!ctx) return decoded;
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const paths = yield* Effect.forEach(decoded.paths as ReadonlyArray<string>, (filePath) =>
    Effect.gen(function* () {
      const exists = Option.isSome(fs)
        ? yield* fs.value.exists(filePath).pipe(Effect.orElseSucceed(() => false))
        : false;
      return exists ? filePath : ((yield* fetchFile({ ...ctx, path: filePath })) ?? filePath);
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
  const boxPath =
    relativePath.startsWith("~/") || relativePath.startsWith("~\\")
      ? expandHomePath(relativePath, homeDir)
      : NodePath.isAbsolute(relativePath)
        ? relativePath
        : NodePath.resolve(cwd, relativePath);
  const staged = yield* fetchFile({ cwd, path: boxPath });
  if (!staged) return null;
  const realTargetPath = yield* Effect.tryPromise({
    try: () => resolveRealpath(staged),
    catch: () => null,
  }).pipe(Effect.orElseSucceed(() => null));
  return realTargetPath ? { relativePath, realTargetPath, outsideRoot: true } : null;
});

const decodeProbe = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.String,
      authenticated: Schema.Boolean,
      codexModels: Schema.optional(Schema.NullOr(Schema.Unknown)),
    }),
  ),
);

export const probe = Effect.fn("ExecHelper.probe")(function* (
  agent: ExecHelperAgent,
  env?: NodeJS.ProcessEnv,
) {
  const stdout = yield* runHelper("probe", ["--agent", agent], 15_000, env);
  const parsed = yield* decodeProbe(stdout.trim()).pipe(
    Effect.mapError(
      (cause) => new ExecHelperError({ subcommand: "probe", detail: "Invalid probe JSON.", cause }),
    ),
  );
  return {
    version: parsed.version,
    authenticated: parsed.authenticated,
    codexModels: parsed.codexModels ?? null,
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
    return {
      ok: false as const,
      version: null,
      codexModels: null as unknown,
      probe: {
        installed: false,
        version: null,
        status: "error" as const,
        auth: { status: "unknown" as const },
        message: res.failure.message,
      },
    };
  }
  const version = res.success.version || null;
  const msg = res.success.authenticated
    ? versionMessage?.(version)
    : `${agent === "claude" ? "Claude Code" : "Codex CLI"} is not signed in in the execution environment.`;
  return {
    ok: true as const,
    version,
    codexModels: res.success.codexModels,
    probe: {
      installed: true,
      version,
      status: res.success.authenticated ? ("ready" as const) : ("error" as const),
      auth: {
        status: res.success.authenticated
          ? ("authenticated" as const)
          : ("unauthenticated" as const),
      },
      ...(msg ? { message: msg } : {}),
      usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" }),
    },
  };
});

export function parseCodexModels(
  raw: unknown,
  mapCaps: (model: CodexSchema.V2ModelListResponse__Model) => ModelCapabilities,
): ReadonlyArray<ServerProviderModel> {
  const items: ReadonlyArray<unknown> = Array.isArray(raw)
    ? raw
    : raw &&
        typeof raw === "object" &&
        "data" in raw &&
        Array.isArray((raw as { data?: unknown }).data)
      ? (raw as { data: ReadonlyArray<unknown> }).data
      : [];
  const models: Array<ServerProviderModel> = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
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
      models.push({
        slug: m.model,
        name: m.displayName,
        isCustom: false,
        ...(m.isDefault ? { isDefault: true } : {}),
        ...(m.inputModalities?.includes("audio") ? { supportsAudioInput: true } : {}),
        capabilities: mapCaps(m),
      });
    } else if (typeof r.slug === "string" && typeof r.name === "string") {
      models.push(r as unknown as ServerProviderModel);
    }
  }
  return models;
}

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
  return {
    protocolVersion: 1,
    authenticated: probed.authenticated,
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
  env: NodeJS.ProcessEnv,
): TDraft {
  if (!isEnabled(env) || !draft.installed || draft.models.length > 0) return draft;
  const models: ReadonlyArray<ServerProviderModel> =
    catalog && catalog.models.length > 0
      ? catalog.models.map((entry) => ModelCatalog.catalogServerModel(catalog, entry))
      : [
          {
            slug: ANTIGRAVITY_DEFAULT_MODEL,
            name: "Antigravity Default",
            isCustom: false,
            isDefault: true,
            aliases: [ANTIGRAVITY_DEFAULT_MODEL],
            capabilities: createModelCapabilities({ optionDescriptors: [] }),
          },
        ];
  return { ...draft, models };
}

export function layerMcpOnlyListener(
  wrapServer: (server: NodeHttp.Server) => NodeHttp.Server,
  getMainServer: () => NodeHttp.Server | undefined,
): Layer.Layer<never, Error> {
  const port = mcpOnlyPort();
  if (port === undefined) return Layer.empty;
  return Layer.effectDiscard(
    Effect.acquireRelease(
      Effect.callback<NodeHttp.Server, Error>((resume) => {
        const aux = wrapServer(
          NodeHttp.createServer((req, res) => {
            if (!isAllowedMcpOnlyRequest(req.method, req.url)) {
              res.writeHead(403, {
                "content-type": "text/plain; charset=utf-8",
                "cache-control": "no-store",
              });
              res.end("Forbidden\n");
              return;
            }
            const main = getMainServer();
            if (!main) {
              res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
              res.end("Service Unavailable\n");
              return;
            }
            main.emit("request", req, res);
          }),
        );
        aux.on("upgrade", (_req, socket) => {
          socket.write(
            "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 10\r\n\r\nForbidden\n",
          );
          socket.destroy();
        });
        const onError = (error: Error) => resume(Effect.fail(error));
        aux.once("error", onError);
        aux.listen(port, "127.0.0.1", () => {
          aux.off("error", onError);
          resume(Effect.succeed(aux));
        });
      }).pipe(
        Effect.tap(() =>
          Effect.logInfo("MCP-only HTTP listener started", { host: "127.0.0.1", port }),
        ),
      ),
      (aux) =>
        Effect.callback<void>((resume) => {
          aux.close(() => resume(Effect.void));
        }),
    ),
  );
}
