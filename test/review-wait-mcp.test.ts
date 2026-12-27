import { createHash, randomUUID } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  access,
  chmod,
  copyFile,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactStore } from "../src/extension/artifact-store";
import {
  ARTIFACTS_DIRECTORY,
  OWNER_ONLY_DIRECTORY_MODE,
  OWNER_ONLY_FILE_MODE,
  conversationDirectory,
  conversationMetadataPath,
  conversationRegisteredArtifactPath,
  conversationRegistryRoot,
  globalArtifactsRoot,
} from "../src/shared/artifact-files";
import {
  ARTIFACT_ROOT_BLOCK_ID,
  ARTIFACT_ROOT_BLOCK_TYPE,
  ARTIFACT_ROOT_TEXT,
  ARTIFACT_SCHEMA_VERSION,
  MCP_VERSION,
} from "../src/shared/contracts";

const temporaryDirectories: string[] = [];
const processes: ChildProcessWithoutNullStreams[] = [];
const initialMarkdown = "# Artifact\n\nBuild the MCP review bridge.\n";

type TrackedRequest = { id: number; promise: Promise<any>; sent: Promise<void> };
type TestClient = {
  request: (method: string, params?: Record<string, unknown>) => Promise<any>;
  requestTracked: (method: string, params?: Record<string, unknown>) => TrackedRequest;
  notify: (method: string, params?: Record<string, unknown>) => void;
  waitUntilWaiting: (id: number) => Promise<void>;
  stop: () => void;
};

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function atomicWrite(filePath: string, value: string): Promise<void> {
  const temporaryPath = `${filePath}.test-${randomUUID()}`;
  await writeFile(temporaryPath, value, {
    encoding: "utf8",
    mode: OWNER_ONLY_FILE_MODE,
  });
  try {
    await rename(temporaryPath, filePath);
  } catch (error: any) {
    if (error?.code !== "EPERM" && error?.code !== "EACCES" && error?.code !== "EBUSY" && error?.code !== "EXDEV") {
      throw error;
    }
    await copyFile(temporaryPath, filePath);
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => {});
  }
}

async function waitUntil<T>(read: () => Promise<T | undefined>, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await read();
    if (result !== undefined) return result;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for MCP filesystem state.");
}

async function workspaceFixture(options: { stale?: boolean; folderName?: string } = {}): Promise<{
  workspace: string;
  registry: string;
  userHome: string;
  globalRoot: string;
}> {
  const root = await mkdtemp(path.join(tmpdir(), "ai-artifacts-mcp-v7-"));
  temporaryDirectories.push(root);
  const workspace = path.join(root, options.folderName ?? "workspace");
  const registry = path.join(root, "registry");
  const userHome = path.join(root, "home");
  await Promise.all([mkdir(workspace), mkdir(registry), mkdir(userHome)]);
  const now = Date.now();
  const instanceId = randomUUID();
  await writeFile(
    path.join(registry, `${instanceId}.json`),
    `${JSON.stringify(
      {
        schemaVersion: 2,
        instanceId,
        processId: process.pid,
        workspaceFile: null,
        focused: true,
        folders: [{ path: workspace, realPath: await realpath(workspace) }],
        activeFile: null,
        updatedAt: new Date(now).toISOString(),
        expiresAt: new Date(options.stale ? now - 1_000 : now + 60_000).toISOString(),
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  return { workspace, registry, userHome, globalRoot: globalArtifactsRoot({ userHome }) };
}

function startClient(registry: string, extraEnvironment: NodeJS.ProcessEnv = {}): TestClient {
  const script = path.resolve("dist", "integration", "codex-artifacts-review-mcp.mjs");
  const userHome = path.join(path.dirname(registry), "home");
  const processHandle = spawn(process.execPath, [script], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      NODE_ENV: "test",
      CODEX_ARTIFACTS_TEST_USER_HOME: userHome,
      CODEX_ARTIFACTS_TEST_WAIT_READY: "1",
      ...extraEnvironment,
      CODEX_ARTIFACTS_REGISTRY_DIRECTORY: registry,
    },
  });
  processes.push(processHandle);
  let nextId = 1;
  const readyWaiters = new Set<string>();
  createInterface({ input: processHandle.stderr }).on("line", (line) => {
    if (line.startsWith("ARTIFACT_WAITER_READY:")) readyWaiters.add(line.slice("ARTIFACT_WAITER_READY:".length));
  });
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  createInterface({ input: processHandle.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
  });
  processHandle.on("exit", (code) => {
    for (const waiter of pending.values()) waiter.reject(new Error(`MCP server exited with ${code}`));
    pending.clear();
  });
  const requestTracked = (method: string, params: Record<string, unknown> = {}): TrackedRequest => {
    const id = nextId++;
    let markSent = (): void => {};
    const sent = new Promise<void>((resolve) => {
      markSent = resolve;
    });
    const promise = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      processHandle.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, markSent);
    });
    return { id, promise, sent };
  };
  return {
    request(method, params = {}) {
      return requestTracked(method, params).promise;
    },
    requestTracked,
    async waitUntilWaiting(id) {
      await waitUntil(async () => (readyWaiters.has(JSON.stringify(id)) ? true : undefined));
    },
    notify(method, params = {}) {
      processHandle.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    },
    stop() {
      processHandle.kill();
    },
  };
}

async function initialize(client: TestClient): Promise<void> {
  const initialized = await client.request("initialize", { protocolVersion: "2025-06-18" });
  expect(initialized.serverInfo.version).toBe(String(MCP_VERSION));
  expect(initialized.instructions).toContain("artifactConversationId");
  expect(initialized.instructions).toContain("resolve_artifact_window");
  expect(initialized.instructions).toContain("create_artifact");
  expect(initialized.instructions).toContain("inspect_artifact");
  expect(initialized.instructions).toContain("without waiting for pure inspection or reconnect");
  expect(initialized.instructions).toContain("Wait only when review is intended");
  expect(initialized.instructions).toContain("when the workflow calls for replacing an existing waiter");
  expect(initialized.instructions).toContain("comments.comments");
  expect(initialized.instructions).toContain("keep review responses in chat");
  expect(initialized.instructions).toContain("question-only feedback");
  expect(initialized.instructions).toContain("Omit content for question-only feedback");
  expect(initialized.instructions).toContain("Update via edits, sourcePath, or markdown");
  expect(initialized.instructions).toContain("execute-approved-plan");
  expect(initialized.instructions).toContain("saved inspection submission");
  expect(initialized.instructions).toContain("Use exact artifactDirectory and sessionId values");
  expect(initialized.instructions).toContain("Never scan storage or workspaces for artifacts");
  expect(initialized.instructions).not.toContain("resolve_artifact_workspace");
  expect(initialized.instructions).not.toContain("latest artifact from a workspace");
  client.notify("notifications/initialized");
}

async function callTool(client: TestClient, name: string, args: Record<string, unknown>): Promise<any> {
  return client.request("tools/call", { name, arguments: args });
}

function callToolTracked(client: TestClient, name: string, args: Record<string, unknown>): TrackedRequest {
  return client.requestTracked("tools/call", { name, arguments: args });
}

async function taggedEvidence(workspace: string): Promise<{ kind: "tagged-file"; filePath: string }> {
  const filePath = path.join(workspace, "AGENTS.md");
  try {
    await access(filePath);
  } catch {
    await writeFile(filePath, "# Workspace\n", "utf8");
  }
  return { kind: "tagged-file", filePath };
}

async function createArtifact(
  client: TestClient,
  _workspace?: string,
  options: {
    title?: string;
    kind?: string;
    markdown?: string;
    connection?: Record<string, unknown>;
    artifactConversationId?: string;
    conversationName?: string;
    wait?: boolean;
  } = {},
): Promise<Record<string, any>> {
  const args: Record<string, unknown> = {
    title: options.title ?? "MCP bridge",
    kind: options.kind ?? "implementation-plan",
    markdown: options.markdown ?? initialMarkdown,
    ...(options.wait !== undefined ? { wait: options.wait } : {}),
    ...(options.artifactConversationId ? { artifactConversationId: options.artifactConversationId } : {}),
    ...(options.conversationName ? { conversationName: options.conversationName } : {}),
  };
  if (options.connection) {
    args.connection = options.connection;
  }
  const result = await callTool(client, "create_artifact", args);
  expect(result.isError).not.toBe(true);
  return result.structuredContent;
}

async function waitForRound(artifactDirectory: string, reviewRound: number): Promise<Record<string, any>> {
  return waitUntil(async () => {
    try {
      const [manifestRaw, commentsRaw] = await Promise.all([
        readFile(path.join(artifactDirectory, "artifact.json"), "utf8"),
        readFile(path.join(artifactDirectory, "comments.json"), "utf8"),
      ]);
      const manifest = JSON.parse(manifestRaw);
      const comments = JSON.parse(commentsRaw);
      try {
        await access(path.join(artifactDirectory, ".artifact-update.lock"));
        return undefined;
      } catch {
        return manifest.reviewRound === reviewRound && comments.reviewRound === reviewRound ? manifest : undefined;
      }
    } catch {
      return undefined;
    }
  });
}

async function createDirectoryLink(target: string, linkPath: string): Promise<void> {
  await symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

async function expectNoTransactionResidue(artifactDirectory: string): Promise<void> {
  const entries = await readdir(artifactDirectory);
  expect(
    entries.filter(
      (entry) => entry === ".artifact-update.lock" || entry.includes(".next-") || entry.includes(".previous-"),
    ),
  ).toEqual([]);
}

function comment(body: string): Record<string, unknown> {
  return {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    block: { id: "paragraph-001", type: "paragraph", heading: null },
    selection: { quote: "review bridge", start: 14, end: 27, prefix: "Build the MCP ", suffix: "." },
    body,
  };
}

async function writeComments(artifactDirectory: string, bodies: string[]): Promise<string> {
  const [manifestRaw, markdown] = await Promise.all([
    readFile(path.join(artifactDirectory, "artifact.json"), "utf8"),
    readFile(path.join(artifactDirectory, "artifact.md"), "utf8"),
  ]);
  const manifest = JSON.parse(manifestRaw);
  const commentsRaw = `${JSON.stringify(
    {
      schemaVersion: ARTIFACT_SCHEMA_VERSION,
      artifactId: manifest.artifactId,
      reviewRound: manifest.reviewRound,
      artifactSha256: sha256(markdown),
      comments: bodies.map(comment),
    },
    null,
    2,
  )}\n`;
  await atomicWrite(path.join(artifactDirectory, "comments.json"), commentsRaw);
  return commentsRaw;
}

async function submitDecision(
  artifactDirectory: string,
  decision: "revise" | "approve" | "save",
  bodies: string[] = decision === "revise" ? ["Add recovery behavior."] : [],
): Promise<void> {
  const commentsRaw = await writeComments(artifactDirectory, bodies);
  const submissionRaw = await createSubmissionDocument(artifactDirectory, decision, commentsRaw);
  await atomicWrite(path.join(artifactDirectory, "review-submission.json"), submissionRaw);
}

async function createSubmissionDocument(
  artifactDirectory: string,
  decision: "revise" | "approve" | "save",
  commentsRaw: string,
): Promise<string> {
  const [manifestRaw, markdown] = await Promise.all([
    readFile(path.join(artifactDirectory, "artifact.json"), "utf8"),
    readFile(path.join(artifactDirectory, "artifact.md"), "utf8"),
  ]);
  const manifest = JSON.parse(manifestRaw);
  return `${JSON.stringify(
    {
      schemaVersion: ARTIFACT_SCHEMA_VERSION,
      artifactId: manifest.artifactId,
      reviewRound: manifest.reviewRound,
      reviewSessionId: manifest.reviewSessionId,
      submittedAt: new Date().toISOString(),
      decision,
      artifactSha256: sha256(markdown),
      commentsSha256: sha256(commentsRaw),
    },
    null,
    2,
  )}\n`;
}

async function cancelAndRead(client: TestClient, tracked: TrackedRequest): Promise<any> {
  client.notify("notifications/cancelled", { requestId: tracked.id });
  return tracked.promise;
}

async function updateWithoutWaiting(
  client: TestClient,
  artifactDirectory: string,
  expectedReviewRound: number,
): Promise<any> {
  const inspected = await callTool(client, "inspect_artifact", {
    artifactDirectory,
    expectedReviewRound,
    intent: "explicit-chat-update",
  });
  expect(inspected.isError, inspected.content?.[0]?.text).not.toBe(true);
  const updated = await callTool(client, "update_artifact", {
    artifactDirectory,
    expectedReviewRound,
    roundToken: inspected.structuredContent.roundToken,
    markdown: `# Updated artifact\n\nRevision ${expectedReviewRound + 1}.\n`,
    wait: false,
  });
  expect(updated.isError, updated.content?.[0]?.text).not.toBe(true);
  expect(updated.structuredContent).toMatchObject({ reviewRound: expectedReviewRound + 1, waited: false });
  expect(updated.structuredContent).not.toHaveProperty("decision");
  expect(updated.structuredContent).not.toHaveProperty("roundToken");
  return updated.structuredContent;
}

afterEach(async () => {
  for (const processHandle of processes.splice(0)) processHandle.kill();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("artifact review MCP server v8", () => {
  it("loads AI-authored comments without waking the waiter, then receives the AI's own new batch on Review", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, undefined, { kind: "analysis" });
    const manifestPath = path.join(created.artifactDirectory, "artifact.json");
    const commentsPath = path.join(created.artifactDirectory, "comments.json");
    const submissionPath = path.join(created.artifactDirectory, "review-submission.json");
    const manifestRaw = await readFile(manifestPath, "utf8");
    const manifest = JSON.parse(manifestRaw);
    const markdown = await readFile(created.artifactPath, "utf8");
    const template = {
      block: { id: ARTIFACT_ROOT_BLOCK_ID, type: ARTIFACT_ROOT_BLOCK_TYPE, heading: null },
      selection: {
        quote: ARTIFACT_ROOT_TEXT,
        start: 0,
        end: ARTIFACT_ROOT_TEXT.length,
        prefix: "",
        suffix: "",
      },
    };
    const waiting = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: manifest.reviewRound,
    });
    await client.waitUntilWaiting(waiting.id);
    let settled = false;
    void waiting.promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    // Follow the reference's Comment action, using its documented general-feedback shape.
    const comments = {
      schemaVersion: manifest.schemaVersion,
      artifactId: manifest.artifactId,
      reviewRound: manifest.reviewRound,
      artifactSha256: sha256(markdown),
      comments: [{ ...template, id: randomUUID(), createdAt: new Date().toISOString(), body: "AI: Clarify recovery." }],
    };
    await atomicWrite(commentsPath, `${JSON.stringify(comments, null, 2)}\n`);
    const store = new ArtifactStore(created.artifactPath, { userHome: fixture.userHome });
    expect((await store.load()).comments).toEqual(comments);
    await expect(access(submissionPath)).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(settled).toBe(false);

    // Comment-and-submit generates its own batch, rather than submitting the earlier comments.
    comments.comments = [
      { ...template, id: randomUUID(), createdAt: new Date().toISOString(), body: "AI: Cần nêu rõ cách phục hồi." },
    ];
    await atomicWrite(commentsPath, `${JSON.stringify(comments, null, 2)}\n`);
    const savedComments = await readFile(commentsPath, "utf8");
    const submission = {
      schemaVersion: manifest.schemaVersion,
      artifactId: manifest.artifactId,
      reviewRound: manifest.reviewRound,
      reviewSessionId: manifest.reviewSessionId,
      submittedAt: new Date().toISOString(),
      decision: "revise",
      artifactSha256: sha256(markdown),
      commentsSha256: sha256(savedComments),
    };
    await atomicWrite(submissionPath, `${JSON.stringify(submission, null, 2)}\n`);
    expect((await store.load()).submission).toEqual(submission);
    const reviewed = await waiting.promise;
    expect(reviewed.isError, reviewed.content?.[0]?.text).not.toBe(true);
    expect(reviewed.structuredContent).toMatchObject({
      decision: "revise",
      reviewRound: manifest.reviewRound,
      comments,
      commentsSha256: sha256(savedComments),
      nextAction: { type: "process-review-feedback" },
      roundToken: expect.any(String),
    });
    expect(await readFile(manifestPath, "utf8")).toBe(manifestRaw);
    expect(await readFile(created.artifactPath, "utf8")).toBe(markdown);
  });

  it("lists ten MCP tools and creates a detached schema-v6 global artifact immediately", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const tools = await client.request("tools/list");
    expect(tools.tools.map((tool: any) => tool.name)).toEqual([
      "resolve_artifact_window",
      "create_artifact",
      "wait_for_artifact_review",
      "inspect_artifact",
      "read_artifact",
      "join_session",
      "update_artifact",
      "write_artifact_feedback",
      "wait_in_session",
      "request_waiter_in_session",
    ]);
    const readTool = tools.tools.find((tool: any) => tool.name === "read_artifact");
    expect(readTool?.annotations).toEqual({
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
    expect(readTool?.inputSchema?.required).toEqual(["artifactDirectory"]);
    expect(readTool?.inputSchema?.additionalProperties).toBe(false);
    const resolveTool = tools.tools.find((tool: any) => tool.name === "resolve_artifact_window");
    expect(resolveTool.description).toContain("matched");
    expect(resolveTool.description).toContain("selection-required");
    expect(resolveTool.description).toContain("not-found");
    expect(resolveTool.description).toContain("read window");
    expect(resolveTool.description).not.toContain("focusedWindow");
    const createTool = tools.tools.find((tool: any) => tool.name === "create_artifact");
    expect(createTool.description).toContain("schema-v6");
    expect(createTool.description).toContain("global AI Artifacts storage");
    expect(createTool.description).not.toContain("schema-v5");
    expect(createTool.inputSchema.additionalProperties).toBe(false);
    expect(createTool.inputSchema.properties).not.toHaveProperty("workspaceRoot");
    expect(createTool.inputSchema.properties).not.toHaveProperty("workspaceEvidence");
    expect(createTool.inputSchema.properties.wait).toMatchObject({ type: "boolean", default: false });
    expect(createTool.inputSchema.properties).not.toHaveProperty("noWait");
    expect(createTool.inputSchema.required).toEqual(["title", "kind"]);
    expect(createTool.inputSchema.properties).toHaveProperty("markdown");
    expect(createTool.inputSchema.properties).toHaveProperty("sourcePath");
    const createWindowTokenDescription =
      createTool.inputSchema.properties.connection.properties.selectionToken.description;
    expect(createWindowTokenDescription).toContain("WINDOW_SELECTION_REQUIRED response");
    expect(createWindowTokenDescription).not.toContain("resolve_artifact_workspace");
    const inspectTool = tools.tools.find((tool: any) => tool.name === "inspect_artifact");
    expect(inspectTool.inputSchema.properties.wait).toMatchObject({ type: "boolean", default: false });
    expect(inspectTool.inputSchema.properties.wait.description).toContain(
      "Use false for inspection or reconnect alone",
    );
    const connectionOneOf = inspectTool.inputSchema.properties.connection.oneOf;
    expect(connectionOneOf).toBeDefined();
    const explicitVariant = connectionOneOf.find(
      (variant: any) => variant.properties?.targetMode?.const === "explicit-window",
    );
    const affinityVariant = connectionOneOf.find(
      (variant: any) => variant.properties?.targetMode?.const === "artifact-window",
    );
    expect(explicitVariant).toBeDefined();
    expect(affinityVariant).toBeDefined();
    expect(affinityVariant.properties.windowInstanceId.format).toBe("uuid");
    const reconnectTokenDescription = explicitVariant.properties.selectionToken.description;
    expect(reconnectTokenDescription).toContain("WINDOW_SELECTION_REQUIRED response");
    expect(reconnectTokenDescription).not.toContain("resolve_artifact_workspace");

    const updateTool = tools.tools.find((tool: any) => tool.name === "update_artifact");
    expect(updateTool.inputSchema.properties.wait).toMatchObject({ type: "boolean", default: true });
    expect(updateTool.inputSchema.properties).toHaveProperty("markdown");
    expect(updateTool.inputSchema.properties).toHaveProperty("sourcePath");
    expect(updateTool.inputSchema.properties).toHaveProperty("edits");
    expect(updateTool.inputSchema.properties.edits.description).toContain("< ~40%");
    expect(updateTool.inputSchema.properties.markdown.description).toContain(">= 40-50%");
    expect(updateTool.inputSchema.required).not.toContain("wait");
    expect(updateTool.inputSchema.properties).not.toHaveProperty("noWait");
    expect(updateTool.inputSchema.properties).not.toHaveProperty("artifactConversationId");

    const created = await createArtifact(client, fixture.workspace);
    expect(created).toMatchObject({
      reviewRound: 1,
      kind: "implementation-plan",
    });
    expect(path.dirname(created.artifactDirectory)).toBe(await realpath(fixture.globalRoot));
    await expect(access(path.join(fixture.workspace, ARTIFACTS_DIRECTORY))).rejects.toThrow();
    expect(created.artifactSha256).toBe(sha256(initialMarkdown));
    expect(created.artifactUrl).toMatch(/^file:\/\/\/.+\/artifact\.md$/);
    expect(created.artifactLink).toBe(`[MCP bridge](${created.artifactUrl})`);
    expect(await readdir(created.artifactDirectory)).toEqual(
      expect.arrayContaining(["artifact.json", "artifact.md", "comments.json", "artifact-connection.json"]),
    );
    const manifest = JSON.parse(await readFile(path.join(created.artifactDirectory, "artifact.json"), "utf8"));
    expect(manifest).toMatchObject({
      schemaVersion: ARTIFACT_SCHEMA_VERSION,
      artifactId: created.artifactId,
    });
    expect(manifest).not.toHaveProperty("location");
    if (process.platform !== "win32") {
      expect((await stat(created.artifactDirectory)).mode & 0o777).toBe(OWNER_ONLY_DIRECTORY_MODE);
      for (const fileName of ["artifact.json", "artifact.md", "comments.json", "artifact-connection.json"]) {
        expect((await stat(path.join(created.artifactDirectory, fileName))).mode & 0o777).toBe(OWNER_ONLY_FILE_MODE);
      }
    }
    await expect(access(path.join(created.artifactDirectory, "review-submission.json"))).rejects.toThrow();
  });

  it("round-trips an MCP-created artifact through the Extension Store and back to the MCP waiter", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { title: "Cross-component review" });
    const store = new ArtifactStore(created.artifactPath, { userHome: fixture.userHome });

    const initial = await store.load();
    expect(initial.artifact).toMatchObject({
      schemaVersion: ARTIFACT_SCHEMA_VERSION,
      artifactId: created.artifactId,
      reviewRound: 1,
      reviewSessionId: created.reviewSessionId,
    });
    expect(initial.artifact).not.toHaveProperty("location");
    const paragraph = initial.blocks.find((block) => block.type === "paragraph");
    expect(paragraph).toBeDefined();
    const quote = "review bridge";
    const start = paragraph!.text.indexOf(quote);
    expect(start).toBeGreaterThanOrEqual(0);
    const commented = await store.addComment({
      blockId: paragraph!.id,
      selection: { quote, start, end: start + quote.length },
      body: "Add recovery behavior.",
    });
    expect(commented.comments.comments).toHaveLength(1);
    const withGeneralFeedback = await store.addComment({
      blockId: ARTIFACT_ROOT_BLOCK_ID,
      selection: {
        quote: ARTIFACT_ROOT_TEXT,
        start: 0,
        end: ARTIFACT_ROOT_TEXT.length,
      },
      body: "Keep the whole artifact focused on recovery.",
    });
    expect(withGeneralFeedback.comments.comments).toHaveLength(2);

    const waiting = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    await waiting.sent;
    const submitted = await store.submitReview("revise");
    expect(submitted.submission).toMatchObject({
      artifactId: created.artifactId,
      reviewRound: 1,
      reviewSessionId: created.reviewSessionId,
      decision: "revise",
    });

    const reviewed = await waiting.promise;
    const commentsRaw = await readFile(path.join(created.artifactDirectory, "comments.json"), "utf8");
    expect(JSON.parse(commentsRaw).comments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          block: {
            id: ARTIFACT_ROOT_BLOCK_ID,
            type: ARTIFACT_ROOT_BLOCK_TYPE,
            heading: null,
          },
          selection: expect.objectContaining({ quote: ARTIFACT_ROOT_TEXT }),
          body: "Keep the whole artifact focused on recovery.",
        }),
      ]),
    );
    expect(reviewed.structuredContent).toMatchObject({
      schemaVersion: ARTIFACT_SCHEMA_VERSION,
      artifactId: created.artifactId,
      reviewSessionId: created.reviewSessionId,
      reviewRound: 1,
      artifactSha256: sha256(initialMarkdown),
      commentsSha256: sha256(commentsRaw),
      comments: submitted.comments,
      decision: "revise",
      roundToken: expect.any(String),
      roundTokenSource: "submitted-review",
      nextAction: {
        type: "process-review-feedback",
        instruction: expect.stringContaining("comments.comments"),
      },
    });
    expect(JSON.parse(reviewed.content[0].text)).toEqual(reviewed.structuredContent);

    const replacement = "# Artifact\n\nBuild the MCP review bridge with recovery behavior.\n";
    const advancing = callToolTracked(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: reviewed.structuredContent.roundToken,
      markdown: replacement,
    });
    await advancing.sent;
    await waitForRound(created.artifactDirectory, 2);

    const round2 = await store.load();
    expect(round2.artifact).toMatchObject({
      artifactId: created.artifactId,
      reviewRound: 2,
      reviewSessionId: created.reviewSessionId,
    });
    expect(round2.artifact).not.toHaveProperty("location");
    expect(round2.markdown).toBe(replacement);
    expect(round2.comments).toMatchObject({
      reviewRound: 2,
      artifactSha256: sha256(replacement),
      comments: [],
    });
    expect(round2.submission).toBeUndefined();
    expect((await cancelAndRead(client, advancing)).isError).toBe(true);
  });

  it("rejects an MCP artifact when the Extension Store is configured for another global root", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { title: "Root mismatch" });
    const otherUserHome = await mkdtemp(path.join(tmpdir(), "ai-artifacts-other-home-"));
    temporaryDirectories.push(otherUserHome);
    const otherGlobalRoot = globalArtifactsRoot({ userHome: otherUserHome });
    const store = new ArtifactStore(created.artifactPath, { userHome: otherUserHome });

    await expect(store.load()).rejects.toThrow("direct child of the collection root");
    await expect(access(otherGlobalRoot)).rejects.toThrow();
  });

  it("makes both producer and consumer reject a cross-boundary schema mismatch", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { title: "Schema mismatch" });
    const store = new ArtifactStore(created.artifactPath, { userHome: fixture.userHome });
    const manifestPath = path.join(created.artifactDirectory, "artifact.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    await writeFile(manifestPath, `${JSON.stringify({ ...manifest, schemaVersion: 4 }, null, 2)}\n`, "utf8");

    await expect(store.load()).rejects.toThrow("supports version 6");
    const inspected = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    expect(inspected.isError).toBe(true);
    expect(inspected.content[0].text).toContain("supports version 6");
  });

  it("makes both producer and consumer reject a cross-boundary round mismatch", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { title: "Round mismatch" });
    const store = new ArtifactStore(created.artifactPath, { userHome: fixture.userHome });
    const commentsPath = path.join(created.artifactDirectory, "comments.json");
    const comments = JSON.parse(await readFile(commentsPath, "utf8"));
    await writeFile(commentsPath, `${JSON.stringify({ ...comments, reviewRound: 2 }, null, 2)}\n`, "utf8");

    await expect(store.load()).rejects.toThrow("current artifact review round");
    const inspected = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    expect(inspected.isError).toBe(true);
    expect(inspected.content[0].text).toContain("current artifact review round");
  });

  it("makes both producer and consumer reject a cross-boundary artifact hash mismatch", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { title: "Hash mismatch" });
    const store = new ArtifactStore(created.artifactPath, { userHome: fixture.userHome });
    await writeFile(created.artifactPath, `${initialMarkdown}\nChanged outside the lifecycle.\n`, "utf8");

    await expect(store.load()).rejects.toThrow("outside the artifact review update protocol");
    const inspected = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    expect(inspected.isError).toBe(true);
    expect(inspected.content[0].text).toContain("outside the artifact review update protocol");
  });

  it("makes both producer and consumer reject a cross-boundary review-session mismatch", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { title: "Session mismatch" });
    const store = new ArtifactStore(created.artifactPath, { userHome: fixture.userHome });
    await store.submitReview("approve");
    const submissionPath = path.join(created.artifactDirectory, "review-submission.json");
    const submission = JSON.parse(await readFile(submissionPath, "utf8"));
    await writeFile(
      submissionPath,
      `${JSON.stringify(
        {
          ...submission,
          reviewSessionId: "22222222-2222-4222-8222-222222222222",
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    await expect(store.load()).rejects.toThrow("does not belong to this artifact lifecycle");
    const inspected = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    expect(inspected.isError).toBe(true);
    expect(inspected.content[0].text).toContain("does not belong to this artifact lifecycle");
  });

  it("preserves the default create, wait, Review, advance, and wait flow", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace);
    const waiting = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    await waiting.sent;
    await submitDecision(created.artifactDirectory, "revise");
    const reviewed = await waiting.promise;
    expect(reviewed.structuredContent).toMatchObject({ decision: "revise", reviewRound: 1 });
    expect(reviewed.structuredContent.roundToken).toEqual(expect.any(String));
    expect(reviewed.structuredContent.artifactUrl).toMatch(/^file:\/\/\/.+\/artifact\.md$/);
    expect(reviewed.structuredContent.artifactLink).toBe(`[MCP bridge](${reviewed.structuredContent.artifactUrl})`);

    const replacement = "# Artifact\n\nBuild the bridge with recovery behavior.\n";
    const advancing = callToolTracked(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: reviewed.structuredContent.roundToken,
      markdown: replacement,
    });
    await advancing.sent;
    const round2 = await waitForRound(created.artifactDirectory, 2);
    expect(round2.reviewSessionId).toBe(created.reviewSessionId);
    expect(await readFile(created.artifactPath, "utf8")).toBe(replacement);
    await expect(access(path.join(created.artifactDirectory, "review-submission.json"))).rejects.toThrow();
    await submitDecision(created.artifactDirectory, "approve");
    const approved = await advancing.promise;
    expect(approved.structuredContent).toMatchObject({
      decision: "approve",
      reviewRound: 2,
      nextAction: {
        type: "execute-approved-plan",
        instruction: expect.stringContaining("Execute the approved plan immediately in this same turn"),
      },
    });
    expect(approved.structuredContent.roundToken).toBeUndefined();
    expect(approved.structuredContent.comments).toMatchObject({ reviewRound: 2, comments: [] });
    expect(JSON.parse(approved.content[0].text)).toEqual(approved.structuredContent);

    const replay = await callTool(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: reviewed.structuredContent.roundToken,
    });
    expect(replay.isError).toBe(true);
    expect(replay.structuredContent).toMatchObject({
      code: "ROUND_TOKEN_ALREADY_CONSUMED",
      expectedNextTool: "inspect_artifact",
      reuseRoundToken: false,
      useSameArtifactHandle: true,
    });
    const replayLines = replay.content[0].text.split("\n");
    const replayMetaRaw = replayLines.at(-1)!;
    const replayMsg = replayLines.slice(0, -1).join("\n");
    expect(replayMsg).toContain("ROUND_TOKEN_ALREADY_CONSUMED");
    expect(JSON.parse(replayMetaRaw)).toEqual({
      code: "ROUND_TOKEN_ALREADY_CONSUMED",
      retryable: true,
      expectedNextTool: "inspect_artifact",
      reuseRoundToken: false,
      useSameArtifactHandle: true,
    });
  });

  it.each([
    { decision: "revise" as const, kind: "spec", bodies: ["Clarify the recovery workflow."] },
    { decision: "approve" as const, kind: "spec", bodies: ["Keep this explanation available."] },
    { decision: "save" as const, kind: "implementation-plan", bodies: ["Retain this note with the review."] },
    { decision: "save" as const, kind: "implementation-plan", bodies: [] },
  ])("returns complete existing $decision feedback for $kind", async ({ decision, kind, bodies }) => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { kind });
    await submitDecision(created.artifactDirectory, decision, bodies);
    const commentsRaw = await readFile(path.join(created.artifactDirectory, "comments.json"), "utf8");

    const result = await callTool(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });

    expect(result.isError, result.content?.[0]?.text).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      decision,
      kind,
      reviewRound: 1,
      comments: JSON.parse(commentsRaw),
      commentsSha256: sha256(commentsRaw),
    });
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    if (decision === "revise") {
      expect(result.structuredContent.nextAction).toMatchObject({
        type: "process-review-feedback",
        instruction: expect.stringContaining("update_artifact"),
      });
      expect(result.structuredContent.roundToken).toEqual(expect.any(String));
      expect(result.structuredContent.roundTokenSource).toBe("submitted-review");
    } else if (decision === "approve") {
      expect(result.structuredContent.nextAction).toMatchObject({
        type: "approved",
        instruction: expect.stringContaining("Acknowledge the approval and conclude the review"),
      });
      expect(result.structuredContent.roundToken).toBeUndefined();
      expect(result.structuredContent.roundTokenSource).toBeUndefined();
    } else {
      expect(result.structuredContent.nextAction).toBeUndefined();
      expect(result.structuredContent.roundToken).toBeUndefined();
      expect(result.structuredContent.roundTokenSource).toBeUndefined();
    }
  });

  it("returns fresh advanced-round feedback and advances question-only Review without changing Markdown", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace);
    const store = new ArtifactStore(created.artifactPath, { userHome: fixture.userHome });
    const waiting = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    await waiting.sent;
    await submitDecision(created.artifactDirectory, "revise", ["Describe recovery behavior."]);
    const firstReview = await waiting.promise;
    const replacement = "# Artifact\r\n\r\nBuild the review bridge with recovery behavior.\r\n";
    const advancing = callToolTracked(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: firstReview.structuredContent.roundToken,
      markdown: replacement,
    });
    await advancing.sent;
    await waitForRound(created.artifactDirectory, 2);
    await store.addComment({
      blockId: ARTIFACT_ROOT_BLOCK_ID,
      selection: { quote: ARTIFACT_ROOT_TEXT, start: 0, end: ARTIFACT_ROOT_TEXT.length },
      body: "Why preserve the artifact during recovery?",
    });
    const submitted = await store.submitReview("revise");
    const secondReview = await advancing.promise;
    const commentsRaw = await readFile(path.join(created.artifactDirectory, "comments.json"), "utf8");

    expect(secondReview.isError, secondReview.content?.[0]?.text).not.toBe(true);
    expect(secondReview.structuredContent).toMatchObject({
      decision: "revise",
      reviewRound: 2,
      artifactSha256: sha256(replacement),
      commentsSha256: sha256(commentsRaw),
      roundToken: expect.any(String),
      roundTokenSource: "submitted-review",
      nextAction: { type: "process-review-feedback" },
    });
    expect(secondReview.structuredContent.comments).toEqual(submitted.comments);
    expect(secondReview.structuredContent.comments.comments.map((entry: any) => entry.body)).toEqual([
      "Why preserve the artifact during recovery?",
    ]);
    expect(JSON.parse(secondReview.content[0].text)).toEqual(secondReview.structuredContent);

    const questionOnlyAdvance = callToolTracked(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 2,
      roundToken: secondReview.structuredContent.roundToken,
    });
    await questionOnlyAdvance.sent;
    await waitForRound(created.artifactDirectory, 3);
    expect(await readFile(created.artifactPath, "utf8")).toBe(replacement);
    const round3 = await store.load();
    expect(round3.artifact).toMatchObject({ reviewRound: 3, artifactId: created.artifactId });
    expect(round3.comments).toMatchObject({
      reviewRound: 3,
      artifactSha256: sha256(replacement),
      comments: [],
    });
    expect(round3.submission).toBeUndefined();
    await store.submitReview("save");
    const saved = await questionOnlyAdvance.promise;
    expect(saved.structuredContent).toMatchObject({
      decision: "save",
      reviewRound: 3,
      comments: round3.comments,
    });
    expect(saved.structuredContent.nextAction).toBeUndefined();
    expect(saved.structuredContent.roundToken).toBeUndefined();
    expect(JSON.parse(saved.content[0].text)).toEqual(saved.structuredContent);
  });

  it.each(["plan", "implementation-plan"])(
    "returns an immediate execution directive when Proceed approves a %s",
    async (kind) => {
      const fixture = await workspaceFixture();
      const client = startClient(fixture.registry);
      await initialize(client);
      const created = await createArtifact(client, fixture.workspace, {
        title: `Approved ${kind}`,
        kind,
      });
      const waiting = callToolTracked(client, "wait_for_artifact_review", {
        artifactDirectory: created.artifactDirectory,
        expectedReviewRound: 1,
      });
      await waiting.sent;
      await submitDecision(created.artifactDirectory, "approve", ["Keep the approved recovery scope."]);
      const approved = await waiting.promise;
      expect(approved.isError, approved.content?.[0]?.text).not.toBe(true);
      expect(approved.structuredContent).toMatchObject({
        decision: "approve",
        kind,
        nextAction: {
          type: "execute-approved-plan",
          instruction: expect.stringContaining("Perform all in-scope code, file, workspace, and command actions"),
        },
      });
      expect(approved.structuredContent.comments.comments.map((entry: any) => entry.body)).toEqual([
        "Keep the approved recovery scope.",
      ]);
      expect(approved.structuredContent.roundToken).toBeUndefined();
      expect(JSON.parse(approved.content[0].text)).toEqual(approved.structuredContent);
    },
  );

  it("keeps the default create handle when a separate waiter is cancelled and resumed", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { title: "Cancelled waiter" });
    const firstWait = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    await firstWait.sent;
    const cancelled = await cancelAndRead(client, firstWait);
    expect(cancelled.isError).toBe(true);
    expect(cancelled.content[0].text).toContain("cancelled");
    expect(JSON.parse(await readFile(path.join(created.artifactDirectory, "artifact.json"), "utf8"))).toMatchObject({
      reviewRound: 1,
    });

    const secondWait = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    await secondWait.sent;
    await submitDecision(created.artifactDirectory, "save");
    expect((await secondWait.promise).structuredContent).toMatchObject({ decision: "save", reviewRound: 1 });

    const reconnectInspection = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
    });
    expect(reconnectInspection.structuredContent).toMatchObject({
      reviewRound: 1,
      submission: { decision: "save" },
      roundToken: expect.any(String),
    });
    const reconnecting = callToolTracked(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: reconnectInspection.structuredContent.roundToken,
    });
    await reconnecting.sent;
    await waitForRound(created.artifactDirectory, 2);
    expect(await readFile(created.artifactPath, "utf8")).toBe(initialMarkdown);
    expect((await cancelAndRead(client, reconnecting)).isError).toBe(true);
  });

  it("uses takeover to inspect comments without a submission, then advances unchanged Markdown", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { title: "Chat escape" });
    const oldWait = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    await oldWait.sent;
    await writeComments(created.artifactDirectory, ["How does reconnect work?"]);
    const inspected = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      takeover: true,
    });
    expect((await oldWait.promise).isError).toBe(true);
    expect(inspected.structuredContent.comments.comments).toHaveLength(1);
    expect(inspected.structuredContent.submission).toBeUndefined();
    expect(inspected.structuredContent.roundToken).toEqual(expect.any(String));

    const advancing = callToolTracked(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: inspected.structuredContent.roundToken,
    });
    await advancing.sent;
    await waitForRound(created.artifactDirectory, 2);
    expect(await readFile(created.artifactPath, "utf8")).toBe(initialMarkdown);
    const comments = JSON.parse(await readFile(path.join(created.artifactDirectory, "comments.json"), "utf8"));
    expect(comments).toMatchObject({ reviewRound: 2, artifactSha256: created.artifactSha256, comments: [] });
    expect((await cancelAndRead(client, advancing)).isError).toBe(true);
  });

  it("does not grant a token when inspection has no feedback and permits reattachment to the same round", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { title: "No comments" });
    const inspected = await callTool(client, "inspect_artifact", { artifactDirectory: created.artifactDirectory });
    expect(inspected.structuredContent.roundToken).toBeUndefined();
    expect(inspected.structuredContent.artifactUrl).toMatch(/^file:\/\/\/.+\/artifact\.md$/);
    expect(inspected.structuredContent.artifactLink).toBe(`[No comments](${inspected.structuredContent.artifactUrl})`);
    const waiting = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    await waiting.sent;
    await submitDecision(created.artifactDirectory, "approve");
    const approved = await waiting.promise;
    expect(approved.isError, approved.content?.[0]?.text).not.toBe(true);
    expect(approved.structuredContent).toMatchObject({ decision: "approve", reviewRound: 1 });
  });

  it("keeps waiting while a submission file is transiently incomplete", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { title: "Transient submission" });
    const waiting = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    await waiting.sent;
    await new Promise((resolve) => setTimeout(resolve, 50));

    let settled = false;
    void waiting.promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await writeFile(path.join(created.artifactDirectory, "review-submission.json"), Buffer.alloc(256));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(settled).toBe(false);

    await submitDecision(created.artifactDirectory, "approve");
    expect((await waiting.promise).structuredContent).toMatchObject({
      decision: "approve",
      reviewRound: 1,
    });
  });

  it("attaches a waiter while comments are transiently incomplete", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { title: "Transient attach" });
    await writeFile(path.join(created.artifactDirectory, "comments.json"), Buffer.alloc(256));

    const waiting = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    await waiting.sent;
    let settled = false;
    void waiting.promise.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(settled).toBe(false);

    await submitDecision(created.artifactDirectory, "approve");
    expect((await waiting.promise).structuredContent).toMatchObject({
      decision: "approve",
      reviewRound: 1,
    });
  });

  it("keeps waiting while comments are transiently incomplete beside a complete submission", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { title: "Transient comments" });
    const waiting = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    await waiting.sent;
    await new Promise((resolve) => setTimeout(resolve, 50));

    const validCommentsRaw = await writeComments(created.artifactDirectory, []);
    const validSubmissionRaw = await createSubmissionDocument(created.artifactDirectory, "approve", validCommentsRaw);
    let settled = false;
    void waiting.promise.then(() => {
      settled = true;
    });
    await writeFile(path.join(created.artifactDirectory, "comments.json"), Buffer.alloc(256));
    await atomicWrite(path.join(created.artifactDirectory, "review-submission.json"), validSubmissionRaw);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(settled).toBe(false);

    await atomicWrite(path.join(created.artifactDirectory, "comments.json"), validCommentsRaw);
    expect((await waiting.promise).structuredContent).toMatchObject({
      decision: "approve",
      reviewRound: 1,
    });
  });

  it("fails closed after bounded retries for a persistently malformed submission", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { title: "Malformed submission" });
    const waiting = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    await waiting.sent;
    await new Promise((resolve) => setTimeout(resolve, 50));

    await writeFile(path.join(created.artifactDirectory, "review-submission.json"), "{not-json", "utf8");
    const result = await waiting.promise;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("JSON");
  });

  it.each([true, undefined])(
    "blocks a waiting advance while the artifact already has a waiter (wait=%s)",
    async (wait) => {
      const fixture = await workspaceFixture();
      const client = startClient(fixture.registry);
      await initialize(client);
      const created = await createArtifact(client, fixture.workspace, { title: "Active waiter recovery" });
      await writeComments(created.artifactDirectory, ["Keep this round waiting."]);
      const inspected = await callTool(client, "inspect_artifact", { artifactDirectory: created.artifactDirectory });
      const waiting = callToolTracked(client, "wait_for_artifact_review", {
        artifactDirectory: created.artifactDirectory,
        expectedReviewRound: 1,
      });
      await waiting.sent;

      const duplicateWait = await callTool(client, "wait_for_artifact_review", {
        artifactDirectory: created.artifactDirectory,
        expectedReviewRound: 1,
      });
      expect(duplicateWait.structuredContent).toMatchObject({
        code: "ARTIFACT_ALREADY_WAITING",
        reuseRoundToken: false,
        currentReviewRound: 1,
      });
      const blockedAdvance = await callTool(client, "update_artifact", {
        artifactDirectory: created.artifactDirectory,
        expectedReviewRound: 1,
        roundToken: inspected.structuredContent.roundToken,
        wait,
      });
      expect(blockedAdvance.structuredContent).toMatchObject({
        code: "ARTIFACT_ALREADY_WAITING",
        reuseRoundToken: false,
        currentReviewRound: 1,
      });

      await submitDecision(created.artifactDirectory, "approve", ["Keep this round waiting."]);
      expect((await waiting.promise).structuredContent.decision).toBe("approve");
    },
  );

  it.each(["wait", "advance", "other-process"])(
    "keeps the %s waiter through consecutive wait=false updates and grants the submitted round",
    async (source) => {
      const fixture = await workspaceFixture();
      const client = startClient(fixture.registry);
      await initialize(client);
      const created = await createArtifact(client);
      let waiting: TrackedRequest;
      let firstRound = 1;
      if (source === "advance") {
        await submitDecision(created.artifactDirectory, "revise");
        const reviewed = await callTool(client, "wait_for_artifact_review", {
          artifactDirectory: created.artifactDirectory,
          expectedReviewRound: 1,
        });
        waiting = callToolTracked(client, "update_artifact", {
          artifactDirectory: created.artifactDirectory,
          expectedReviewRound: 1,
          roundToken: reviewed.structuredContent.roundToken,
        });
        firstRound = 2;
        await waitForRound(created.artifactDirectory, firstRound);
      } else {
        waiting = callToolTracked(client, "wait_for_artifact_review", {
          artifactDirectory: created.artifactDirectory,
          expectedReviewRound: firstRound,
        });
      }
      await waiting.sent;
      let settled = false;
      void waiting.promise.then(() => {
        settled = true;
      });
      const connectionBefore = await readFile(path.join(created.artifactDirectory, "artifact-connection.json"), "utf8");
      const updater = source === "other-process" ? startClient(fixture.registry) : client;
      if (updater !== client) await initialize(updater);
      await client.waitUntilWaiting(waiting.id);
      await updateWithoutWaiting(updater, created.artifactDirectory, firstRound);
      const committed = await updateWithoutWaiting(updater, created.artifactDirectory, firstRound + 1);
      expect(settled).toBe(false);
      // A second waiter is still rejected after updates; ownership belongs to the original request.
      const duplicate = await callTool(client, "wait_for_artifact_review", {
        artifactDirectory: created.artifactDirectory,
        expectedReviewRound: committed.reviewRound,
      });
      expect(duplicate.structuredContent.code).toBe("ARTIFACT_ALREADY_WAITING");
      await submitDecision(created.artifactDirectory, "revise", ["Feedback on the latest revision."]);
      const reviewed = await waiting.promise;
      expect(reviewed.isError, reviewed.content?.[0]?.text).not.toBe(true);
      const submittedMarkdown = await readFile(created.artifactPath, "utf8");
      expect(reviewed.structuredContent).toMatchObject({
        artifactDirectory: created.artifactDirectory,
        reviewRound: committed.reviewRound,
        artifactSha256: committed.artifactSha256,
        lineCount: 3,
        byteSize: Buffer.byteLength(submittedMarkdown, "utf8"),
        decision: "revise",
        comments: {
          reviewRound: committed.reviewRound,
          comments: [expect.objectContaining({ body: "Feedback on the latest revision." })],
        },
        nextAction: { type: "process-review-feedback" },
        roundToken: expect.any(String),
      });
      expect(JSON.parse(reviewed.content[0].text)).toEqual(reviewed.structuredContent);
      const args = {
        artifactDirectory: created.artifactDirectory,
        expectedReviewRound: committed.reviewRound,
        roundToken: reviewed.structuredContent.roundToken,
        wait: false,
      };
      const advanced = await callTool(client, "update_artifact", args);
      expect(advanced.isError, advanced.content?.[0]?.text).not.toBe(true);
      expect(advanced.structuredContent.reviewRound).toBe(committed.reviewRound + 1);
      const replay = await callTool(client, "update_artifact", args);
      expect(replay.structuredContent.code).toBe("ROUND_TOKEN_ALREADY_CONSUMED");
      expect(await readFile(path.join(created.artifactDirectory, "artifact-connection.json"), "utf8")).toBe(
        connectionBefore,
      );
    },
  );

  it.each([
    { kind: "plan", decision: "approve" as const, action: "execute-approved-plan" },
    { kind: "note", decision: "approve" as const, action: "approved" },
    { kind: "plan", decision: "save" as const, action: undefined },
  ])("returns the latest $decision result for $kind after a wait=false update", async ({ kind, decision, action }) => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, undefined, { kind });
    const waiting = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    await waiting.sent;
    const committed = await updateWithoutWaiting(client, created.artifactDirectory, 1);
    await submitDecision(created.artifactDirectory, decision, ["Latest feedback."]);
    const result = await waiting.promise;
    expect(result.isError, result.content?.[0]?.text).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      decision,
      reviewRound: 2,
      artifactSha256: committed.artifactSha256,
      comments: { comments: [expect.objectContaining({ body: "Latest feedback." })] },
    });
    expect(result.structuredContent.nextAction?.type).toBe(action);
    expect(result.structuredContent.roundToken).toBeUndefined();
  });

  it.each(["artifactId", "reviewSessionId", "reviewRound", "artifactSha256"])(
    "rejects a mismatched submission %s after accepting a newer round",
    async (field) => {
      const fixture = await workspaceFixture();
      const client = startClient(fixture.registry);
      await initialize(client);
      const created = await createArtifact(client);
      const waiting = callToolTracked(client, "wait_for_artifact_review", {
        artifactDirectory: created.artifactDirectory,
        expectedReviewRound: 1,
      });
      await waiting.sent;
      await updateWithoutWaiting(client, created.artifactDirectory, 1);
      const commentsRaw = await writeComments(created.artifactDirectory, ["Current feedback."]);
      const submission = JSON.parse(await createSubmissionDocument(created.artifactDirectory, "revise", commentsRaw));
      submission[field] = field === "reviewRound" ? 1 : field === "artifactSha256" ? "0".repeat(64) : randomUUID();
      await atomicWrite(
        path.join(created.artifactDirectory, "review-submission.json"),
        `${JSON.stringify(submission)}\n`,
      );
      const rejected = await waiting.promise;
      expect(rejected.isError).toBe(true);
      expect(rejected.structuredContent?.roundToken).toBeUndefined();
      expect(rejected.content[0].text).not.toContain("Artifact manifest identity or round mismatch");
    },
  );

  it("preserves a live waiter when a wait=false update rolls back", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry, { CODEX_ARTIFACTS_TEST_FAIL_UPDATE: "after-backup" });
    await initialize(client);
    const created = await createArtifact(client);
    const waiting = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    await waiting.sent;
    const inspected = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      intent: "explicit-chat-update",
    });
    const failed = await callTool(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: inspected.structuredContent.roundToken,
      markdown: "# Rolled back\n",
      wait: false,
    });
    expect(failed.structuredContent).toMatchObject({ code: "ADVANCE_ROLLED_BACK", reuseRoundToken: true });
    await expectNoTransactionResidue(created.artifactDirectory);
    await submitDecision(created.artifactDirectory, "save");
    expect((await waiting.promise).structuredContent).toMatchObject({ decision: "save", reviewRound: 1 });
  });

  it.each(["commit", "rollback", "delete"])(
    "keeps a waiter pending while the updater replaces its manifest, then handles %s",
    async (outcome) => {
      const fixture = await workspaceFixture();
      const client = startClient(fixture.registry);
      await initialize(client);
      const created = await createArtifact(client);
      const waiting = callToolTracked(client, "wait_for_artifact_review", {
        artifactDirectory: created.artifactDirectory,
        expectedReviewRound: 1,
      });
      await waiting.sent;
      // Confirm the waiter owns the artifact before holding the transaction open across a timer tick.
      await client.waitUntilWaiting(waiting.id);
      const duplicate = await callTool(client, "wait_for_artifact_review", {
        artifactDirectory: created.artifactDirectory,
        expectedReviewRound: 1,
      });
      expect(duplicate.structuredContent.code).toBe("ARTIFACT_ALREADY_WAITING");
      const lock = path.join(created.artifactDirectory, ".artifact-update.lock");
      const manifest = path.join(created.artifactDirectory, "artifact.json");
      const backup = `${manifest}.previous-test`;
      await atomicWrite(lock, "{}\n");
      await rename(manifest, backup);
      let settled = false;
      void waiting.promise.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      expect(settled).toBe(false);
      if (outcome === "delete") {
        await rm(created.artifactDirectory, { recursive: true, force: true });
        expect((await waiting.promise).structuredContent).toMatchObject({
          code: "ARTIFACT_NOT_FOUND",
          retryable: false,
          useSameArtifactHandle: false,
        });
        return;
      }
      if (outcome === "commit") {
        const nextManifest = { ...JSON.parse(await readFile(backup, "utf8")), reviewRound: 2 };
        await atomicWrite(manifest, `${JSON.stringify(nextManifest)}\n`);
        await writeComments(created.artifactDirectory, []);
        await rm(backup);
      } else {
        await rename(backup, manifest);
      }
      await rm(lock);
      await submitDecision(created.artifactDirectory, "save");
      expect((await waiting.promise).structuredContent).toMatchObject({
        decision: "save",
        reviewRound: outcome === "commit" ? 2 : 1,
      });
    },
  );

  it.each(["cancel", "takeover"])(
    "supports %s after preserving a waiter through a wait=false update",
    async (action) => {
      const fixture = await workspaceFixture();
      const client = startClient(fixture.registry);
      await initialize(client);
      const created = await createArtifact(client);
      const waiting = callToolTracked(client, "wait_for_artifact_review", {
        artifactDirectory: created.artifactDirectory,
        expectedReviewRound: 1,
      });
      await waiting.sent;
      await updateWithoutWaiting(client, created.artifactDirectory, 1);
      const files = ["artifact.json", "artifact.md", "comments.json", "artifact-connection.json"];
      const before = await Promise.all(
        files.map((file) => readFile(path.join(created.artifactDirectory, file), "utf8")),
      );
      if (action === "takeover") {
        const inspected = await callTool(client, "inspect_artifact", {
          artifactDirectory: created.artifactDirectory,
          takeover: true,
        });
        expect(inspected.isError).not.toBe(true);
      } else {
        client.notify("notifications/cancelled", { requestId: waiting.id });
      }
      expect((await waiting.promise).content[0].text).toContain("cancelled");
      expect(
        await Promise.all(files.map((file) => readFile(path.join(created.artifactDirectory, file), "utf8"))),
      ).toEqual(before);
      const replacement = callToolTracked(client, "wait_for_artifact_review", {
        artifactDirectory: created.artifactDirectory,
        expectedReviewRound: 2,
      });
      await replacement.sent;
      await submitDecision(created.artifactDirectory, "save");
      expect((await replacement.promise).structuredContent).toMatchObject({ decision: "save", reviewRound: 2 });
    },
  );

  it("validates arguments when intent is explicit-chat-update", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { title: "Validate intent" });

    const missingRound = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      intent: "explicit-chat-update",
    });
    expect(missingRound.isError).toBe(true);
    expect(missingRound.content[0].text).toContain(
      "expectedReviewRound is required when intent is explicit-chat-update",
    );

    const invalidIntent = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      intent: "unknown-intent",
    });
    expect(invalidIntent.isError).toBe(true);
    expect(invalidIntent.content[0].text).toContain("Invalid intent");

    const waiting = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    await waiting.sent;
    const wrongRound = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      takeover: true,
      intent: "explicit-chat-update",
      expectedReviewRound: 2,
    });
    expect(wrongRound.isError).toBe(true);
    expect(wrongRound.content[0].text).toContain("at review round 1, not 2");
    expect(wrongRound.structuredContent).toMatchObject({
      code: "ROUND_MISMATCH",
      expectedNextTool: "inspect_artifact",
      reuseRoundToken: false,
      currentReviewRound: 1,
    });
    await submitDecision(created.artifactDirectory, "approve");
    expect((await waiting.promise).structuredContent).toMatchObject({ decision: "approve", reviewRound: 1 });
  });

  it("rejects explicit-chat-update when the round has saved comments", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { title: "Chat update with comments" });
    await writeComments(created.artifactDirectory, ["Do not discard this feedback."]);
    const inspected = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      intent: "explicit-chat-update",
    });
    expect(inspected.isError).toBe(true);
    expect(inspected.content[0].text).toContain("requires an empty review round");
    expect(JSON.parse(await readFile(path.join(created.artifactDirectory, "artifact.json"), "utf8"))).toMatchObject({
      reviewRound: 1,
    });
  });

  it("rejects explicit-chat-update when the round already has a submission", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { title: "Chat update after submission" });
    await submitDecision(created.artifactDirectory, "save");
    const inspected = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      intent: "explicit-chat-update",
    });
    expect(inspected.isError).toBe(true);
    expect(inspected.content[0].text).toContain("requires an empty review round");
    expect(JSON.parse(await readFile(path.join(created.artifactDirectory, "artifact.json"), "utf8"))).toMatchObject({
      reviewRound: 1,
    });
  });

  it("grants a chat-update token on an empty round and advances with modified Markdown", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { title: "Chat update" });

    const inspected = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      takeover: true,
      expectedReviewRound: 1,
      intent: "explicit-chat-update",
    });
    expect(inspected.isError).toBeFalsy();
    expect(inspected.structuredContent.roundToken).toEqual(expect.any(String));
    expect(inspected.structuredContent.roundTokenSource).toBe("chat-update");

    const missingMarkdown = await callTool(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: inspected.structuredContent.roundToken,
    });
    expect(missingMarkdown.isError).toBe(true);
    expect(missingMarkdown.content[0].text).toContain("markdown is required when advancing with a chat-update token");

    const unchangedMarkdown = await callTool(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: inspected.structuredContent.roundToken,
      markdown: initialMarkdown,
    });
    expect(unchangedMarkdown.isError).toBe(true);
    expect(unchangedMarkdown.content[0].text).toContain(
      "updated markdown must differ from the current artifact content",
    );

    const updatedMarkdown = "# Artifact\n\nUpdated directly from chat without comments.\n";
    const advancing = callToolTracked(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: inspected.structuredContent.roundToken,
      markdown: updatedMarkdown,
    });
    await advancing.sent;
    await waitForRound(created.artifactDirectory, 2);
    expect(await readFile(created.artifactPath, "utf8")).toBe(updatedMarkdown);
    const comments = JSON.parse(await readFile(path.join(created.artifactDirectory, "comments.json"), "utf8"));
    expect(comments).toMatchObject({ reviewRound: 2, comments: [] });
    expect(await cancelAndRead(client, advancing)).toMatchObject({
      isError: true,
      structuredContent: {
        code: "ADVANCE_COMMITTED",
        expectedNextTool: "wait_for_artifact_review",
        reuseRoundToken: false,
        currentReviewRound: 2,
      },
    });
  });

  it("commits consecutive Session updates without waiting and can review the new round afterward", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, {
      title: "Session progress",
      kind: "checklist",
      conversationName: "Non-waiting updates",
    });
    const connectionPath = path.join(created.artifactDirectory, "artifact-connection.json");
    const connectionBefore = await readFile(connectionPath, "utf8");
    const store = new ArtifactStore(created.artifactPath, { userHome: fixture.userHome });

    for (const reviewRound of [1, 2]) {
      const inspected = await callTool(client, "inspect_artifact", {
        artifactDirectory: created.artifactDirectory,
        artifactConversationId: created.artifactConversationId,
        expectedReviewRound: reviewRound,
        intent: "explicit-chat-update",
      });
      expect(inspected.isError).not.toBe(true);
      const markdown = `# Progress\n\n- [x] Step ${reviewRound}\n`;
      const args = {
        artifactDirectory: created.artifactDirectory,
        expectedReviewRound: reviewRound,
        roundToken: inspected.structuredContent.roundToken,
        markdown,
        wait: false,
      };
      const updated = await callTool(client, "update_artifact", args);
      expect(updated.isError).not.toBe(true);
      expect(updated.structuredContent).toEqual({
        artifactId: created.artifactId,
        artifactDirectory: created.artifactDirectory,
        artifactPath: created.artifactPath,
        artifactUrl: created.artifactUrl,
        artifactLink: created.artifactLink,
        reviewSessionId: created.reviewSessionId,
        reviewRound: reviewRound + 1,
        artifactSha256: sha256(markdown),
        lineCount: 3,
        byteSize: Buffer.byteLength(markdown, "utf8"),
        kind: created.kind,
        title: "Session progress",
        waited: false,
      });
      expect(JSON.parse(updated.content[0].text)).toEqual(updated.structuredContent);
      expect(await readFile(created.artifactPath, "utf8")).toBe(markdown);
      expect(JSON.parse(await readFile(path.join(created.artifactDirectory, "comments.json"), "utf8"))).toMatchObject({
        reviewRound: reviewRound + 1,
        artifactSha256: sha256(markdown),
        comments: [],
      });
      const loaded = await store.load();
      expect(loaded.artifact.reviewRound).toBe(reviewRound + 1);
      expect(loaded.markdown).toBe(markdown);
      expect(await readFile(connectionPath, "utf8")).toBe(connectionBefore);
      await expectNoTransactionResidue(created.artifactDirectory);

      const replay = await callTool(client, "update_artifact", args);
      expect(replay.structuredContent).toMatchObject({ code: "ROUND_TOKEN_ALREADY_CONSUMED", reuseRoundToken: false });
      expect((await waitForRound(created.artifactDirectory, reviewRound + 1)).reviewRound).toBe(reviewRound + 1);
    }

    const waiting = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      artifactConversationId: created.artifactConversationId,
      expectedReviewRound: 3,
    });
    await waiting.sent;
    await submitDecision(created.artifactDirectory, "revise", ["Review the updated progress."]);
    const reviewed = await waiting.promise;
    expect(reviewed.isError).not.toBe(true);
    expect(reviewed.structuredContent).toMatchObject({
      reviewRound: 3,
      decision: "revise",
      comments: { comments: [expect.objectContaining({ body: "Review the updated progress." })] },
      nextAction: { type: "process-review-feedback" },
      roundToken: expect.any(String),
    });
  });

  it("allows standalone wait: false on update_artifact without Session ID", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { title: "Standalone no-wait update" });
    const inspected = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      intent: "explicit-chat-update",
    });
    const updated = await callTool(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: inspected.structuredContent.roundToken,
      markdown: "# Updated standalone without waiting\n",
      wait: false,
    });
    expect(updated.isError).not.toBe(true);
    expect(updated.structuredContent).toMatchObject({
      waited: false,
      reviewRound: 2,
    });
    expect(updated.structuredContent.artifactConversationId).toBeUndefined();
  });

  it.each([
    { label: "removed noWait key", extra: { noWait: true }, error: "unrecognized key" },
    {
      label: "removed artifactConversationId key",
      extra: { artifactConversationId: randomUUID() },
      error: "unrecognized key",
    },
    { label: "string boolean wait", extra: { wait: "false" }, error: "wait must be a boolean" },
    { label: "numeric boolean wait", extra: { wait: 1 }, error: "wait must be a boolean" },
    { label: "null boolean wait", extra: { wait: null }, error: "wait must be a boolean" },
  ])("rejects $label on update_artifact before mutation or token consumption", async (input) => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace);
    const inspected = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      intent: "explicit-chat-update",
    });
    const fileNames = ["artifact.json", "artifact.md", "comments.json", "artifact-connection.json"];
    const before = await Promise.all(
      fileNames.map((name) => readFile(path.join(created.artifactDirectory, name), "utf8")),
    );
    const baseArgs = {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: inspected.structuredContent.roundToken,
      markdown: "# Valid update after invalid input\n",
    };
    const rejected = await callTool(client, "update_artifact", {
      ...baseArgs,
      ...input.extra,
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.content[0].text).toContain(input.error);
    expect(rejected.structuredContent).toMatchObject({
      code: "INVALID_ARTIFACT_INPUT",
      retryable: true,
      expectedNextTool: "update_artifact",
      reuseRoundToken: true,
      useSameArtifactHandle: true,
      currentReviewRound: 1,
    });
    expect(
      await Promise.all(fileNames.map((name) => readFile(path.join(created.artifactDirectory, name), "utf8"))),
    ).toEqual(before);
    await expectNoTransactionResidue(created.artifactDirectory);

    const retried = await callTool(client, "update_artifact", {
      ...baseArgs,
      wait: false,
    });
    expect(retried.isError).not.toBe(true);
    expect(retried.structuredContent).toMatchObject({ waited: false, reviewRound: 2 });
  });

  it.each([
    { inSession: false, wait: undefined, decision: "revise" as const },
    { inSession: false, wait: true, decision: "approve" as const },
    { inSession: true, wait: undefined, decision: "save" as const },
    { inSession: true, wait: true, decision: "revise" as const },
  ])("keeps waiting with wait=$wait and inSession=$inSession", async ({ inSession, wait, decision }) => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(
      client,
      fixture.workspace,
      inSession ? { conversationName: "Default wait" } : {},
    );
    const inspected = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      intent: "explicit-chat-update",
    });
    const advancing = callToolTracked(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: inspected.structuredContent.roundToken,
      markdown: "# Keep the review waiter\n",
      ...(wait === undefined ? {} : { wait }),
    });
    let settled = false;
    void advancing.promise.then(() => {
      settled = true;
    });
    await advancing.sent;
    await waitForRound(created.artifactDirectory, 2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    await submitDecision(created.artifactDirectory, decision, ["Feedback remains in the review result."]);
    const result = await advancing.promise;
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      decision,
      reviewRound: 2,
      comments: { comments: [expect.objectContaining({ body: "Feedback remains in the review result." })] },
    });
    expect(result.structuredContent).not.toHaveProperty("waited");
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    if (decision === "revise") {
      expect(result.structuredContent.nextAction.type).toBe("process-review-feedback");
      expect(result.structuredContent.roundToken).toEqual(expect.any(String));
    } else if (decision === "approve") {
      expect(result.structuredContent.nextAction.type).toBe("execute-approved-plan");
    } else {
      expect(result.structuredContent).not.toHaveProperty("nextAction");
    }
  });

  it("recovers a committed non-waiting update through inspection without replaying or starting a waiter", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry, { CODEX_ARTIFACTS_TEST_FAIL_UPDATE: "after-commit" });
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace);
    const inspected = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      intent: "explicit-chat-update",
    });
    const args = {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: inspected.structuredContent.roundToken,
      markdown: "# Committed despite the failed response\n",
      wait: false,
    };
    const result = await callTool(client, "update_artifact", args);
    expect(result.structuredContent).toMatchObject({
      code: "ADVANCE_COMMITTED",
      currentReviewRound: 2,
      expectedNextTool: "inspect_artifact",
      reuseRoundToken: false,
    });
    expect(await readFile(created.artifactPath, "utf8")).toBe(args.markdown);
    expect((await callTool(client, "update_artifact", args)).structuredContent.code).toBe(
      "ROUND_TOKEN_ALREADY_CONSUMED",
    );
    const recovered = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 2,
      intent: "explicit-chat-update",
    });
    expect(recovered.isError).not.toBe(true);
    expect(recovered.structuredContent).not.toHaveProperty("markdown");
    expect(recovered.structuredContent).toMatchObject({
      reviewRound: 2,
      artifactSha256: sha256(args.markdown),
      lineCount: 1,
      byteSize: Buffer.byteLength(args.markdown, "utf8"),
      roundToken: expect.any(String),
    });
    await submitDecision(created.artifactDirectory, "save");
    const saved = await callTool(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 2,
    });
    expect(saved.structuredContent.decision).toBe("save");
  });

  it.each([true, false])("rejects a chat-update token when state changes after inspection (wait=%s)", async (wait) => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { title: "Changed chat update" });
    const inspected = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      intent: "explicit-chat-update",
    });
    await writeComments(created.artifactDirectory, ["State changed after inspection."]);

    const result = await callTool(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: inspected.structuredContent.roundToken,
      markdown: "# Artifact\n\nThis update must be rejected.\n",
      wait,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("no longer matches the inspected content");
    expect(result.structuredContent).toMatchObject({
      code: "ROUND_STATE_CHANGED",
      expectedNextTool: "inspect_artifact",
      reuseRoundToken: false,
      currentReviewRound: 1,
    });
    expect(JSON.parse(await readFile(path.join(created.artifactDirectory, "artifact.json"), "utf8"))).toMatchObject({
      reviewRound: 1,
    });
  });

  it.each(["artifact", "comments", "submission"] as const)(
    "rejects a chat token when %s state changes after inspection",
    async (target) => {
      const fixture = await workspaceFixture();
      const client = startClient(fixture.registry);
      await initialize(client);
      const created = await createArtifact(client, fixture.workspace, { title: `Changed ${target}` });
      await writeComments(created.artifactDirectory, ["Please inspect this."]);
      const inspected = await callTool(client, "inspect_artifact", { artifactDirectory: created.artifactDirectory });

      if (target === "submission") {
        await submitDecision(created.artifactDirectory, "approve", ["Please inspect this."]);
      } else if (target === "comments") {
        const commentsPath = path.join(created.artifactDirectory, "comments.json");
        const comments = JSON.parse(await readFile(commentsPath, "utf8"));
        comments.comments[0].body = "Changed after inspection.";
        await writeFile(commentsPath, `${JSON.stringify(comments, null, 2)}\n`, "utf8");
      } else {
        const markdown = `${initialMarkdown}\nChanged after inspection.\n`;
        await writeFile(created.artifactPath, markdown, "utf8");
        const commentsPath = path.join(created.artifactDirectory, "comments.json");
        const comments = JSON.parse(await readFile(commentsPath, "utf8"));
        comments.artifactSha256 = sha256(markdown);
        await writeFile(commentsPath, `${JSON.stringify(comments, null, 2)}\n`, "utf8");
      }

      const result = await callTool(client, "update_artifact", {
        artifactDirectory: created.artifactDirectory,
        expectedReviewRound: 1,
        roundToken: inspected.structuredContent.roundToken,
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("no longer matches the inspected content");
      expect(result.structuredContent).toMatchObject({
        code: "ROUND_STATE_CHANGED",
        expectedNextTool: "inspect_artifact",
        reuseRoundToken: false,
      });
      expect(JSON.parse(await readFile(path.join(created.artifactDirectory, "artifact.json"), "utf8"))).toMatchObject({
        reviewRound: 1,
      });
    },
  );

  it("issues a fresh inspection token after MCP restart", async () => {
    const fixture = await workspaceFixture();
    const firstClient = startClient(fixture.registry);
    await initialize(firstClient);
    const created = await createArtifact(firstClient, fixture.workspace, { title: "Restart" });
    await writeComments(created.artifactDirectory, ["Reconnect this artifact."]);
    const firstInspection = await callTool(firstClient, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
    });
    firstClient.stop();

    const secondClient = startClient(fixture.registry);
    await initialize(secondClient);
    const staleToken = await callTool(secondClient, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: firstInspection.structuredContent.roundToken,
    });
    expect(staleToken.structuredContent).toMatchObject({
      code: "ROUND_TOKEN_INVALID_OR_EXPIRED",
      expectedNextTool: "inspect_artifact",
      reuseRoundToken: false,
    });
    const secondInspection = await callTool(secondClient, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
    });
    expect(secondInspection.structuredContent.roundToken).toEqual(expect.any(String));
    expect(secondInspection.structuredContent.roundToken).not.toBe(firstInspection.structuredContent.roundToken);
    const advancing = callToolTracked(secondClient, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: secondInspection.structuredContent.roundToken,
    });
    await advancing.sent;
    await waitForRound(created.artifactDirectory, 2);
    expect((await cancelAndRead(secondClient, advancing)).isError).toBe(true);
  });

  it("allows only one concurrent transaction to consume a round token", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { title: "Concurrent advance" });
    await writeComments(created.artifactDirectory, ["Advance once."]);
    const inspected = await callTool(client, "inspect_artifact", { artifactDirectory: created.artifactDirectory });
    const args = {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: inspected.structuredContent.roundToken,
      markdown: "# Updated once\n",
    };
    const first = callToolTracked(client, "update_artifact", args);
    const second = callToolTracked(client, "update_artifact", args);
    await Promise.all([first.sent, second.sent]);
    await waitForRound(created.artifactDirectory, 2);
    await submitDecision(created.artifactDirectory, "approve");
    const results = await Promise.all([first.promise, second.promise]);
    expect(results.filter((result) => result.isError)).toHaveLength(1);
    expect(results.filter((result) => result.structuredContent?.decision === "approve")).toHaveLength(1);
    expect(results.find((result) => result.isError)?.structuredContent.code).toMatch(
      /ROUND_TOKEN_(IN_USE|ALREADY_CONSUMED)/,
    );
  });

  it.each([true, false])("retains the round and token when a transaction rolls back (wait=%s)", async (wait) => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry, {
      NODE_ENV: "test",
      CODEX_ARTIFACTS_TEST_FAIL_UPDATE: "after-backup",
    });
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { title: "Rollback" });
    await writeComments(created.artifactDirectory, ["Trigger rollback."]);
    const inspected = await callTool(client, "inspect_artifact", { artifactDirectory: created.artifactDirectory });
    const args = {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: inspected.structuredContent.roundToken,
      markdown: "# Must roll back\n",
      wait,
    };
    const failed = await callTool(client, "update_artifact", args);
    expect(failed.isError).toBe(true);
    expect(failed.structuredContent).toMatchObject({
      code: "ADVANCE_ROLLED_BACK",
      expectedNextTool: "update_artifact",
      reuseRoundToken: true,
      currentReviewRound: 1,
    });
    expect(await readFile(created.artifactPath, "utf8")).toBe(initialMarkdown);
    expect(JSON.parse(await readFile(path.join(created.artifactDirectory, "artifact.json"), "utf8"))).toMatchObject({
      reviewRound: 1,
    });
    if (process.platform !== "win32") {
      expect((await stat(created.artifactDirectory)).mode & 0o777).toBe(OWNER_ONLY_DIRECTORY_MODE);
      for (const fileName of ["artifact.json", "artifact.md", "comments.json"]) {
        expect((await stat(path.join(created.artifactDirectory, fileName))).mode & 0o777).toBe(OWNER_ONLY_FILE_MODE);
      }
    }
    await expectNoTransactionResidue(created.artifactDirectory);
    const retried = await callTool(client, "update_artifact", args);
    expect(retried.content[0].text).toContain("Injected artifact update failure");
    expect(retried.structuredContent).toMatchObject({ code: "ADVANCE_ROLLED_BACK", reuseRoundToken: true });
    await expectNoTransactionResidue(created.artifactDirectory);
  });

  it("advances through the Windows-lock copy fallback without replacing the artifact directory", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry, {
      NODE_ENV: "test",
      CODEX_ARTIFACTS_TEST_LOCK_ARTIFACT: "1",
    });
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { title: "Locked editor" });
    await writeComments(created.artifactDirectory, ["Update while open."]);
    const inspected = await callTool(client, "inspect_artifact", { artifactDirectory: created.artifactDirectory });
    const advancing = callToolTracked(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: inspected.structuredContent.roundToken,
      markdown: "# Updated under lock\n",
    });
    await advancing.sent;
    await waitForRound(created.artifactDirectory, 2);
    await submitDecision(created.artifactDirectory, "save");
    expect((await advancing.promise).structuredContent.decision).toBe("save");
    await expectNoTransactionResidue(created.artifactDirectory);
    expect(await readdir(fixture.globalRoot)).toHaveLength(1);
    await expect(access(path.join(fixture.workspace, ARTIFACTS_DIRECTORY))).rejects.toThrow();
  });

  it.each(["lock", "staged", "backup"] as const)(
    "rejects a linked %s transaction entry, rolls back, and removes transaction residue",
    async (target) => {
      const fixture = await workspaceFixture();
      const transactionId = `linked-${target}`;
      const client = startClient(fixture.registry, {
        CODEX_ARTIFACTS_TEST_TRANSACTION_ID: transactionId,
      });
      await initialize(client);
      const created = await createArtifact(client, fixture.workspace, { title: `Linked ${target}` });
      await writeComments(created.artifactDirectory, ["Exercise transaction path safety."]);
      const inspected = await callTool(client, "inspect_artifact", {
        artifactDirectory: created.artifactDirectory,
      });
      const outside = path.join(path.dirname(fixture.workspace), `outside-${target}`);
      await mkdir(outside);
      const linkedPath =
        target === "lock"
          ? path.join(created.artifactDirectory, ".artifact-update.lock")
          : target === "staged"
            ? `${created.artifactPath}.next-${transactionId}`
            : `${created.artifactPath}.previous-${transactionId}`;
      await createDirectoryLink(outside, linkedPath);

      const result = await callTool(client, "update_artifact", {
        artifactDirectory: created.artifactDirectory,
        expectedReviewRound: 1,
        roundToken: inspected.structuredContent.roundToken,
        markdown: "# Unsafe transaction must roll back\n",
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("symbolic links");
      expect(result.structuredContent).toMatchObject({
        code: "ADVANCE_ROLLED_BACK",
        expectedNextTool: "update_artifact",
        reuseRoundToken: true,
        currentReviewRound: 1,
      });
      expect(await readFile(created.artifactPath, "utf8")).toBe(initialMarkdown);
      expect(JSON.parse(await readFile(path.join(created.artifactDirectory, "artifact.json"), "utf8"))).toMatchObject({
        reviewRound: 1,
      });
      await expectNoTransactionResidue(created.artifactDirectory);
      expect(await readdir(outside)).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "restores owner-only permissions across advance and submitted lifecycle files",
    async () => {
      const fixture = await workspaceFixture();
      const client = startClient(fixture.registry);
      await initialize(client);
      const created = await createArtifact(client, fixture.workspace, { title: "POSIX permissions" });
      const lifecycleFiles = ["artifact.json", "artifact.md", "comments.json"];
      await Promise.all(lifecycleFiles.map((fileName) => chmod(path.join(created.artifactDirectory, fileName), 0o666)));
      await writeComments(created.artifactDirectory, ["Advance with hardened permissions."]);
      await chmod(path.join(created.artifactDirectory, "comments.json"), 0o666);
      const inspected = await callTool(client, "inspect_artifact", {
        artifactDirectory: created.artifactDirectory,
      });
      const advancing = callToolTracked(client, "update_artifact", {
        artifactDirectory: created.artifactDirectory,
        expectedReviewRound: 1,
        roundToken: inspected.structuredContent.roundToken,
        markdown: "# Owner-only round two\n",
      });
      await advancing.sent;
      await waitForRound(created.artifactDirectory, 2);
      for (const fileName of lifecycleFiles) {
        expect((await stat(path.join(created.artifactDirectory, fileName))).mode & 0o777).toBe(OWNER_ONLY_FILE_MODE);
      }
      await expectNoTransactionResidue(created.artifactDirectory);

      await submitDecision(created.artifactDirectory, "approve");
      expect((await advancing.promise).structuredContent.decision).toBe("approve");
      for (const fileName of [...lifecycleFiles, "review-submission.json"]) {
        expect((await stat(path.join(created.artifactDirectory, fileName))).mode & 0o777).toBe(OWNER_ONLY_FILE_MODE);
      }
      expect((await stat(created.artifactDirectory)).mode & 0o777).toBe(OWNER_ONLY_DIRECTORY_MODE);
      await expectNoTransactionResidue(created.artifactDirectory);
    },
  );

  it("rejects legacy workspaceRoot or workspaceEvidence on create_artifact and reports WINDOW_NOT_FOUND when no live windows", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const legacyArgs = await callTool(client, "create_artifact", {
      workspaceRoot: fixture.workspace,
      title: "Legacy args",
      kind: "implementation-plan",
      markdown: "# Legacy args\n",
    });
    expect(legacyArgs.isError).toBe(true);
    expect(legacyArgs.content[0].text).toContain("unrecognized key");

    const stale = await workspaceFixture({ stale: true });
    const staleClient = startClient(stale.registry);
    await initialize(staleClient);
    const unresolved = await callTool(staleClient, "resolve_artifact_window", { query: "workspace" });
    expect(unresolved.structuredContent).toEqual({
      status: "not-found",
      matchMode: "none",
      candidates: [],
      message: "No active VS Code windows found in the window registry.",
    });
    const staleResult = await callTool(staleClient, "create_artifact", {
      title: "Stale",
      kind: "implementation-plan",
      markdown: "# Stale\n",
    });
    expect(staleResult.isError).toBe(true);
    expect(staleResult.content[0].text).toContain("WINDOW_NOT_FOUND");
    await expect(access(stale.globalRoot)).rejects.toThrow();
  });

  it("resolves window candidates and consumes the chosen token once", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const resolved = await callTool(client, "resolve_artifact_window", {});
    expect(resolved.structuredContent).toMatchObject({
      status: "matched",
      candidates: expect.arrayContaining([
        expect.objectContaining({
          selectionToken: expect.any(String),
        }),
      ]),
    });
    const selected = resolved.structuredContent.candidates[0];

    const created = await callTool(client, "create_artifact", {
      title: "Selected window",
      kind: "implementation-plan",
      markdown: "# Content\n",
      wait: false,
      connection: {
        targetMode: "explicit-window",
        selectionToken: selected.selectionToken,
      },
    });
    expect(created.isError).toBeFalsy();
    expect(created.structuredContent.connection).toMatchObject({
      windowInstanceId: selected.windowInstanceId,
      connectionRevision: 1,
      source: "create",
    });

    const replay = await callTool(client, "create_artifact", {
      title: "Replay",
      kind: "implementation-plan",
      markdown: "# Replay\n",
      connection: {
        targetMode: "explicit-window",
        selectionToken: selected.selectionToken,
      },
    });
    expect(replay.isError).toBe(true);
    expect(replay.content[0].text).toContain("WINDOW_SELECTION_EXPIRED");
  });

  it("returns window candidates matching query across multiple windows", async () => {
    const fixture = await workspaceFixture();
    const secondWorkspace = path.join(path.dirname(fixture.workspace), "script-runner");
    await mkdir(secondWorkspace);
    const now = Date.now();
    const secondInstanceId = randomUUID();
    await writeFile(
      path.join(fixture.registry, `${secondInstanceId}.json`),
      `${JSON.stringify(
        {
          schemaVersion: 2,
          instanceId: secondInstanceId,
          processId: process.pid,
          workspaceFile: null,
          focused: false,
          folders: [{ path: secondWorkspace, realPath: await realpath(secondWorkspace) }],
          activeFile: null,
          updatedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 60_000).toISOString(),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    const client = startClient(fixture.registry);
    await initialize(client);

    const resolved = await callTool(client, "resolve_artifact_window", { query: "script-runner" });
    expect(resolved.structuredContent).toMatchObject({
      candidates: expect.arrayContaining([
        expect.objectContaining({
          windowInstanceId: secondInstanceId,
          selectionToken: expect.any(String),
        }),
      ]),
    });
  });

  it("groups candidates and returns selection-required when multiple windows exist and none are focused", async () => {
    const fixture = await workspaceFixture();
    const firstSnapshotPath = path.join(fixture.registry, (await readdir(fixture.registry))[0]!);
    const firstSnapshot = JSON.parse(await readFile(firstSnapshotPath, "utf8"));
    firstSnapshot.focused = false;
    await atomicWrite(firstSnapshotPath, `${JSON.stringify(firstSnapshot, null, 2)}\n`);

    const secondWorkspace = path.join(path.dirname(fixture.workspace), "other-window");
    await mkdir(secondWorkspace);
    const now = Date.now();
    const secondInstanceId = randomUUID();
    await writeFile(
      path.join(fixture.registry, `${secondInstanceId}.json`),
      `${JSON.stringify(
        {
          schemaVersion: 2,
          instanceId: secondInstanceId,
          processId: process.pid,
          workspaceFile: null,
          focused: false,
          folders: [{ path: secondWorkspace, realPath: await realpath(secondWorkspace) }],
          activeFile: null,
          updatedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 60_000).toISOString(),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    const client = startClient(fixture.registry);
    await initialize(client);

    const result = await callTool(client, "resolve_artifact_window", {});
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      status: "selection-required",
      candidates: expect.arrayContaining([
        expect.objectContaining({ windowInstanceId: firstSnapshot.instanceId }),
        expect.objectContaining({ windowInstanceId: secondInstanceId }),
      ]),
    });
  });

  it("invalidates window selection when selected window terminates from registry", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const resolved = await callTool(client, "resolve_artifact_window", {});
    const selected = resolved.structuredContent.candidates[0];

    const snapshotPath = path.join(fixture.registry, (await readdir(fixture.registry))[0]!);
    await rm(snapshotPath, { force: true });

    const staleSelection = await callTool(client, "create_artifact", {
      title: "Stale selection",
      kind: "implementation-plan",
      markdown: "# Stale selection\n",
      connection: {
        targetMode: "explicit-window",
        selectionToken: selected.selectionToken,
      },
    });
    expect(staleSelection.isError).toBe(true);
    expect(staleSelection.content[0].text).toContain("WINDOW_SELECTION_EXPIRED");
  });

  it("keeps window selection valid when window loses focus", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const resolved = await callTool(client, "resolve_artifact_window", {});
    const selected = resolved.structuredContent.candidates[0];

    const snapshotPath = path.join(fixture.registry, (await readdir(fixture.registry))[0]!);
    const snapshot = JSON.parse(await readFile(snapshotPath, "utf8"));
    snapshot.focused = false;
    await atomicWrite(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`);

    const created = await callTool(client, "create_artifact", {
      title: "Unfocused window creation",
      kind: "implementation-plan",
      markdown: "# Content\n",
      wait: false,
      connection: {
        targetMode: "explicit-window",
        selectionToken: selected.selectionToken,
      },
    });
    expect(created.isError).toBeFalsy();
    expect(created.structuredContent.connection).toMatchObject({
      windowInstanceId: selected.windowInstanceId,
    });
  });

  it("rejects oversized Markdown and rolls back partial creation", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const oversized = await callTool(client, "create_artifact", {
      title: "Oversized",
      kind: "implementation-plan",
      markdown: "x".repeat(2 * 1024 * 1024 + 1),
    });
    expect(oversized.content[0].text).toContain("exceeds");

    const failingClient = startClient(fixture.registry, {
      NODE_ENV: "test",
      CODEX_ARTIFACTS_TEST_FAIL_CREATE: "after-manifest",
    });
    await initialize(failingClient);
    const partial = await callTool(failingClient, "create_artifact", {
      title: "Partial",
      kind: "implementation-plan",
      markdown: "# Partial\n",
    });
    expect(partial.isError).toBe(true);
    expect(await readdir(fixture.globalRoot)).toEqual([]);
  });

  it("retries a global artifact id collision without modifying the existing directory", async () => {
    const fixture = await workspaceFixture();
    const collisionDirectory = path.join(fixture.globalRoot, "collision-artifact-001");
    await mkdir(collisionDirectory, { recursive: true });
    await writeFile(path.join(collisionDirectory, "existing.txt"), "keep", "utf8");
    const client = startClient(fixture.registry, {
      CODEX_ARTIFACTS_TEST_ARTIFACT_IDS: "collision-artifact-001,recovered-artifact-001",
    });
    await initialize(client);

    const created = await createArtifact(client, fixture.workspace, { title: "Collision" });
    expect(created.artifactId).toBe("recovered-artifact-001");
    expect(created.artifactDirectory).toBe(path.join(await realpath(fixture.globalRoot), "recovered-artifact-001"));
    expect(await readFile(path.join(collisionDirectory, "existing.txt"), "utf8")).toBe("keep");
  });

  it("rejects a linked artifact storage path without modifying its target", async () => {
    const fixture = await workspaceFixture();
    const outside = path.join(path.dirname(fixture.workspace), "outside");
    await mkdir(outside);
    await symlink(
      outside,
      path.join(fixture.userHome, ARTIFACTS_DIRECTORY),
      process.platform === "win32" ? "junction" : "dir",
    );
    const client = startClient(fixture.registry);
    await initialize(client);
    const result = await callTool(client, "create_artifact", {
      title: "Unsafe",
      kind: "implementation-plan",
      markdown: "# Unsafe\n",
    });
    expect(result.content[0].text).toContain("UNSAFE_ARTIFACT_PATH");
    expect(await readdir(outside)).toEqual([]);
  });

  it("rejects an exact artifact handle outside the global collection root before reading files", async () => {
    const fixture = await workspaceFixture();
    const outsideArtifact = path.join(fixture.workspace, "outside-artifact-001");
    await mkdir(outsideArtifact);
    const client = startClient(fixture.registry);
    await initialize(client);

    const inspected = await callTool(client, "inspect_artifact", {
      artifactDirectory: outsideArtifact,
      expectedReviewRound: 1,
    });
    expect(inspected.isError).toBe(true);
    expect(inspected.content[0].text).toContain("must be a direct child of the collection root");
  });

  it.each(["artifact.json", "artifact.md", "comments.json", "review-submission.json"])(
    "rejects a linked lifecycle file before reading its target: %s",
    async (fileName) => {
      const fixture = await workspaceFixture();
      const client = startClient(fixture.registry);
      await initialize(client);
      const created = await createArtifact(client, fixture.workspace, { title: `Linked ${fileName}` });
      const outside = path.join(path.dirname(fixture.workspace), `outside-${fileName.replace(".", "-")}`);
      await mkdir(outside);
      const lifecyclePath = path.join(created.artifactDirectory, fileName);
      await rm(lifecyclePath, { force: true });
      await createDirectoryLink(outside, lifecyclePath);

      const inspected = await callTool(client, "inspect_artifact", {
        artifactDirectory: created.artifactDirectory,
        expectedReviewRound: 1,
      });
      expect(inspected.isError).toBe(true);
      expect(inspected.content[0].text).toContain("symbolic links");
      expect(await readdir(outside)).toEqual([]);
    },
  );

  it.each([3, 4, 5])("rejects an existing schema-v%s artifact", async (schemaVersion) => {
    const fixture = await workspaceFixture();
    const artifactId = `legacy-artifact-${schemaVersion}`;
    const artifactDirectory = path.join(fixture.globalRoot, artifactId);
    await mkdir(artifactDirectory, { recursive: true });
    await writeFile(path.join(artifactDirectory, "artifact.md"), initialMarkdown, "utf8");
    const timestamp = new Date().toISOString();
    await writeFile(
      path.join(artifactDirectory, "artifact.json"),
      JSON.stringify({
        schemaVersion,
        kind: "implementation-plan",
        artifactId,
        title: `Legacy schema ${schemaVersion}`,
        createdAt: timestamp,
        updatedAt: timestamp,
        reviewRound: 1,
        location: { workspaceRoot: fixture.workspace },
        reviewSessionId: "33333333-3333-4333-8333-333333333333",
      }),
      "utf8",
    );
    await writeFile(
      path.join(artifactDirectory, "comments.json"),
      JSON.stringify({
        schemaVersion,
        artifactId,
        reviewRound: 1,
        artifactSha256: sha256(initialMarkdown),
        comments: [],
      }),
      "utf8",
    );

    const client = startClient(fixture.registry);
    await initialize(client);

    const inspected = await callTool(client, "inspect_artifact", {
      artifactDirectory,
      expectedReviewRound: 1,
    });
    expect(inspected.isError).toBe(true);
    expect(inspected.content[0].text).toContain("supports version 6");
  });

  it("generates correctly formatted and URL-encoded artifactUrl and artifactLink for paths with spaces, special characters, and Unicode", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const created = await createArtifact(client, fixture.workspace, { title: "Special & Unicode Plan #1" });
    expect(created.artifactUrl).toMatch(/^file:\/\/\/.+\/artifact\.md$/);
    expect(created.artifactLink).toBe(`[Special & Unicode Plan #1](${created.artifactUrl})`);
  });

  it("creates artifact with connection file, returns exact connection metadata, and preserves core contracts", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const created = await createArtifact(client, fixture.workspace, { title: "Connected artifact plan" });
    expect(created.connection).toBeDefined();
    expect(created.connection.schemaVersion).toBe(1);
    expect(created.connection.connectionRevision).toBe(1);
    expect(created.connection.source).toBe("create");
    expect(created.connection.openRequestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );

    const connPath = path.join(created.artifactDirectory, "artifact-connection.json");
    const connContent = JSON.parse(await readFile(connPath, "utf8"));
    expect(connContent).toEqual(created.connection);
    expect(connContent).not.toHaveProperty("workspaceRoot");
  });

  it("returns WINDOW_SELECTION_REQUIRED without creating artifact directory when multiple windows are open and none is focused", async () => {
    const fixture = await workspaceFixture();
    const firstSnapshotPath = path.join(fixture.registry, (await readdir(fixture.registry))[0]!);
    const firstSnapshot = JSON.parse(await readFile(firstSnapshotPath, "utf8"));
    firstSnapshot.focused = false;
    await atomicWrite(firstSnapshotPath, `${JSON.stringify(firstSnapshot, null, 2)}\n`);

    const now = Date.now();
    const secondInstanceId = randomUUID();
    await writeFile(
      path.join(fixture.registry, `${secondInstanceId}.json`),
      `${JSON.stringify(
        {
          schemaVersion: 2,
          instanceId: secondInstanceId,
          processId: process.pid,
          workspaceFile: null,
          focused: false,
          folders: [{ path: fixture.workspace, realPath: await realpath(fixture.workspace) }],
          activeFile: null,
          updatedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 60_000).toISOString(),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const client = startClient(fixture.registry);
    await initialize(client);

    const result = await callTool(client, "create_artifact", {
      title: "Ambiguous window plan",
      kind: "plan",
      markdown: "# Plan\n",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("WINDOW_SELECTION_REQUIRED");
    const winLines = result.content[0].text.split("\n");
    const winMetaRaw = winLines.at(-1)!;
    const winMsg = winLines.slice(0, -1).join("\n");
    expect(winMsg).toContain("WINDOW_SELECTION_REQUIRED");
    expect(JSON.parse(winMetaRaw)).toMatchObject({
      code: "WINDOW_SELECTION_REQUIRED",
      status: "selection-required",
      retryable: true,
      expectedNextTool: "create_artifact",
      lifecycleMutated: false,
      takeoverOccurred: false,
      useSameArtifactHandle: false,
      candidates: expect.arrayContaining([expect.objectContaining({ windowInstanceId: secondInstanceId })]),
    });
    expect(result.structuredContent).toMatchObject({
      status: "selection-required",
      candidates: expect.arrayContaining([expect.objectContaining({ windowInstanceId: secondInstanceId })]),
    });
    expect(result.structuredContent.candidates).toHaveLength(2);

    try {
      const files = await readdir(fixture.globalRoot);
      expect(files).toEqual([]);
    } catch (err: any) {
      expect(err.code).toBe("ENOENT");
    }
  });

  it("allows disambiguating multi-window creation using connection.selectionToken", async () => {
    const fixture = await workspaceFixture();
    const firstSnapshotPath = path.join(fixture.registry, (await readdir(fixture.registry))[0]!);
    const firstSnapshot = JSON.parse(await readFile(firstSnapshotPath, "utf8"));
    firstSnapshot.focused = false;
    await atomicWrite(firstSnapshotPath, `${JSON.stringify(firstSnapshot, null, 2)}\n`);

    const now = Date.now();
    const secondInstanceId = randomUUID();
    await writeFile(
      path.join(fixture.registry, `${secondInstanceId}.json`),
      `${JSON.stringify(
        {
          schemaVersion: 2,
          instanceId: secondInstanceId,
          processId: process.pid,
          workspaceFile: null,
          focused: false,
          folders: [{ path: fixture.workspace, realPath: await realpath(fixture.workspace) }],
          activeFile: null,
          updatedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 60_000).toISOString(),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const client = startClient(fixture.registry);
    await initialize(client);

    const preflight = await callTool(client, "create_artifact", {
      title: "Disambiguated plan",
      kind: "plan",
      markdown: "# Plan\n",
    });
    expect(preflight.isError).toBe(true);

    const targetCandidate = preflight.structuredContent.candidates.find(
      (c: any) => c.windowInstanceId === secondInstanceId,
    );
    expect(targetCandidate?.selectionToken).toBeDefined();

    const created = await callTool(client, "create_artifact", {
      title: "Disambiguated plan",
      kind: "plan",
      markdown: "# Plan\n",
      wait: false,
      connection: {
        targetMode: "explicit-window",
        selectionToken: targetCandidate.selectionToken,
      },
    });

    expect(created.isError).toBeFalsy();
    expect(created.structuredContent.connection).toMatchObject({
      windowInstanceId: secondInstanceId,
      connectionRevision: 1,
      source: "create",
    });
  });

  it("rejects invalid connection.selectionToken before mutation", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const result = await callTool(client, "create_artifact", {
      title: "Mismatched token plan",
      kind: "plan",
      markdown: "# Plan\n",
      connection: {
        targetMode: "explicit-window",
        selectionToken: randomUUID(),
      },
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("WINDOW_SELECTION_EXPIRED");
    expect(result.structuredContent).toMatchObject({
      code: "WINDOW_SELECTION_EXPIRED",
      retryable: true,
      expectedNextTool: "create_artifact",
    });

    try {
      const files = await readdir(fixture.globalRoot);
      expect(files).toEqual([]);
    } catch (err: any) {
      expect(err.code).toBe("ENOENT");
    }
  });

  it("rolls back newly allocated artifact directory if connection commit fails", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry, { CODEX_ARTIFACTS_TEST_FAIL_CREATE: "at-connection" });
    await initialize(client);

    const result = await callTool(client, "create_artifact", {
      title: "Connection failure rollback plan",
      kind: "plan",
      markdown: "# Plan\n",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Injected connection write failure");

    try {
      const files = await readdir(fixture.globalRoot);
      expect(files).toEqual([]);
    } catch (err: any) {
      expect(err.code).toBe("ENOENT");
    }
  });

  it("reconnects artifact with matching fresh window ID, updates revision and openRequestId, preserves round and comments", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const created = await createArtifact(client, fixture.workspace, { title: "Reconnect test plan" });
    expect(created.connection).toBeDefined();
    expect(created.connection.connectionRevision).toBe(1);
    expect(created.connection.source).toBe("create");

    const reconnected = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      intent: "reconnect",
    });

    expect(reconnected.isError).toBeFalsy();
    expect(reconnected.structuredContent.connection).toMatchObject({
      windowInstanceId: created.connection.windowInstanceId,
      connectionRevision: 2,
      source: "inspect",
    });
    expect(reconnected.structuredContent.connection.openRequestId).not.toBe(created.connection.openRequestId);
    expect(reconnected.structuredContent.connection.openRequestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(reconnected.structuredContent.manifest.reviewRound).toBe(1);

    const diskConn = JSON.parse(
      await readFile(path.join(created.artifactDirectory, "artifact-connection.json"), "utf8"),
    );
    expect(diskConn).toEqual(reconnected.structuredContent.connection);
  });

  it("reconnects with stale window ID by falling back to unique matching workspace window", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const created = await createArtifact(client, fixture.workspace, { title: "Stale window fallback plan" });
    const originalWindowId = created.connection.windowInstanceId;

    const now = Date.now();
    const freshInstanceId = randomUUID();
    await writeFile(
      path.join(fixture.registry, `${freshInstanceId}.json`),
      `${JSON.stringify(
        {
          schemaVersion: 2,
          instanceId: freshInstanceId,
          processId: process.pid,
          workspaceFile: null,
          focused: false,
          folders: [{ path: fixture.workspace, realPath: await realpath(fixture.workspace) }],
          activeFile: null,
          updatedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 60_000).toISOString(),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    await rm(path.join(fixture.registry, `${originalWindowId}.json`), { force: true });

    // Reconnect WITHOUT connection hint: falls back to unique matching fresh window
    const reconnectedNoHint = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      intent: "reconnect",
    });

    expect(reconnectedNoHint.isError).toBeFalsy();
    expect(reconnectedNoHint.structuredContent.connection).toMatchObject({
      windowInstanceId: freshInstanceId,
      connectionRevision: 2,
      source: "inspect",
    });

    // Reconnect WITH invalid selectionToken: fails with WINDOW_SELECTION_EXPIRED
    const reconnectedWithStaleToken = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      intent: "reconnect",
      connection: {
        targetMode: "explicit-window",
        selectionToken: randomUUID(),
      },
    });

    expect(reconnectedWithStaleToken.isError).toBe(true);
    expect(reconnectedWithStaleToken.content[0].text).toContain("WINDOW_SELECTION_EXPIRED");
    expect(reconnectedWithStaleToken.structuredContent).toMatchObject({
      code: "WINDOW_SELECTION_EXPIRED",
      retryable: true,
      expectedNextTool: "inspect_artifact",
    });
  });

  it("returns WINDOW_SELECTION_REQUIRED on reconnect when multi-window ambiguous without detaching active waiter", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const created = await createArtifact(client, fixture.workspace, { title: "Ambiguous reconnect plan" });
    const originalWindowId = created.connection.windowInstanceId;

    const waiting = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    await waiting.sent;

    // Remove original window and introduce two fresh windows for the same workspace
    await rm(path.join(fixture.registry, `${originalWindowId}.json`), { force: true });
    const now = Date.now();
    const secondInstanceId = randomUUID();
    const thirdInstanceId = randomUUID();
    for (const winId of [secondInstanceId, thirdInstanceId]) {
      await writeFile(
        path.join(fixture.registry, `${winId}.json`),
        `${JSON.stringify(
          {
            schemaVersion: 2,
            instanceId: winId,
            processId: process.pid,
            workspaceFile: null,
            focused: false,
            folders: [{ path: fixture.workspace, realPath: await realpath(fixture.workspace) }],
            activeFile: null,
            updatedAt: new Date(now).toISOString(),
            expiresAt: new Date(now + 60_000).toISOString(),
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
    }

    const reconnectAttempt = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      intent: "reconnect",
      takeover: true,
    });

    expect(reconnectAttempt.isError).toBe(true);
    expect(reconnectAttempt.content[0].text).toContain("WINDOW_SELECTION_REQUIRED");
    expect(reconnectAttempt.structuredContent).toMatchObject({
      code: "WINDOW_SELECTION_REQUIRED",
      status: "selection-required",
      retryable: true,
      expectedNextTool: "inspect_artifact",
      lifecycleMutated: false,
      takeoverOccurred: false,
      useSameArtifactHandle: true,
      candidates: expect.any(Array),
    });

    const store = new ArtifactStore(created.artifactPath, { userHome: fixture.userHome });
    await store.submitReview("approve");

    const waitResult = await waiting.promise;
    expect(waitResult.isError).toBeFalsy();
    expect(waitResult.structuredContent.decision).toBe("approve");
  });

  it("reconnect creates valid v1 connection on artifact missing artifact-connection.json", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const created = await createArtifact(client, fixture.workspace, { title: "Missing connection test" });
    const connPath = path.join(created.artifactDirectory, "artifact-connection.json");
    await rm(connPath, { force: true });

    const plainInspect = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
    });
    expect(plainInspect.isError).toBeFalsy();
    expect(plainInspect.structuredContent.connection).toBeUndefined();

    const reconnected = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      intent: "reconnect",
    });
    expect(reconnected.isError).toBeFalsy();
    expect(reconnected.structuredContent.connection).toMatchObject({
      connectionRevision: 1,
      source: "inspect",
    });
    const diskConn = JSON.parse(await readFile(connPath, "utf8"));
    expect(diskConn).toEqual(reconnected.structuredContent.connection);
  });

  it("returns ARTIFACT_CONNECTION_WRITE_FAILED recovery error and leaves lifecycle files untouched on reconnect failure", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const created = await createArtifact(client, fixture.workspace, { title: "Failing reconnect plan" });
    const connPath = path.join(created.artifactDirectory, "artifact-connection.json");
    const originalConnRaw = await readFile(connPath, "utf8");
    const manifestRaw = await readFile(path.join(created.artifactDirectory, "artifact.json"), "utf8");

    const failingClient = startClient(fixture.registry, { CODEX_ARTIFACTS_TEST_FAIL_CONNECTION_WRITE: "rename" });
    await initialize(failingClient);

    const result = await callTool(failingClient, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      intent: "reconnect",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("failed to write artifact connection");
    expect(result.structuredContent).toMatchObject({
      code: "ARTIFACT_CONNECTION_WRITE_FAILED",
      retryable: true,
      expectedNextTool: "inspect_artifact",
    });

    expect(await readFile(connPath, "utf8")).toBe(originalConnRaw);
    expect(await readFile(path.join(created.artifactDirectory, "artifact.json"), "utf8")).toBe(manifestRaw);

    const entries = await readdir(created.artifactDirectory);
    expect(entries.filter((entry) => entry.includes(".tmp-"))).toEqual([]);
    await expect(access(path.join(created.artifactDirectory, ".artifact-connection.lock"))).rejects.toThrow();
  });

  it("preserves ARTIFACT_CONNECTION_INVALID classification when invalid state is detected during connection commit", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const created = await createArtifact(client, fixture.workspace, { title: "Invalid commit-state plan" });
    const connPath = path.join(created.artifactDirectory, "artifact-connection.json");
    const originalConnRaw = await readFile(connPath, "utf8");

    const failingClient = startClient(fixture.registry, {
      CODEX_ARTIFACTS_TEST_FAIL_RECONNECT: "invalid-state-at-connection",
    });
    await initialize(failingClient);

    const result = await callTool(failingClient, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      intent: "reconnect",
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      code: "ARTIFACT_CONNECTION_INVALID",
      retryable: false,
      useSameArtifactHandle: true,
    });
    expect(result.structuredContent).not.toHaveProperty("expectedNextTool");
    expect(await readFile(connPath, "utf8")).toBe(originalConnRaw);
  });

  it("prevents replay of selectionToken on reconnect and returns WINDOW_SELECTION_EXPIRED", async () => {
    const fixture = await workspaceFixture();
    const now = Date.now();
    const secondInstanceId = randomUUID();
    await writeFile(
      path.join(fixture.registry, `${secondInstanceId}.json`),
      `${JSON.stringify(
        {
          schemaVersion: 2,
          instanceId: secondInstanceId,
          processId: process.pid,
          workspaceFile: null,
          focused: false,
          folders: [{ path: fixture.workspace, realPath: await realpath(fixture.workspace) }],
          activeFile: null,
          updatedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 60_000).toISOString(),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const firstSnapshotPath = path.join(fixture.registry, (await readdir(fixture.registry))[0]!);
    const firstSnapshot = JSON.parse(await readFile(firstSnapshotPath, "utf8"));
    firstSnapshot.focused = false;
    await atomicWrite(firstSnapshotPath, `${JSON.stringify(firstSnapshot, null, 2)}\n`);

    const client = startClient(fixture.registry);
    await initialize(client);

    const resolved = await callTool(client, "resolve_artifact_window", {});
    const targetCandidate = resolved.structuredContent.candidates.find(
      (c: any) => c.windowInstanceId === secondInstanceId,
    );
    expect(targetCandidate?.selectionToken).toBeDefined();

    const created = await callTool(client, "create_artifact", {
      title: "Replay prevention plan",
      kind: "plan",
      markdown: "# Plan\n",
      wait: false,
      connection: {
        targetMode: "explicit-window",
        selectionToken: targetCandidate.selectionToken,
      },
    });
    expect(created.isError).toBeFalsy();

    // Replay the same selection token on inspect reconnect -> MUST FAIL with WINDOW_SELECTION_EXPIRED
    const replayed = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.structuredContent.artifactDirectory,
      intent: "reconnect",
      connection: {
        targetMode: "explicit-window",
        selectionToken: targetCandidate.selectionToken,
      },
    });
    expect(replayed.isError).toBe(true);
    expect(replayed.content[0].text).toContain("WINDOW_SELECTION_EXPIRED");
    expect(replayed.structuredContent).toMatchObject({
      code: "WINDOW_SELECTION_EXPIRED",
      retryable: true,
      expectedNextTool: "inspect_artifact",
      useSameArtifactHandle: true,
    });
  });

  it("wait_for_artifact_review and update_artifact do not modify artifact-connection.json", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const created = await createArtifact(client, fixture.workspace, { title: "Preserved connection plan" });
    const connPath = path.join(created.artifactDirectory, "artifact-connection.json");
    const initialConn = JSON.parse(await readFile(connPath, "utf8"));

    const store = new ArtifactStore(created.artifactPath, { userHome: fixture.userHome });
    const loaded = await store.load();
    const paragraph = loaded.blocks.find((block) => block.type === "paragraph")!;
    const quote = "review bridge";
    const start = paragraph.text.indexOf(quote);
    await store.addComment({
      blockId: paragraph.id,
      selection: { quote, start, end: start + quote.length },
      body: "Needs revision",
    });

    const waiting = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    await waiting.sent;
    await store.submitReview("revise");
    const waitResult = await waiting.promise;
    expect(waitResult.structuredContent.decision).toBe("revise");

    expect(JSON.parse(await readFile(connPath, "utf8"))).toEqual(initialConn);

    const advancing = callToolTracked(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: waitResult.structuredContent.roundToken,
      markdown: "# Artifact Round 2\n\nUpdated content.\n",
    });
    await advancing.sent;
    await waitForRound(created.artifactDirectory, 2);

    const manifest = JSON.parse(await readFile(path.join(created.artifactDirectory, "artifact.json"), "utf8"));
    expect(manifest.reviewRound).toBe(2);

    const connAfterAdvance = JSON.parse(await readFile(connPath, "utf8"));
    expect(connAfterAdvance).toEqual(initialConn);
    expect((await cancelAndRead(client, advancing)).isError).toBe(true);
  });

  it("create ambiguity returns WINDOW_SELECTION_REQUIRED with expectedNextTool create_artifact and no directory created", async () => {
    const fixture = await workspaceFixture();
    const firstSnapshotPath = path.join(fixture.registry, (await readdir(fixture.registry))[0]!);
    const firstSnapshot = JSON.parse(await readFile(firstSnapshotPath, "utf8"));
    firstSnapshot.focused = false;
    await atomicWrite(firstSnapshotPath, `${JSON.stringify(firstSnapshot, null, 2)}\n`);

    const now = Date.now();
    const secondInstanceId = randomUUID();
    await writeFile(
      path.join(fixture.registry, `${secondInstanceId}.json`),
      `${JSON.stringify(
        {
          schemaVersion: 2,
          instanceId: secondInstanceId,
          processId: process.pid,
          workspaceFile: null,
          focused: false,
          folders: [{ path: fixture.workspace, realPath: await realpath(fixture.workspace) }],
          activeFile: null,
          updatedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 60_000).toISOString(),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const client = startClient(fixture.registry);
    await initialize(client);

    const ambiguousCreate = await callTool(client, "create_artifact", {
      title: "Ambiguous plan",
      kind: "plan",
      markdown: "# Plan\n",
    });

    expect(ambiguousCreate.isError).toBe(true);
    expect(ambiguousCreate.content[0].text).toContain("WINDOW_SELECTION_REQUIRED");
    expect(ambiguousCreate.structuredContent).toMatchObject({
      code: "WINDOW_SELECTION_REQUIRED",
      status: "selection-required",
      retryable: true,
      expectedNextTool: "create_artifact",
      lifecycleMutated: false,
      takeoverOccurred: false,
      useSameArtifactHandle: false,
      candidates: expect.any(Array),
    });

    // Verify retry with chosen token succeeds
    const token = ambiguousCreate.structuredContent.candidates[0].selectionToken;
    const successfulCreate = await callTool(client, "create_artifact", {
      title: "Ambiguous plan",
      kind: "plan",
      markdown: "# Plan\n",
      wait: false,
      connection: {
        targetMode: "explicit-window",
        selectionToken: token,
      },
    });
    expect(successfulCreate.isError).toBeFalsy();

    // Verify token replay on create returns WINDOW_SELECTION_EXPIRED with expectedNextTool create_artifact
    const replayed = await callTool(client, "create_artifact", {
      title: "Replayed plan",
      kind: "plan",
      markdown: "# Plan\n",
      connection: {
        targetMode: "explicit-window",
        selectionToken: token,
      },
    });
    expect(replayed.isError).toBe(true);
    expect(replayed.structuredContent).toMatchObject({
      code: "WINDOW_SELECTION_EXPIRED",
      retryable: true,
      expectedNextTool: "create_artifact",
    });
  });

  it("malformed connection JSON reconnect fails with ARTIFACT_CONNECTION_INVALID before takeover and preserves waiter", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const created = await createArtifact(client, fixture.workspace, { title: "Corrupt connection test" });
    const connPath = path.join(created.artifactDirectory, "artifact-connection.json");
    await writeFile(connPath, "{ corrupt json ... invalid", "utf8");

    const waiting = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    await waiting.sent;

    const failedReconnect = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      intent: "reconnect",
    });

    expect(failedReconnect.isError).toBe(true);
    expect(failedReconnect.structuredContent).toMatchObject({
      code: "ARTIFACT_CONNECTION_INVALID",
      retryable: false,
      useSameArtifactHandle: true,
    });
    expect(failedReconnect.structuredContent).not.toHaveProperty("expectedNextTool");

    // Waiter must still be alive and receive review
    const store = new ArtifactStore(created.artifactPath, { userHome: fixture.userHome });
    await store.submitReview("approve");

    const waitResult = await waiting.promise;
    expect(waitResult.isError).toBeFalsy();
    expect(waitResult.structuredContent.decision).toBe("approve");
  });

  it("reconnect with valid affinity targets non-focused window over another focused window, and increments revision", async () => {
    const fixture = await workspaceFixture();
    // Window 1 from fixture: make it non-focused
    const firstSnapshotPath = path.join(fixture.registry, (await readdir(fixture.registry))[0]!);
    const firstSnapshot = JSON.parse(await readFile(firstSnapshotPath, "utf8"));
    firstSnapshot.focused = false;
    await atomicWrite(firstSnapshotPath, `${JSON.stringify(firstSnapshot, null, 2)}\n`);
    const winAId = firstSnapshot.instanceId;

    // Window 2: focused
    const now = Date.now();
    const winBId = randomUUID();
    await writeFile(
      path.join(fixture.registry, `${winBId}.json`),
      `${JSON.stringify(
        {
          schemaVersion: 2,
          instanceId: winBId,
          processId: process.pid,
          workspaceFile: null,
          focused: true,
          folders: [{ path: fixture.workspace, realPath: await realpath(fixture.workspace) }],
          activeFile: null,
          updatedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 60_000).toISOString(),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const client = startClient(fixture.registry);
    await initialize(client);

    // Create artifact directly targeting Window A explicitly first
    const resolved = await callTool(client, "resolve_artifact_window", {});
    const tokenA = resolved.structuredContent.candidates.find(
      (c: any) => c.windowInstanceId === winAId,
    )!.selectionToken;

    const created = await createArtifact(client, fixture.workspace, {
      title: "Affinity test",
      connection: {
        targetMode: "explicit-window",
        selectionToken: tokenA,
      },
    });
    expect(created.connection.windowInstanceId).toBe(winAId);
    expect(created.connection.connectionRevision).toBe(1);

    // Reconnect with artifact-window affinity for winAId
    // Window A is non-focused, Window B is focused. Window A MUST win!
    const reconnectResult = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      intent: "reconnect",
      connection: {
        targetMode: "artifact-window",
        windowInstanceId: winAId,
      },
    });

    expect(reconnectResult.isError).toBeFalsy();
    expect(reconnectResult.structuredContent.connection).toMatchObject({
      windowInstanceId: winAId,
      connectionRevision: 2,
      source: "inspect",
    });

    // Reconnect again with same affinity: revision increments, openRequestId changes
    const reconnect2 = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      intent: "reconnect",
      connection: {
        targetMode: "artifact-window",
        windowInstanceId: winAId,
      },
    });

    expect(reconnect2.isError).toBeFalsy();
    expect(reconnect2.structuredContent.connection).toMatchObject({
      windowInstanceId: winAId,
      connectionRevision: 3,
      source: "inspect",
    });
    expect(reconnect2.structuredContent.connection.openRequestId).not.toBe(
      reconnectResult.structuredContent.connection.openRequestId,
    );

    // Reconnect with mismatched/stale hint: silently falls back to focused Window B
    const staleHintResult = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      intent: "reconnect",
      connection: {
        targetMode: "artifact-window",
        windowInstanceId: randomUUID(),
      },
    });

    expect(staleHintResult.isError).toBeFalsy();
    expect(staleHintResult.structuredContent.connection).toMatchObject({
      windowInstanceId: winBId,
      connectionRevision: 4,
      source: "inspect",
    });
  });

  it("sole window reconnect always routes to sole window even with stale/mismatched affinity hint", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const created = await createArtifact(client, fixture.workspace, { title: "Sole win test" });
    const soleWinId = created.connection.windowInstanceId;

    const deadId = randomUUID();
    const reconnectResult = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      intent: "reconnect",
      connection: {
        targetMode: "artifact-window",
        windowInstanceId: deadId,
      },
    });

    expect(reconnectResult.isError).toBeFalsy();
    expect(reconnectResult.structuredContent.connection).toMatchObject({
      windowInstanceId: soleWinId,
      connectionRevision: 2,
    });
  });

  it("rejects artifact-window input on create_artifact and non-reconnect inspect_artifact", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    // create_artifact with artifact-window must fail
    const createFail = await callTool(client, "create_artifact", {
      title: "Fail create",
      kind: "plan",
      markdown: "# Test\n",
      connection: {
        targetMode: "artifact-window",
        windowInstanceId: randomUUID(),
      },
    });
    expect(createFail.isError).toBe(true);
    expect(createFail.content[0].text).toContain("INVALID_ARTIFACT_INPUT");

    // Create a valid artifact to test inspect
    const created = await createArtifact(client, fixture.workspace, { title: "Valid" });

    // non-reconnect inspect with artifact-window must fail
    const inspectFail = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      connection: {
        targetMode: "artifact-window",
        windowInstanceId: randomUUID(),
      },
    });
    expect(inspectFail.isError).toBe(true);
    expect(inspectFail.content[0].text).toContain("INVALID_ARTIFACT_INPUT");
  });

  it("reconnect returns WINDOW_SELECTION_REQUIRED when affinity is invalid and focus is ambiguous", async () => {
    const fixture = await workspaceFixture();
    // Window 1: non-focused
    const firstSnapshotPath = path.join(fixture.registry, (await readdir(fixture.registry))[0]!);
    const firstSnapshot = JSON.parse(await readFile(firstSnapshotPath, "utf8"));
    firstSnapshot.focused = false;
    await atomicWrite(firstSnapshotPath, `${JSON.stringify(firstSnapshot, null, 2)}\n`);

    // Window 2: non-focused
    const now = Date.now();
    const secondInstanceId = randomUUID();
    await writeFile(
      path.join(fixture.registry, `${secondInstanceId}.json`),
      `${JSON.stringify(
        {
          schemaVersion: 2,
          instanceId: secondInstanceId,
          processId: process.pid,
          workspaceFile: null,
          focused: false,
          folders: [{ path: fixture.workspace, realPath: await realpath(fixture.workspace) }],
          activeFile: null,
          updatedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 60_000).toISOString(),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const client = startClient(fixture.registry);
    await initialize(client);

    // Use explicit token to create artifact on first window
    const resolved = await callTool(client, "resolve_artifact_window", {});
    const token = resolved.structuredContent.candidates[0].selectionToken;
    const created = await createArtifact(client, fixture.workspace, {
      title: "Ambiguity test",
      connection: {
        targetMode: "explicit-window",
        selectionToken: token,
      },
    });

    const connPath = path.join(created.artifactDirectory, "artifact-connection.json");
    const initialConnBytes = await readFile(connPath, "utf8");

    // Reconnect with mismatched affinity: both windows non-focused -> WINDOW_SELECTION_REQUIRED
    const ambiguousReconnect = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      intent: "reconnect",
      connection: {
        targetMode: "artifact-window",
        windowInstanceId: randomUUID(),
      },
    });

    expect(ambiguousReconnect.isError).toBe(true);
    expect(ambiguousReconnect.structuredContent).toMatchObject({
      code: "WINDOW_SELECTION_REQUIRED",
      status: "selection-required",
      retryable: true,
      expectedNextTool: "inspect_artifact",
      useSameArtifactHandle: true,
      candidates: expect.any(Array),
    });

    // Connection file must NOT be modified
    expect(await readFile(connPath, "utf8")).toBe(initialConnBytes);
  });

  it("returns ARTIFACT_NOT_FOUND when inspecting, waiting, or advancing on a missing artifact directory", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const nonExistentDirectory = path.join(fixture.globalRoot, "missing-artifact-00000000-0000-4000-8000-000000000000");

    const inspected = await callTool(client, "inspect_artifact", {
      artifactDirectory: nonExistentDirectory,
    });
    expect(inspected.isError).toBe(true);
    expect(inspected.structuredContent).toMatchObject({
      code: "ARTIFACT_NOT_FOUND",
      retryable: false,
      reuseRoundToken: false,
      useSameArtifactHandle: false,
    });

    const waiting = await callTool(client, "wait_for_artifact_review", {
      artifactDirectory: nonExistentDirectory,
      expectedReviewRound: 1,
    });
    expect(waiting.isError).toBe(true);
    expect(waiting.structuredContent).toMatchObject({
      code: "ARTIFACT_NOT_FOUND",
      retryable: false,
      reuseRoundToken: false,
      useSameArtifactHandle: false,
    });
  });

  it("terminates an active waiter with ARTIFACT_NOT_FOUND when the artifact directory is removed", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const created = await createArtifact(client, fixture.workspace, { title: "Disappearing artifact" });
    const waiting = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    await waiting.sent;

    // Simulate retention cleanup deleting the artifact while waiting
    await client.waitUntilWaiting(waiting.id);
    await rm(created.artifactDirectory, { recursive: true, force: true });

    const result = await waiting.promise;
    expect(result.isError).toBe(true);
    expect(result.structuredContent, result.content?.[0]?.text).toMatchObject({
      code: "ARTIFACT_NOT_FOUND",
      retryable: false,
      reuseRoundToken: false,
      useSameArtifactHandle: false,
    });
  });
  it("creates a new conversation on create_artifact when artifactConversationId is omitted and registers subsequent artifacts when provided", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const first = await callTool(client, "create_artifact", {
      title: "First Plan",
      kind: "implementation-plan",
      markdown: initialMarkdown,
      conversationName: "Auth Refactor Thread",
      wait: false,
    });
    expect(first.isError).not.toBe(true);
    const conversationId = first.structuredContent.artifactConversationId;
    expect(conversationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(first.structuredContent.conversationName).toBe("Auth Refactor Thread");

    const metadataRaw = JSON.parse(
      await readFile(conversationMetadataPath(conversationId, { userHome: fixture.userHome }), "utf8"),
    );
    expect(metadataRaw).toMatchObject({
      schemaVersion: 2,
      sessionId: conversationId,
      title: "Auth Refactor Thread",
      typeId: "conversation",
    });

    const firstMembership = JSON.parse(
      await readFile(
        conversationRegisteredArtifactPath(conversationId, first.structuredContent.artifactId, {
          userHome: fixture.userHome,
        }),
        "utf8",
      ),
    );
    expect(firstMembership).toMatchObject({
      schemaVersion: 1,
      artifactConversationId: conversationId,
      artifactId: first.structuredContent.artifactId,
    });

    const second = await callTool(client, "create_artifact", {
      title: "Second Plan",
      kind: "implementation-plan",
      markdown: initialMarkdown,
      artifactConversationId: conversationId,
      conversationName: "Ignored Override Name",
      wait: false,
    });
    expect(second.isError).not.toBe(true);
    expect(second.structuredContent.artifactConversationId).toBe(conversationId);
    expect(second.structuredContent.conversationName).toBe("Auth Refactor Thread");

    const secondMembership = JSON.parse(
      await readFile(
        conversationRegisteredArtifactPath(conversationId, second.structuredContent.artifactId, {
          userHome: fixture.userHome,
        }),
        "utf8",
      ),
    );
    expect(secondMembership).toMatchObject({
      schemaVersion: 1,
      artifactConversationId: conversationId,
      artifactId: second.structuredContent.artifactId,
    });
  });

  it("fails closed with CONVERSATION_NOT_FOUND before consuming window selectionToken or creating artifact directory", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const resolved = await callTool(client, "resolve_artifact_window", {});
    const selected = resolved.structuredContent.candidates[0];
    const missingConversationId = randomUUID();

    const failedCreate = await callTool(client, "create_artifact", {
      title: "Missing Conversation Create",
      kind: "implementation-plan",
      markdown: initialMarkdown,
      artifactConversationId: missingConversationId,
      connection: {
        targetMode: "explicit-window",
        selectionToken: selected.selectionToken,
      },
    });
    expect(failedCreate.isError).toBe(true);
    expect(failedCreate.structuredContent).toMatchObject({
      code: "CONVERSATION_NOT_FOUND",
      retryable: false,
      expectedNextTool: "create_artifact",
      useSameArtifactHandle: false,
    });
    await expect(access(fixture.globalRoot)).rejects.toThrow();

    // Window selection token must still be valid because pre-validation failed before resolveCreateTarget
    const validCreate = await callTool(client, "create_artifact", {
      title: "Recovered Create With Same Window Token",
      kind: "implementation-plan",
      markdown: initialMarkdown,
      conversationName: "Recovered Create With Same Window Token",
      wait: false,
      connection: {
        targetMode: "explicit-window",
        selectionToken: selected.selectionToken,
      },
    });
    expect(validCreate.isError).not.toBe(true);
    expect(validCreate.structuredContent.artifactConversationId).toEqual(expect.any(String));
    expect(validCreate.structuredContent.conversationName).toBe("Recovered Create With Same Window Token");
  });

  it("does not write conversation registry state when create_artifact fails window selection and rolls back conversation on connection commit failure", async () => {
    const fixture = await workspaceFixture();
    const firstSnapshotPath = path.join(fixture.registry, (await readdir(fixture.registry))[0]!);
    const firstSnapshot = JSON.parse(await readFile(firstSnapshotPath, "utf8"));
    firstSnapshot.focused = false;
    await atomicWrite(firstSnapshotPath, `${JSON.stringify(firstSnapshot, null, 2)}\n`);

    const now = Date.now();
    const secondInstanceId = randomUUID();
    await writeFile(
      path.join(fixture.registry, `${secondInstanceId}.json`),
      `${JSON.stringify(
        {
          schemaVersion: 2,
          instanceId: secondInstanceId,
          processId: process.pid,
          workspaceFile: null,
          focused: false,
          folders: [{ path: fixture.workspace, realPath: await realpath(fixture.workspace) }],
          activeFile: null,
          updatedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 60_000).toISOString(),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const client = startClient(fixture.registry);
    await initialize(client);

    const ambiguous = await callTool(client, "create_artifact", {
      title: "Ambiguous Conversation Plan",
      kind: "plan",
      markdown: "# Plan\n",
      conversationName: "Ambiguous Conversation Plan",
    });
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.content[0].text).toContain("WINDOW_SELECTION_REQUIRED");
    await expect(access(conversationRegistryRoot({ userHome: fixture.userHome }))).rejects.toThrow();

    // Restore focus and verify rollback when connection commit fails
    firstSnapshot.focused = true;
    await atomicWrite(firstSnapshotPath, `${JSON.stringify(firstSnapshot, null, 2)}\n`);

    const failingClient = startClient(fixture.registry, {
      NODE_ENV: "test",
      CODEX_ARTIFACTS_TEST_FAIL_CREATE: "at-connection",
    });
    await initialize(failingClient);
    const failedConnection = await callTool(failingClient, "create_artifact", {
      title: "Rolled Back Conversation Plan",
      kind: "plan",
      markdown: "# Plan\n",
      conversationName: "Rolled Back Conversation Plan",
    });
    expect(failedConnection.isError).toBe(true);
    expect(await readdir(fixture.globalRoot)).toEqual([]);
    const convRoot = conversationRegistryRoot({ userHome: fixture.userHome });
    expect(await readdir(convRoot)).toEqual([]);
  });

  it("registers or creates conversations in inspect_artifact without mutating reviewRound or artifact.json.updatedAt and echoes artifactConversationId only in wait_for_artifact_review", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const created = await createArtifact(client, fixture.workspace, { title: "Inspect Conversation Artifact" });
    const manifestBefore = JSON.parse(await readFile(path.join(created.artifactDirectory, "artifact.json"), "utf8"));

    // 1. Inspect without artifactConversationId creates a new conversation and registers the artifact
    const inspectedNewConv = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      conversationName: "Reconnected Session Thread",
    });
    expect(inspectedNewConv.isError).not.toBe(true);
    const newConvId = inspectedNewConv.structuredContent.artifactConversationId;
    expect(newConvId).toEqual(expect.any(String));
    expect(newConvId).not.toBe(created.artifactConversationId);
    expect(inspectedNewConv.structuredContent.conversationName).toBe("Reconnected Session Thread");

    const manifestAfterNewConv = JSON.parse(
      await readFile(path.join(created.artifactDirectory, "artifact.json"), "utf8"),
    );
    expect(manifestAfterNewConv.reviewRound).toBe(manifestBefore.reviewRound);
    expect(manifestAfterNewConv.updatedAt).toBe(manifestBefore.updatedAt);

    // 2. Inspect with existing artifactConversationId updates registeredAt in that conversation
    const membershipPath = conversationRegisteredArtifactPath(newConvId, created.artifactId, {
      userHome: fixture.userHome,
    });
    const firstMembership = JSON.parse(await readFile(membershipPath, "utf8"));
    await new Promise((resolve) => setTimeout(resolve, 15));

    const inspectedExistingConv = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      artifactConversationId: newConvId,
    });
    expect(inspectedExistingConv.isError).not.toBe(true);
    expect(inspectedExistingConv.structuredContent.artifactConversationId).toBe(newConvId);
    expect(inspectedExistingConv.structuredContent.conversationName).toBe("Reconnected Session Thread");

    const updatedMembership = JSON.parse(await readFile(membershipPath, "utf8"));
    expect(Date.parse(updatedMembership.registeredAt)).toBeGreaterThanOrEqual(Date.parse(firstMembership.registeredAt));

    const manifestAfterExistingConv = JSON.parse(
      await readFile(path.join(created.artifactDirectory, "artifact.json"), "utf8"),
    );
    expect(manifestAfterExistingConv.reviewRound).toBe(manifestBefore.reviewRound);
    expect(manifestAfterExistingConv.updatedAt).toBe(manifestBefore.updatedAt);

    // 3. Echo artifactConversationId in wait_for_artifact_review; update_artifact omits artifactConversationId
    await writeComments(created.artifactDirectory, ["Please update with conversation echo."]);
    await submitDecision(created.artifactDirectory, "revise", ["Please update with conversation echo."]);

    const waited = await callTool(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      artifactConversationId: newConvId,
    });
    expect(waited.isError).not.toBe(true);
    expect(waited.structuredContent.artifactConversationId).toBe(newConvId);

    const advancing = callToolTracked(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: waited.structuredContent.roundToken,
      markdown: "# Artifact\n\nUpdated in round 2.\n",
    });
    await advancing.sent;
    await waitForRound(created.artifactDirectory, 2);
    await submitDecision(created.artifactDirectory, "approve");
    const advanced = await advancing.promise;
    expect(advanced.isError).not.toBe(true);
    expect(advanced.structuredContent.artifactConversationId).toBeUndefined();
  });

  it("rejects unknown keys and malformed or missing artifactConversationId in inspect_artifact before consuming reconnect window tokens", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const created = await createArtifact(client, fixture.workspace, {
      title: "Inspect Validation Artifact",
      conversationName: "Inspect Validation Session",
    });

    const unknownKey = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      unexpectedField: "should-fail",
    });
    expect(unknownKey.isError).toBe(true);
    expect(unknownKey.content[0].text).toContain("unrecognized key(s): unexpectedField");

    const malformedConvId = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      artifactConversationId: "not-a-uuid",
    });
    expect(malformedConvId.isError).toBe(true);
    expect(malformedConvId.content[0].text).toContain("INVALID_ARTIFACT_INPUT");

    const resolved = await callTool(client, "resolve_artifact_window", {});
    const selected = resolved.structuredContent.candidates[0];
    const missingConvId = randomUUID();

    const missingConvInspect = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      intent: "reconnect",
      artifactConversationId: missingConvId,
      connection: {
        targetMode: "explicit-window",
        selectionToken: selected.selectionToken,
      },
    });
    expect(missingConvInspect.isError).toBe(true);
    expect(missingConvInspect.structuredContent).toMatchObject({
      code: "CONVERSATION_NOT_FOUND",
      retryable: false,
      expectedNextTool: "inspect_artifact",
      useSameArtifactHandle: true,
    });

    // Reconnect window selection token must still be valid because pre-validation failed before token claim/consume
    const validReconnect = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      intent: "reconnect",
      artifactConversationId: created.artifactConversationId,
      connection: {
        targetMode: "explicit-window",
        selectionToken: selected.selectionToken,
      },
    });
    expect(validReconnect.isError).not.toBe(true);
    expect(validReconnect.structuredContent.artifactConversationId).toBe(created.artifactConversationId);
  });

  it("does not mutate conversation registry when inspect_artifact reconnect fails window selection and rolls back new or existing conversation membership on connection commit failure", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const first = await createArtifact(client, fixture.workspace, {
      title: "First Artifact",
      conversationName: "First Session Thread",
    });
    const second = await createArtifact(client, fixture.workspace, {
      title: "Second Artifact",
      conversationName: "Second Session Thread",
    });
    const convRoot = conversationRegistryRoot({ userHome: fixture.userHome });

    const firstMembershipPath = conversationRegisteredArtifactPath(first.artifactConversationId, first.artifactId, {
      userHome: fixture.userHome,
    });
    const initialFirstMembership = JSON.parse(await readFile(firstMembershipPath, "utf8"));

    // 1. Reconnect window selection failure happens before any conversation creation or membership mutation
    const firstSnapshotPath = path.join(fixture.registry, (await readdir(fixture.registry))[0]!);
    const firstSnapshot = JSON.parse(await readFile(firstSnapshotPath, "utf8"));
    firstSnapshot.focused = false;
    await atomicWrite(firstSnapshotPath, `${JSON.stringify(firstSnapshot, null, 2)}\n`);

    const now = Date.now();
    const secondInstanceId = randomUUID();
    await writeFile(
      path.join(fixture.registry, `${secondInstanceId}.json`),
      `${JSON.stringify(
        {
          schemaVersion: 2,
          instanceId: secondInstanceId,
          processId: process.pid,
          workspaceFile: null,
          focused: false,
          folders: [{ path: fixture.workspace, realPath: await realpath(fixture.workspace) }],
          activeFile: null,
          updatedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 60_000).toISOString(),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const conversationsBeforeAmbiguous = (await readdir(convRoot)).sort();
    const ambiguousReconnect = await callTool(client, "inspect_artifact", {
      artifactDirectory: first.artifactDirectory,
      intent: "reconnect",
      connection: {
        targetMode: "artifact-window",
        windowInstanceId: randomUUID(),
      },
    });
    expect(ambiguousReconnect.isError).toBe(true);
    expect(ambiguousReconnect.structuredContent).toMatchObject({
      code: "WINDOW_SELECTION_REQUIRED",
    });
    expect((await readdir(convRoot)).sort()).toEqual(conversationsBeforeAmbiguous);
    expect(JSON.parse(await readFile(firstMembershipPath, "utf8"))).toEqual(initialFirstMembership);

    // Restore focus and test connection commit failures during reconnect
    firstSnapshot.focused = true;
    await atomicWrite(firstSnapshotPath, `${JSON.stringify(firstSnapshot, null, 2)}\n`);

    const failingClient = startClient(fixture.registry, {
      NODE_ENV: "test",
      CODEX_ARTIFACTS_TEST_FAIL_RECONNECT: "invalid-state-at-connection",
    });
    await initialize(failingClient);

    // 2a. Failure when creating a new conversation on reconnect removes the newly created conversation
    const failedNewConvReconnect = await callTool(failingClient, "inspect_artifact", {
      artifactDirectory: first.artifactDirectory,
      intent: "reconnect",
      conversationName: "Should Roll Back New Conversation",
    });
    expect(failedNewConvReconnect.isError).toBe(true);
    expect((await readdir(convRoot)).sort()).toEqual(conversationsBeforeAmbiguous);

    // 2b. Failure when registering an artifact into an existing conversation where it was NOT a member removes the membership
    const secondInFirstConvPath = conversationRegisteredArtifactPath(first.artifactConversationId, second.artifactId, {
      userHome: fixture.userHome,
    });
    const failedExistingNewMember = await callTool(failingClient, "inspect_artifact", {
      artifactDirectory: second.artifactDirectory,
      intent: "reconnect",
      artifactConversationId: first.artifactConversationId,
    });
    expect(failedExistingNewMember.isError).toBe(true);
    await expect(access(secondInFirstConvPath)).rejects.toThrow();

    // 2c. Failure when re-registering an existing member restores its previous registeredAt
    await new Promise((resolve) => setTimeout(resolve, 15));
    const failedExistingMemberUpdate = await callTool(failingClient, "inspect_artifact", {
      artifactDirectory: first.artifactDirectory,
      intent: "reconnect",
      artifactConversationId: first.artifactConversationId,
    });
    expect(failedExistingMemberUpdate.isError).toBe(true);
    expect(JSON.parse(await readFile(firstMembershipPath, "utf8"))).toEqual(initialFirstMembership);
  });

  it("rejects conversation v1 with CONVERSATION_MIGRATION_REQUIRED on create_artifact and inspect_artifact before mutation", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const v1ConvId = randomUUID();
    const v1Dir = path.join(conversationRegistryRoot({ userHome: fixture.userHome }), v1ConvId);
    await mkdir(path.join(v1Dir, "registered-artifacts"), { recursive: true });
    await writeFile(
      path.join(v1Dir, "conversation.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          artifactConversationId: v1ConvId,
          conversationName: "Legacy V1 Thread",
          createdAt: "2026-04-10T10:00:00.000Z",
        },
        null,
        2,
      ),
      "utf8",
    );

    // 1. create_artifact with v1 conversation ID fails closed
    const createResult = await callTool(client, "create_artifact", {
      title: "Should Fail On V1",
      kind: "plan",
      markdown: "# Header\n",
      artifactConversationId: v1ConvId,
    });
    expect(createResult.isError).toBe(true);
    expect(createResult.content[0].text).toContain("CONVERSATION_MIGRATION_REQUIRED");
    expect(createResult.structuredContent).toMatchObject({
      code: "CONVERSATION_MIGRATION_REQUIRED",
      artifactConversationId: v1ConvId,
      retryable: false,
    });

    // Verify no artifacts created in workspace/home
    const regArtifacts = await readdir(path.join(v1Dir, "registered-artifacts"));
    expect(regArtifacts).toHaveLength(0);

    // 2. inspect_artifact with v1 conversation ID fails closed
    const validArtifact = await createArtifact(client, fixture.workspace, { title: "Valid Artifact" });
    const inspectResult = await callTool(client, "inspect_artifact", {
      artifactDirectory: validArtifact.artifactDirectory,
      artifactConversationId: v1ConvId,
    });
    expect(inspectResult.isError).toBe(true);
    expect(inspectResult.content[0].text).toContain("CONVERSATION_MIGRATION_REQUIRED");
    expect(inspectResult.structuredContent).toMatchObject({
      code: "CONVERSATION_MIGRATION_REQUIRED",
      artifactConversationId: v1ConvId,
      retryable: false,
    });

    // Verify v1 registered-artifacts was untouched
    expect(await readdir(path.join(v1Dir, "registered-artifacts"))).toHaveLength(0);
  });

  it("standalone artifact create, inspect, wait, and advance completely isolate from work sessions", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    // 1. Standalone create
    const created = await callTool(client, "create_artifact", {
      title: "Pure Standalone Plan",
      kind: "plan",
      markdown: "# Standalone\n\nPure standalone behavior.\n",
      wait: false,
    });
    expect(created.isError).toBeFalsy();
    expect(created.structuredContent.session).toBeNull();
    expect(created.structuredContent.artifactConversationId).toBeUndefined();
    expect(created.structuredContent.conversationName).toBeUndefined();

    // Verify conversation registry directory was NOT created
    const convRoot = conversationRegistryRoot({ userHome: fixture.userHome });
    const convEntries = await readdir(convRoot).catch(() => []);
    expect(convEntries).toEqual([]);

    // 2. Standalone inspect
    const inspected = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.structuredContent.artifactDirectory,
    });
    expect(inspected.isError).toBeFalsy();
    expect(inspected.structuredContent.session).toBeNull();
    expect(inspected.structuredContent.artifactConversationId).toBeUndefined();
    expect(inspected.structuredContent.conversationName).toBeUndefined();

    // 3. Wait on standalone artifact
    const waiting = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.structuredContent.artifactDirectory,
      expectedReviewRound: 1,
    });
    await waiting.sent;

    // Simulate approval submit
    const store = new ArtifactStore(created.structuredContent.artifactPath, { userHome: fixture.userHome });
    await store.submitReview("approve");

    const result = await waiting.promise;
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.nextAction).toMatchObject({ type: "execute-approved-plan" });
    expect(result.structuredContent.artifactConversationId).toBeUndefined();

    // Conversation registry must remain completely untouched
    const finalConvEntries = await readdir(convRoot).catch(() => []);
    expect(finalConvEntries).toEqual([]);
  });

  describe("dynamic kind re-read during wait", () => {
    it("reflects updated kind when changed from plan to non-plan while waiter is waiting", async () => {
      const fixture = await workspaceFixture();
      const client = startClient(fixture.registry);
      await initialize(client);

      const created = await callTool(client, "create_artifact", {
        title: "Dynamic Kind Test",
        kind: "implementation-plan",
        markdown: "# Content\nWill change type.",
        wait: false,
      });
      expect(created.isError).toBeFalsy();

      const waiting = callToolTracked(client, "wait_for_artifact_review", {
        artifactDirectory: created.structuredContent.artifactDirectory,
        expectedReviewRound: 1,
      });
      await waiting.sent;

      const store = new ArtifactStore(created.structuredContent.artifactPath, { userHome: fixture.userHome });
      await store.updateMetadata({ kind: "note" });
      await store.submitReview("approve");

      const result = await waiting.promise;
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent.kind).toBe("note");
      expect(result.structuredContent.nextAction).toMatchObject({
        type: "approved",
      });
    });

    it("reflects updated kind when changed from non-plan to plan while waiter is waiting", async () => {
      const fixture = await workspaceFixture();
      const client = startClient(fixture.registry);
      await initialize(client);

      const created = await callTool(client, "create_artifact", {
        title: "Dynamic Kind To Plan Test",
        kind: "note",
        markdown: "# Note Content\nWill change to plan.",
        wait: false,
      });
      expect(created.isError).toBeFalsy();

      const waiting = callToolTracked(client, "wait_for_artifact_review", {
        artifactDirectory: created.structuredContent.artifactDirectory,
        expectedReviewRound: 1,
      });
      await waiting.sent;

      const store = new ArtifactStore(created.structuredContent.artifactPath, { userHome: fixture.userHome });
      await store.updateMetadata({ kind: "plan" });
      await store.submitReview("approve");

      const result = await waiting.promise;
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent.kind).toBe("plan");
      expect(result.structuredContent.nextAction).toMatchObject({
        type: "execute-approved-plan",
      });
    });
  });

  describe("Phase 2.1 wait integration on create_artifact and inspect_artifact", () => {
    it("create_artifact returns its handle, session, and connection before review by default", async () => {
      const fixture = await workspaceFixture();
      const client = startClient(fixture.registry);
      await initialize(client);

      const result = await callTool(client, "create_artifact", {
        title: "Create Before Review",
        kind: "plan",
        markdown: "# Plan\n\nReturn the handle first.\n",
        conversationName: "Create Before Wait",
      });

      expect(result.isError).not.toBe(true);
      const created = result.structuredContent;
      expect(created).toMatchObject({
        artifactDirectory: expect.any(String),
        artifactId: expect.any(String),
        reviewRound: 1,
        artifactLink: expect.any(String),
        connection: { connectionRevision: 1, source: "create" },
        session: { title: "Create Before Wait" },
      });
      for (const field of ["decision", "comments", "roundToken", "nextAction"]) {
        expect(created).not.toHaveProperty(field);
      }
      await expect(access(path.join(created.artifactDirectory, "review-submission.json"))).rejects.toThrow();
      expect(JSON.parse(result.content[0].text)).toEqual(created);
    });

    it("create_artifact with explicit wait=true returns merged handle, session, connection, and review result", async () => {
      const fixture = await workspaceFixture();
      const client = startClient(fixture.registry);
      await initialize(client);

      const creating = callToolTracked(client, "create_artifact", {
        title: "Create And Wait Explicitly",
        kind: "plan",
        markdown: "# Plan\n\nWait by explicit request.\n",
        wait: true,
        conversationName: "Create Wait Thread",
      });
      await creating.sent;

      const createdDir = await waitUntil(async () => {
        const entries = await readdir(fixture.globalRoot).catch(() => []);
        if (entries.length !== 1) return undefined;
        return path.join(fixture.globalRoot, entries[0]!);
      });
      await waitForRound(createdDir, 1);

      const store = new ArtifactStore(path.join(createdDir, "artifact.md"), { userHome: fixture.userHome });
      await store.submitReview("approve");

      const result = await creating.promise;
      expect(result.isError, result.content?.[0]?.text).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        artifactDirectory: createdDir,
        reviewRound: 1,
        kind: "plan",
        decision: "approve",
        conversationName: "Create Wait Thread",
        connection: {
          connectionRevision: 1,
          source: "create",
        },
        session: {
          sessionId: result.structuredContent.artifactConversationId,
          title: "Create Wait Thread",
        },
        nextAction: {
          type: "execute-approved-plan",
        },
      });
      expect(result.structuredContent).not.toHaveProperty("roundTokenSource");
      expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    });

    it("create_artifact with wait=true preserves handle, session, and connection on post-create wait cancellation and ARTIFACT_NOT_FOUND", async () => {
      const fixture = await workspaceFixture();
      const client = startClient(fixture.registry);
      await initialize(client);

      // 1. Cancellation after creation
      const creating = callToolTracked(client, "create_artifact", {
        title: "Cancel After Create",
        kind: "spec",
        markdown: "# Spec\n\nCancel during initial wait.\n",
        wait: true,
        conversationName: "Post Create Cancel Session",
      });
      await creating.sent;

      const firstDir = await waitUntil(async () => {
        const entries = await readdir(fixture.globalRoot).catch(() => []);
        if (entries.length !== 1) return undefined;
        return path.join(fixture.globalRoot, entries[0]!);
      });
      await waitForRound(firstDir, 1);
      await client.waitUntilWaiting(creating.id);

      const cancelled = await cancelAndRead(client, creating);
      expect(cancelled.isError).toBe(true);
      expect(cancelled.structuredContent).toMatchObject({
        artifactDirectory: firstDir,
        reviewRound: 1,
        kind: "spec",
        artifactConversationId: expect.any(String),
        conversationName: "Post Create Cancel Session",
        session: {
          title: "Post Create Cancel Session",
        },
        connection: {
          connectionRevision: 1,
          source: "create",
        },
        expectedNextTool: "inspect_artifact",
        useSameArtifactHandle: true,
        retryable: true,
      });
      expect(cancelled.structuredContent).not.toHaveProperty("currentReviewRound");

      // 2. Post-create ARTIFACT_NOT_FOUND preserves created handle/session/connection, keeps useSameArtifactHandle=false & retryable=false, and does not hardcode currentReviewRound
      const creatingDeleted = callToolTracked(client, "create_artifact", {
        title: "Delete During Wait",
        kind: "spec",
        markdown: "# Deleted Spec\n",
        wait: true,
      });
      await creatingDeleted.sent;

      const secondDir = await waitUntil(async () => {
        const entries = await readdir(fixture.globalRoot).catch(() => []);
        const added = entries.find((entry) => path.join(fixture.globalRoot, entry) !== firstDir);
        if (!added) return undefined;
        return path.join(fixture.globalRoot, added);
      });
      await waitForRound(secondDir, 1);
      await client.waitUntilWaiting(creatingDeleted.id);
      await rm(secondDir, { recursive: true, force: true });

      const missingResult = await creatingDeleted.promise;
      expect(missingResult.isError).toBe(true);
      expect(missingResult.structuredContent).toMatchObject({
        code: "ARTIFACT_NOT_FOUND",
        artifactDirectory: secondDir,
        reviewRound: 1,
        session: null,
        connection: {
          connectionRevision: 1,
          source: "create",
        },
        retryable: false,
        useSameArtifactHandle: false,
      });
      expect(missingResult.structuredContent).not.toHaveProperty("currentReviewRound");
    });

    it("inspect_artifact with wait=true returns immediately for saved comments, existing submission, or explicit-chat-update", async () => {
      const fixture = await workspaceFixture();
      const client = startClient(fixture.registry);
      await initialize(client);

      // 1. Saved unsubmitted comments
      const withComments = await createArtifact(client, fixture.workspace, { title: "Inspect wait comments" });
      await writeComments(withComments.artifactDirectory, ["Saved feedback without submission"]);
      const inspectedComments = await callTool(client, "inspect_artifact", {
        artifactDirectory: withComments.artifactDirectory,
        wait: true,
      });
      expect(inspectedComments.isError).toBeFalsy();
      expect(inspectedComments.structuredContent).toMatchObject({
        roundToken: expect.any(String),
        roundTokenSource: "chat-inspection",
      });
      expect(inspectedComments.structuredContent).not.toHaveProperty("decision");

      // 2. Existing submission (also mints chat-inspection roundToken unless explicit-chat-update overrides)
      const withSubmission = await createArtifact(client, fixture.workspace, { title: "Inspect wait submission" });
      await submitDecision(withSubmission.artifactDirectory, "revise", ["Existing revise"]);
      const inspectedSubmission = await callTool(client, "inspect_artifact", {
        artifactDirectory: withSubmission.artifactDirectory,
        wait: true,
      });
      expect(inspectedSubmission.isError).toBeFalsy();
      expect(inspectedSubmission.structuredContent).toMatchObject({
        roundToken: expect.any(String),
        roundTokenSource: "chat-inspection",
        submission: { decision: "revise" },
      });
      expect(inspectedSubmission.structuredContent).not.toHaveProperty("decision");

      // 3. explicit-chat-update returns immediately with chat-update token
      const emptyForUpdate = await createArtifact(client, fixture.workspace, { title: "Inspect wait chat update" });
      const inspectedUpdate = await callTool(client, "inspect_artifact", {
        artifactDirectory: emptyForUpdate.artifactDirectory,
        expectedReviewRound: 1,
        intent: "explicit-chat-update",
        wait: true,
      });
      expect(inspectedUpdate.isError).toBeFalsy();
      expect(inspectedUpdate.structuredContent).toMatchObject({
        roundToken: expect.any(String),
        roundTokenSource: "chat-update",
      });
      expect(inspectedUpdate.structuredContent).not.toHaveProperty("decision");
    });

    it("inspect_artifact with wait=true attaches waiter on empty round and returns consistent round-2 snapshot + review fields", async () => {
      const fixture = await workspaceFixture();
      const client = startClient(fixture.registry);
      await initialize(client);

      const created = await createArtifact(client, fixture.workspace, {
        title: "Round 2 Inspect Wait",
        kind: "spec",
        markdown: "# Round 1\n",
        conversationName: "Inspect Wait Session",
      });

      const chatInspect = await callTool(client, "inspect_artifact", {
        artifactDirectory: created.artifactDirectory,
        expectedReviewRound: 1,
        intent: "explicit-chat-update",
      });
      const round2Markdown = "# Round 2\n\nUpdated without waiting.\n";
      const updated = await callTool(client, "update_artifact", {
        artifactDirectory: created.artifactDirectory,
        expectedReviewRound: 1,
        roundToken: chatInspect.structuredContent.roundToken,
        markdown: round2Markdown,
        wait: false,
      });
      expect(updated.isError).toBeFalsy();
      expect(updated.structuredContent.reviewRound).toBe(2);

      const inspectWaiting = callToolTracked(client, "inspect_artifact", {
        artifactDirectory: created.artifactDirectory,
        artifactConversationId: created.artifactConversationId,
        wait: true,
      });
      await inspectWaiting.sent;
      await client.waitUntilWaiting(inspectWaiting.id);

      await submitDecision(created.artifactDirectory, "revise", ["Round 2 needs one more tweak"]);
      const inspected = await inspectWaiting.promise;
      expect(inspected.isError, inspected.content?.[0]?.text).not.toBe(true);
      expect(inspected.structuredContent).not.toHaveProperty("markdown");
      expect(inspected.structuredContent).toMatchObject({
        artifactDirectory: created.artifactDirectory,
        reviewRound: 2,
        artifactSha256: sha256(round2Markdown),
        lineCount: 3,
        byteSize: Buffer.byteLength(round2Markdown, "utf8"),
        manifest: { reviewRound: 2 },
        submission: { decision: "revise", reviewRound: 2 },
        decision: "revise",
        roundToken: expect.any(String),
        roundTokenSource: "submitted-review",
        nextAction: { type: "process-review-feedback" },
        session: {
          title: "Inspect Wait Session",
        },
        comments: {
          reviewRound: 2,
          comments: [expect.objectContaining({ body: "Round 2 needs one more tweak" })],
        },
      });
      expect(JSON.parse(inspected.content[0].text)).toEqual(inspected.structuredContent);
    });

    it("inspect_artifact with wait=true preserves completed inspection/connection and live waiter on ARTIFACT_ALREADY_WAITING", async () => {
      const fixture = await workspaceFixture();
      const client = startClient(fixture.registry);
      await initialize(client);

      const created = await createArtifact(client, fixture.workspace, {
        title: "Already Waiting On Inspect",
        conversationName: "Live Waiter Session",
      });

      const liveWait = callToolTracked(client, "wait_for_artifact_review", {
        artifactDirectory: created.artifactDirectory,
        expectedReviewRound: 1,
      });
      await liveWait.sent;
      await client.waitUntilWaiting(liveWait.id);

      // Reconnect + wait=true without takeover fails at wait step while preserving inspection & incremented connection
      const conflicted = await callTool(client, "inspect_artifact", {
        artifactDirectory: created.artifactDirectory,
        artifactConversationId: created.artifactConversationId,
        intent: "reconnect",
        wait: true,
      });
      expect(conflicted.isError).toBe(true);
      expect(conflicted.structuredContent).toMatchObject({
        code: "ARTIFACT_ALREADY_WAITING",
        retryable: true,
        currentReviewRound: 1,
        artifactDirectory: created.artifactDirectory,
        reviewRound: 1,
        connection: {
          connectionRevision: 2,
          source: "inspect",
        },
        session: {
          title: "Live Waiter Session",
        },
      });
      const conflictLines = conflicted.content[0].text.split("\n");
      const conflictMetaRaw = conflictLines.at(-1)!;
      const conflictMsg = conflictLines.slice(0, -1).join("\n");
      expect(conflictMsg).toContain("ARTIFACT_ALREADY_WAITING");
      const conflictMeta = JSON.parse(conflictMetaRaw);
      expect(conflictMeta).toMatchObject({
        code: "ARTIFACT_ALREADY_WAITING",
        retryable: true,
        currentReviewRound: 1,
        artifactDirectory: created.artifactDirectory,
        artifactId: created.artifactId,
        reviewRound: 1,
        artifactConversationId: created.artifactConversationId,
      });
      expect(conflictMeta).not.toHaveProperty("markdown");
      expect(conflictMeta).not.toHaveProperty("session");

      // Original live waiter is still alive and receives the submitted decision
      await submitDecision(created.artifactDirectory, "save");
      const liveResult = await liveWait.promise;
      expect(liveResult.isError).toBeFalsy();
      expect(liveResult.structuredContent).toMatchObject({
        decision: "save",
        reviewRound: 1,
      });
    });
  });
});

describe("write_artifact_feedback MCP tool", () => {
  it("exposes write_artifact_feedback with general-only strict schema and annotations", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const toolsResponse = await client.request("tools/list");
    const feedbackTool = toolsResponse.tools.find((t: any) => t.name === "write_artifact_feedback");
    expect(feedbackTool).toBeDefined();
    expect(feedbackTool.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    });
    expect(feedbackTool.inputSchema).toMatchObject({
      type: "object",
      required: ["artifactDirectory", "comments"],
      additionalProperties: false,
      properties: {
        artifactDirectory: { type: "string" },
        comments: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["body"],
            additionalProperties: false,
            properties: {
              body: { type: "string", minLength: 1 },
            },
          },
        },
        submit: {
          type: "boolean",
          default: false,
        },
      },
    });
  });

  it("saves general comment batches without submit (omitted or false), replaces prior comments, keeps waiter pending, and works without active Session or live windows", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { kind: "analysis", title: "Comment Only" });
    const manifestPath = path.join(created.artifactDirectory, "artifact.json");
    const commentsPath = path.join(created.artifactDirectory, "comments.json");
    const submissionPath = path.join(created.artifactDirectory, "review-submission.json");
    const connectionPath = path.join(created.artifactDirectory, "artifact-connection.json");

    await writeComments(created.artifactDirectory, ["User inline note to be replaced."]);
    const manifestBefore = await readFile(manifestPath, "utf8");
    const markdownBefore = await readFile(created.artifactPath, "utf8");
    const connectionBefore = await readFile(connectionPath, "utf8");

    // Simulate no active VS Code windows at feedback write time.
    await rm(fixture.registry, { recursive: true, force: true });
    await mkdir(fixture.registry, { recursive: true });

    const waiting = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    await client.waitUntilWaiting(waiting.id);
    let settled = false;
    void waiting.promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    const omittedSubmit = await callTool(client, "write_artifact_feedback", {
      artifactDirectory: created.artifactDirectory,
      comments: [{ body: "  First general note  " }, { body: "Second general note" }],
    });
    expect(omittedSubmit.isError, omittedSubmit.content?.[0]?.text).not.toBe(true);
    const expectedReceiptOne = {
      artifactDirectory: created.artifactDirectory,
      artifactId: created.artifactId,
      reviewRound: 1,
      commentCount: 2,
      submitted: false,
    };
    expect(omittedSubmit.structuredContent).toEqual(expectedReceiptOne);
    expect(JSON.parse(omittedSubmit.content[0].text)).toEqual(expectedReceiptOne);
    expect(omittedSubmit.structuredContent.decision).toBeUndefined();
    expect(omittedSubmit.structuredContent.nextAction).toBeUndefined();
    expect(omittedSubmit.structuredContent.roundToken).toBeUndefined();

    const store = new ArtifactStore(created.artifactPath, { userHome: fixture.userHome });
    const loadedOne = await store.load();
    expect(loadedOne.comments).toEqual({
      schemaVersion: ARTIFACT_SCHEMA_VERSION,
      artifactId: created.artifactId,
      reviewRound: 1,
      artifactSha256: sha256(markdownBefore),
      comments: [
        {
          id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
          createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
          block: { id: ARTIFACT_ROOT_BLOCK_ID, type: ARTIFACT_ROOT_BLOCK_TYPE, heading: null },
          selection: {
            quote: ARTIFACT_ROOT_TEXT,
            start: 0,
            end: ARTIFACT_ROOT_TEXT.length,
            prefix: "",
            suffix: "",
          },
          body: "First general note",
        },
        {
          id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
          createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
          block: { id: ARTIFACT_ROOT_BLOCK_ID, type: ARTIFACT_ROOT_BLOCK_TYPE, heading: null },
          selection: {
            quote: ARTIFACT_ROOT_TEXT,
            start: 0,
            end: ARTIFACT_ROOT_TEXT.length,
            prefix: "",
            suffix: "",
          },
          body: "Second general note",
        },
      ],
    });
    expect(loadedOne.comments?.comments[0]?.id).not.toBe(loadedOne.comments?.comments[1]?.id);
    if (process.platform !== "win32") {
      expect((await stat(commentsPath)).mode & 0o777).toBe(OWNER_ONLY_FILE_MODE);
    }

    const explicitFalse = await callTool(client, "write_artifact_feedback", {
      artifactDirectory: created.artifactDirectory,
      comments: [{ body: "Replaced general note" }],
      submit: false,
    });
    expect(explicitFalse.isError, explicitFalse.content?.[0]?.text).not.toBe(true);
    expect(explicitFalse.structuredContent).toEqual({
      artifactDirectory: created.artifactDirectory,
      artifactId: created.artifactId,
      reviewRound: 1,
      commentCount: 1,
      submitted: false,
    });
    expect((await store.load()).comments?.comments.map((entry) => entry.body)).toEqual(["Replaced general note"]);
    await expect(access(submissionPath)).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(settled).toBe(false);
    expect(await readFile(manifestPath, "utf8")).toBe(manifestBefore);
    expect(await readFile(created.artifactPath, "utf8")).toBe(markdownBefore);
    expect(await readFile(connectionPath, "utf8")).toBe(connectionBefore);
    await expectNoTransactionResidue(created.artifactDirectory);
  });

  it("writes comments and creates revise submission once with submit=true, waking live waiter without touching Session or lifecycle metadata", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, {
      kind: "plan",
      title: "Submit Review Feedback",
      conversationName: "AI Feedback Session",
    });
    const sessionId = created.session.sessionId as string;
    const sessionMetaPath = conversationMetadataPath(sessionId, { userHome: fixture.userHome });
    const sessionRegPath = conversationRegisteredArtifactPath(sessionId, created.artifactId, {
      userHome: fixture.userHome,
    });
    const manifestPath = path.join(created.artifactDirectory, "artifact.json");
    const commentsPath = path.join(created.artifactDirectory, "comments.json");
    const submissionPath = path.join(created.artifactDirectory, "review-submission.json");
    const connectionPath = path.join(created.artifactDirectory, "artifact-connection.json");

    const manifestBefore = await readFile(manifestPath, "utf8");
    const markdownBefore = await readFile(created.artifactPath, "utf8");
    const connectionBefore = await readFile(connectionPath, "utf8");
    const sessionMetaBefore = await readFile(sessionMetaPath, "utf8");
    const sessionRegBefore = await readFile(sessionRegPath, "utf8");

    const waiting = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    await client.waitUntilWaiting(waiting.id);

    const submitted = await callTool(client, "write_artifact_feedback", {
      artifactDirectory: created.artifactDirectory,
      comments: [{ body: "AI: Clarify rollback." }, { body: "AI: Add verification command." }],
      submit: true,
    });
    expect(submitted.isError, submitted.content?.[0]?.text).not.toBe(true);
    const expectedReceipt = {
      artifactDirectory: created.artifactDirectory,
      artifactId: created.artifactId,
      reviewRound: 1,
      commentCount: 2,
      submitted: true,
    };
    expect(submitted.structuredContent).toEqual(expectedReceipt);
    expect(JSON.parse(submitted.content[0].text)).toEqual(expectedReceipt);
    expect(submitted.structuredContent.decision).toBeUndefined();
    expect(submitted.structuredContent.nextAction).toBeUndefined();
    expect(submitted.structuredContent.roundToken).toBeUndefined();

    const savedCommentsRaw = await readFile(commentsPath, "utf8");
    const savedComments = JSON.parse(savedCommentsRaw);
    const waited = await waiting.promise;
    expect(waited.isError, waited.content?.[0]?.text).not.toBe(true);
    expect(waited.structuredContent).toMatchObject({
      decision: "revise",
      reviewRound: 1,
      comments: savedComments,
      commentsSha256: sha256(savedCommentsRaw),
      nextAction: { type: "process-review-feedback" },
      roundToken: expect.any(String),
    });

    const store = new ArtifactStore(created.artifactPath, { userHome: fixture.userHome });
    const loaded = await store.load();
    expect(loaded.comments).toEqual(savedComments);
    expect(loaded.submission).toMatchObject({
      schemaVersion: ARTIFACT_SCHEMA_VERSION,
      artifactId: created.artifactId,
      reviewRound: 1,
      reviewSessionId: created.reviewSessionId,
      decision: "revise",
      artifactSha256: sha256(markdownBefore),
      commentsSha256: sha256(savedCommentsRaw),
    });
    if (process.platform !== "win32") {
      expect((await stat(commentsPath)).mode & 0o777).toBe(OWNER_ONLY_FILE_MODE);
      expect((await stat(submissionPath)).mode & 0o777).toBe(OWNER_ONLY_FILE_MODE);
    }

    expect(await readFile(manifestPath, "utf8")).toBe(manifestBefore);
    expect(await readFile(created.artifactPath, "utf8")).toBe(markdownBefore);
    expect(await readFile(connectionPath, "utf8")).toBe(connectionBefore);
    expect(await readFile(sessionMetaPath, "utf8")).toBe(sessionMetaBefore);
    expect(await readFile(sessionRegPath, "utf8")).toBe(sessionRegBefore);
    await expectNoTransactionResidue(created.artifactDirectory);
  });

  it("rejects invalid arguments, unsupported schema, linked targets, and already-submitted rounds without mutating comments or submissions", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { kind: "analysis", title: "Validation" });
    const commentsPath = path.join(created.artifactDirectory, "comments.json");
    const submissionPath = path.join(created.artifactDirectory, "review-submission.json");
    const initialComments = await writeComments(created.artifactDirectory, ["Existing comment"]);

    const invalidPayloads: Array<Record<string, unknown>> = [
      { artifactDirectory: created.artifactDirectory, comments: [] },
      { artifactDirectory: created.artifactDirectory, comments: [{ body: "   \n\t  " }] },
      { artifactDirectory: created.artifactDirectory, comments: [{}] },
      { artifactDirectory: created.artifactDirectory, comments: [{ body: 42 }] },
      { artifactDirectory: created.artifactDirectory, comments: [{ body: "Inline", blockId: "paragraph-001" }] },
      { artifactDirectory: created.artifactDirectory, comments: [{ body: "Valid first" }, { body: "   " }] },
      {
        artifactDirectory: created.artifactDirectory,
        comments: [{ body: "Valid first" }, { body: "Extra", selection: { quote: "q" } }],
      },
      { artifactDirectory: created.artifactDirectory, comments: [{ body: "Extra top" }], roundToken: "tok" },
      { artifactDirectory: created.artifactDirectory, comments: [{ body: "Bad submit" }], submit: "true" },
      { artifactDirectory: "relative/artifact", comments: [{ body: "Relative" }] },
      {
        artifactDirectory: path.join(fixture.globalRoot, "missing-artifact-000"),
        comments: [{ body: "Missing" }],
      },
    ];

    for (const payload of invalidPayloads) {
      const response = await callTool(client, "write_artifact_feedback", payload);
      expect(response.isError).toBe(true);
      expect(await readFile(commentsPath, "utf8")).toBe(initialComments);
      await expect(access(submissionPath)).rejects.toThrow();
    }

    // Linked comments.json and linked review-submission.json must be rejected without touching the link target.
    const outsideCommentsDir = path.join(fixture.workspace, "outside-linked-comments");
    await mkdir(outsideCommentsDir);
    const linkedArtifact = await createArtifact(client, fixture.workspace, { title: "Linked File" });
    const linkedCommentsPath = path.join(linkedArtifact.artifactDirectory, "comments.json");
    await rm(linkedCommentsPath);
    await createDirectoryLink(outsideCommentsDir, linkedCommentsPath);
    const linkedRes = await callTool(client, "write_artifact_feedback", {
      artifactDirectory: linkedArtifact.artifactDirectory,
      comments: [{ body: "Should reject link" }],
    });
    expect(linkedRes.isError).toBe(true);
    expect(linkedRes.content[0].text).toContain("symbolic links");
    expect(await readdir(outsideCommentsDir)).toEqual([]);

    const outsideSubmissionDir = path.join(fixture.workspace, "outside-linked-submission");
    await mkdir(outsideSubmissionDir);
    const linkedSubArtifact = await createArtifact(client, fixture.workspace, { title: "Linked Submission" });
    const linkedSubCommentsBefore = await writeComments(linkedSubArtifact.artifactDirectory, ["Keep comments"]);
    await createDirectoryLink(outsideSubmissionDir, path.join(linkedSubArtifact.artifactDirectory, "review-submission.json"));
    const linkedSubRes = await callTool(client, "write_artifact_feedback", {
      artifactDirectory: linkedSubArtifact.artifactDirectory,
      comments: [{ body: "Should reject linked submission" }],
      submit: true,
    });
    expect(linkedSubRes.isError).toBe(true);
    expect(linkedSubRes.content[0].text).toContain("symbolic links");
    expect(await readFile(path.join(linkedSubArtifact.artifactDirectory, "comments.json"), "utf8")).toBe(
      linkedSubCommentsBefore,
    );
    expect(await readdir(outsideSubmissionDir)).toEqual([]);

    // Legacy schema-v5 artifact must be rejected before mutating comments.json.
    const v5Artifact = await createArtifact(client, fixture.workspace, { title: "Legacy Schema" });
    const v5ManifestPath = path.join(v5Artifact.artifactDirectory, "artifact.json");
    const v5CommentsPath = path.join(v5Artifact.artifactDirectory, "comments.json");
    const v5CommentsBefore = await writeComments(v5Artifact.artifactDirectory, ["Legacy comment"]);
    const v5Manifest = JSON.parse(await readFile(v5ManifestPath, "utf8"));
    v5Manifest.schemaVersion = 5;
    await atomicWrite(v5ManifestPath, `${JSON.stringify(v5Manifest, null, 2)}\n`);
    const v5Res = await callTool(client, "write_artifact_feedback", {
      artifactDirectory: v5Artifact.artifactDirectory,
      comments: [{ body: "Should reject v5" }],
    });
    expect(v5Res.isError).toBe(true);
    expect(await readFile(v5CommentsPath, "utf8")).toBe(v5CommentsBefore);

    // Already-submitted round must fail before mutating comments.json or review-submission.json.
    await submitDecision(created.artifactDirectory, "approve");
    const commentsBeforeSubmitReject = await readFile(commentsPath, "utf8");
    const submissionBefore = await readFile(submissionPath, "utf8");
    const alreadySubmitted = await callTool(client, "write_artifact_feedback", {
      artifactDirectory: created.artifactDirectory,
      comments: [{ body: "Too late" }],
      submit: true,
    });
    expect(alreadySubmitted.isError).toBe(true);
    expect(alreadySubmitted.content[0].text).toContain("REVIEW_ALREADY_SUBMITTED");
    expect(await readFile(commentsPath, "utf8")).toBe(commentsBeforeSubmitReject);
    expect(await readFile(submissionPath, "utf8")).toBe(submissionBefore);
    await expectNoTransactionResidue(created.artifactDirectory);
  });

  it("reports saved comments clearly when submit=true fails creating review-submission.json after saving comments.json", async () => {
    const fixture = await workspaceFixture();
    const hookPath = path.join(path.dirname(fixture.registry), "fail-submission-link.mjs");
    await writeFile(
      hookPath,
      [
        'import { promises as fs } from "node:fs";',
        "const originalLink = fs.link.bind(fs);",
        "fs.link = async (existingPath, newPath) => {",
        '  if (typeof newPath === "string" && newPath.endsWith("review-submission.json")) {',
        '    const error = new Error("EEXIST: concurrent review submission");',
        '    error.code = "EEXIST";',
        "    throw error;",
        "  }",
        "  return originalLink(existingPath, newPath);",
        "};",
      ].join("\n"),
      "utf8",
    );
    const nodeOptions = [process.env.NODE_OPTIONS, `--import=${pathToFileURL(hookPath).href}`]
      .filter(Boolean)
      .join(" ");
    const client = startClient(fixture.registry, { NODE_OPTIONS: nodeOptions });
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace, { kind: "analysis", title: "Partial Submit Failure" });

    const result = await callTool(client, "write_artifact_feedback", {
      artifactDirectory: created.artifactDirectory,
      comments: [{ body: "Saved before submit race" }],
      submit: true,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Comments were saved to comments.json for round 1");
    expect(result.content[0].text).toContain("creating the Review submission failed");

    const store = new ArtifactStore(created.artifactPath, { userHome: fixture.userHome });
    const loaded = await store.load();
    expect(loaded.comments?.comments.map((entry) => entry.body)).toEqual(["Saved before submit race"]);
    expect(loaded.submission).toBeUndefined();
    await expectNoTransactionResidue(created.artifactDirectory);
  });
});

describe("read_artifact MCP tool", () => {
  it("reconstructs exact bytes and SHA-256 across paginated range reads with >16 KiB single line, UTF-8, escapes, and mixed CRLF/LF", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const longLine = `${"🚀TiếngViệt_".repeat(1400)}${'\\"\\'.repeat(1200)}`;
    const bodyLines = Array.from({ length: 40 }, (_, i) => `Line ${i + 1}: nội dung ${i}`).join("\r\n");
    const doc = `${longLine}\r\n${bodyLines}\n`;

    const created = await createArtifact(client, fixture.workspace, {
      title: "Paginated Range Read",
      markdown: doc,
    });
    expect(created.lineCount).toBe(41);
    expect(created.byteSize).toBe(Buffer.byteLength(doc, "utf8"));

    const inspected = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
    });
    expect(inspected.isError).toBeFalsy();
    expect(inspected.structuredContent).not.toHaveProperty("markdown");
    expect(inspected.structuredContent.lineCount).toBe(41);
    expect(inspected.structuredContent.byteSize).toBe(Buffer.byteLength(doc, "utf8"));

    let startLine = 1;
    let byteOffset = 0;
    let assembled = "";
    let pages = 0;

    while (true) {
      const pageRes = await callTool(client, "read_artifact", {
        artifactDirectory: created.artifactDirectory,
        mode: "range",
        startLine,
        byteOffset,
      });
      expect(pageRes.isError, pageRes.content?.[0]?.text).toBeFalsy();
      const page = pageRes.structuredContent;
      expect(JSON.parse(pageRes.content[0].text)).toEqual(page);
      expect(Buffer.byteLength(JSON.stringify(page), "utf8")).toBeLessThanOrEqual(16 * 1024);
      expect(page.artifactSha256).toBe(created.artifactSha256);
      expect(page.reviewRound).toBe(1);
      expect(page.lineCount).toBe(41);
      expect(page.byteSize).toBe(Buffer.byteLength(doc, "utf8"));

      assembled += page.content;
      pages += 1;

      if (!page.truncated) {
        expect(page.nextStartLine).toBeNull();
        expect(page.nextByteOffset).toBeNull();
        break;
      }
      startLine = page.nextStartLine;
      byteOffset = page.nextByteOffset;
    }

    expect(pages).toBeGreaterThan(1);
    expect(assembled).toBe(doc);
    expect(sha256(assembled)).toBe(created.artifactSha256);
  });

  it("supports outline (ignoring frontmatter & fences) and literal search with hard caps while preserving active waiters", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const doc = [
      "---",
      "title: Outline Doc",
      "# YAML Comment",
      "---",
      "",
      "# Overview",
      "Intro [target].*",
      "",
      "````ts",
      "# Not a heading",
      "````",
      "",
      "~~~md",
      "## Not a tilde heading",
      "~~~",
      "",
      "## Details",
      "Match one [TARGET].*",
      "Context A",
      "Context B",
      "Context C",
      "Match two [target].*",
      "Tail",
    ].join("\n");

    const created = await createArtifact(client, fixture.workspace, {
      title: "Outline & Search",
      markdown: doc,
    });

    const waiting = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    await waiting.sent;
    await client.waitUntilWaiting(waiting.id);

    const outlineRes = await callTool(client, "read_artifact", {
      artifactDirectory: created.artifactDirectory,
      mode: "outline",
      maxDepth: 2,
    });
    expect(outlineRes.isError).toBeFalsy();
    expect(outlineRes.structuredContent.headings).toEqual([
      { level: 1, text: "Overview", startLine: 6, endLine: 23, lineCount: 18 },
      { level: 2, text: "Details", startLine: 17, endLine: 23, lineCount: 7 },
    ]);

    const searchRes = await callTool(client, "read_artifact", {
      artifactDirectory: created.artifactDirectory,
      mode: "search",
      query: "[target].*",
      contextLines: 1,
      maxMatches: 2,
    });
    expect(searchRes.isError).toBeFalsy();
    expect(searchRes.structuredContent.totalMatches).toBe(3);
    expect(searchRes.structuredContent.truncated).toBe(true);
    expect(searchRes.structuredContent.hunks).toHaveLength(2);
    expect(searchRes.structuredContent.hunks[0]!.matchedLines).toEqual([7]);
    expect(searchRes.structuredContent.hunks[1]!.matchedLines).toEqual([18]);

    // Active waiter is unaffected by read_artifact and receives subsequent Review decision
    await submitDecision(created.artifactDirectory, "revise", ["Check details."]);
    const reviewed = await waiting.promise;
    expect(reviewed.isError).toBeFalsy();
    expect(reviewed.structuredContent).toMatchObject({
      decision: "revise",
      reviewRound: 1,
      lineCount: 23,
      byteSize: Buffer.byteLength(doc, "utf8"),
    });
  });

  it("rejects mismatched mode arguments with INVALID_ARTIFACT_INPUT and unsafe/missing handles", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);
    const created = await createArtifact(client, fixture.workspace);

    const wrongRangeArg = await callTool(client, "read_artifact", {
      artifactDirectory: created.artifactDirectory,
      mode: "outline",
      startLine: 1,
    });
    expect(wrongRangeArg.isError).toBe(true);
    expect(wrongRangeArg.content[0].text).toContain("INVALID_ARTIFACT_INPUT");
    expect(wrongRangeArg.content[0].text).not.toContain("INVALID_ARTIFACT_INPUT: INVALID_ARTIFACT_INPUT:");
    expect(wrongRangeArg.structuredContent).toMatchObject({
      code: "INVALID_ARTIFACT_INPUT",
      retryable: true,
      reuseRoundToken: false,
      useSameArtifactHandle: true,
    });
    expect(wrongRangeArg.structuredContent.expectedNextTool).toBeUndefined();

    const wrongDefaultModeArg = await callTool(client, "read_artifact", {
      artifactDirectory: created.artifactDirectory,
      query: "Artifact",
    });
    expect(wrongDefaultModeArg.isError).toBe(true);
    expect(wrongDefaultModeArg.content[0].text).toContain("INVALID_ARTIFACT_INPUT");

    const outsidePath = await callTool(client, "read_artifact", {
      artifactDirectory: fixture.workspace,
      mode: "range",
    });
    expect(outsidePath.isError).toBe(true);
    expect(outsidePath.content[0].text).toContain("direct child of the collection root");

    const missingPath = await callTool(client, "read_artifact", {
      artifactDirectory: path.join(fixture.globalRoot, "missing-artifact-id"),
      mode: "range",
    });
    expect(missingPath.isError).toBe(true);
    expect(missingPath.structuredContent).toMatchObject({
      code: "ARTIFACT_NOT_FOUND",
      retryable: false,
      useSameArtifactHandle: false,
    });
  });

  it("returns submitted-round lineCount, byteSize, and SHA on create(wait: true) and inspect(wait: true) when round advances mid-wait", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const round1Doc = "# Round 1\n";
    const creating = callToolTracked(client, "create_artifact", {
      title: "Wait Snapshot Metadata",
      kind: "spec",
      markdown: round1Doc,
      wait: true,
    });
    await creating.sent;

    const createdDir = await waitUntil(async () => {
      const entries = await readdir(fixture.globalRoot).catch(() => []);
      return entries.length === 1 ? path.join(fixture.globalRoot, entries[0]!) : undefined;
    });
    await waitForRound(createdDir, 1);

    const round2Doc = "# Round 2\n\nUpdated before submit.\n";
    const client2 = startClient(fixture.registry);
    await initialize(client2);
    const chatInspect = await callTool(client2, "inspect_artifact", {
      artifactDirectory: createdDir,
      expectedReviewRound: 1,
      intent: "explicit-chat-update",
    });
    await callTool(client2, "update_artifact", {
      artifactDirectory: createdDir,
      expectedReviewRound: 1,
      roundToken: chatInspect.structuredContent.roundToken,
      markdown: round2Doc,
      wait: false,
    });
    await waitForRound(createdDir, 2);

    await submitDecision(createdDir, "revise", ["Round 2 feedback."]);
    const createWaitRes = await creating.promise;
    expect(createWaitRes.isError, createWaitRes.content?.[0]?.text).toBeFalsy();
    expect(createWaitRes.structuredContent).toMatchObject({
      artifactDirectory: createdDir,
      reviewRound: 2,
      artifactSha256: sha256(round2Doc),
      lineCount: 3,
      byteSize: Buffer.byteLength(round2Doc, "utf8"),
      decision: "revise",
    });

    // Now test inspect_artifact(wait: true) advancing from round 2 -> round 3 mid-wait
    const round3Doc = "# Round 3\n\nLine 2\nLine 3\nLine 4\n";
    const round2Advance = await callTool(client, "update_artifact", {
      artifactDirectory: createdDir,
      expectedReviewRound: 2,
      roundToken: createWaitRes.structuredContent.roundToken,
      markdown: round3Doc,
      wait: false,
    });
    expect(round2Advance.isError, round2Advance.content?.[0]?.text).toBeFalsy();
    expect(round2Advance.structuredContent).toMatchObject({
      reviewRound: 3,
      lineCount: 5,
      byteSize: Buffer.byteLength(round3Doc, "utf8"),
      waited: false,
    });

    const inspectWaiting = callToolTracked(client, "inspect_artifact", {
      artifactDirectory: createdDir,
      wait: true,
    });
    await inspectWaiting.sent;
    await client.waitUntilWaiting(inspectWaiting.id);

    const round4Doc = "# Round 4 final\n";
    const chatInspectR3 = await callTool(client2, "inspect_artifact", {
      artifactDirectory: createdDir,
      expectedReviewRound: 3,
      intent: "explicit-chat-update",
    });
    await callTool(client2, "update_artifact", {
      artifactDirectory: createdDir,
      expectedReviewRound: 3,
      roundToken: chatInspectR3.structuredContent.roundToken,
      markdown: round4Doc,
      wait: false,
    });
    await waitForRound(createdDir, 4);
    await submitDecision(createdDir, "approve");

    const inspectWaitRes = await inspectWaiting.promise;
    expect(inspectWaitRes.isError).toBeFalsy();
    expect(inspectWaitRes.structuredContent).not.toHaveProperty("markdown");
    expect(inspectWaitRes.structuredContent).toMatchObject({
      artifactDirectory: createdDir,
      reviewRound: 4,
      artifactSha256: sha256(round4Doc),
      lineCount: 1,
      byteSize: Buffer.byteLength(round4Doc, "utf8"),
      decision: "approve",
    });
  });

  it("waits through a transient .artifact-update.lock commit window and bounds stuck locks without false ARTIFACT_NOT_FOUND", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const created = await createArtifact(client, fixture.workspace, {
      title: "Read During Update Lock",
      markdown: "# Round 1\n",
    });

    const lockPath = path.join(created.artifactDirectory, ".artifact-update.lock");
    const artifactFile = path.join(created.artifactDirectory, "artifact.md");
    const manifestFile = path.join(created.artifactDirectory, "artifact.json");
    const backupFile = `${artifactFile}.previous-test`;

    // Simulate active commitReviewRound lock with temporarily absent artifact.md
    await atomicWrite(lockPath, "{}\n");
    await rename(artifactFile, backupFile);

    const pendingRead = callTool(client, "read_artifact", {
      artifactDirectory: created.artifactDirectory,
      mode: "range",
    });

    const round2Doc = "# Round 2 committed\n";
    await new Promise((resolve) => setTimeout(resolve, 120));
    const nextManifest = { ...JSON.parse(await readFile(manifestFile, "utf8")), reviewRound: 2 };
    await atomicWrite(artifactFile, round2Doc);
    await atomicWrite(manifestFile, `${JSON.stringify(nextManifest, null, 2)}\n`);
    await writeComments(created.artifactDirectory, []);
    await rm(backupFile);
    await rm(lockPath);

    const recovered = await pendingRead;
    expect(recovered.isError, recovered.content?.[0]?.text).toBeFalsy();
    expect(recovered.structuredContent).toMatchObject({
      reviewRound: 2,
      artifactSha256: sha256(round2Doc),
      content: round2Doc,
      lineCount: 1,
      byteSize: Buffer.byteLength(round2Doc, "utf8"),
    });

    // Stuck lock beyond bounded wait fails with temporary error (not ARTIFACT_NOT_FOUND / broken handle)
    await atomicWrite(lockPath, "{}\n");
    const stuckRead = await callTool(client, "read_artifact", {
      artifactDirectory: created.artifactDirectory,
      mode: "range",
    });
    expect(stuckRead.isError).toBe(true);
    expect(stuckRead.structuredContent?.code).not.toBe("ARTIFACT_NOT_FOUND");
    await rm(lockPath);

    const afterUnlock = await callTool(client, "read_artifact", {
      artifactDirectory: created.artifactDirectory,
      mode: "range",
    });
    expect(afterUnlock.isError).toBeFalsy();
    expect(afterUnlock.structuredContent.reviewRound).toBe(2);
  });
});

describe("Phase 2: sourcePath and atomic edits[] writes", () => {
  it("creates independent artifacts from sourcePath and fails closed before consuming selectionToken or creating files", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const sourceContent = "# Kế hoạch Tiếng Việt 🚀\r\nBước 1\r\nBước 2\r\n";
    const sourceFile = path.join(fixture.workspace, "plan-source.txt");
    await writeFile(sourceFile, sourceContent, "utf8");

    // Mutually exclusive / missing content errors return INVALID_ARTIFACT_INPUT without creating artifacts
    const bothInputs = await callTool(client, "create_artifact", {
      title: "Both Inputs",
      kind: "plan",
      markdown: "# Inline\n",
      sourcePath: sourceFile,
    });
    expect(bothInputs.isError).toBe(true);
    expect(bothInputs.structuredContent).toMatchObject({
      code: "INVALID_ARTIFACT_INPUT",
      useSameArtifactHandle: false,
    });

    const missingInputs = await callTool(client, "create_artifact", {
      title: "No Content",
      kind: "plan",
    });
    expect(missingInputs.isError).toBe(true);
    expect(missingInputs.structuredContent).toMatchObject({
      code: "INVALID_ARTIFACT_INPUT",
      useSameArtifactHandle: false,
    });

    // Missing sourcePath fails with SOURCE_FILE_UNREADABLE before claiming selectionToken, Session, or artifact dir
    const resolved = await callTool(client, "resolve_artifact_window", {});
    const selectionToken = resolved.structuredContent.candidates[0].selectionToken as string;

    const failedSource = await callTool(client, "create_artifact", {
      title: "Missing Source",
      kind: "implementation-plan",
      sourcePath: path.join(fixture.workspace, "does-not-exist.md"),
      conversationName: "Must Not Be Created",
      connection: { targetMode: "explicit-window", selectionToken },
    });
    expect(failedSource.isError).toBe(true);
    expect(failedSource.structuredContent).toMatchObject({
      code: "SOURCE_FILE_UNREADABLE",
      retryable: true,
      expectedNextTool: "create_artifact",
      reuseRoundToken: false,
      useSameArtifactHandle: false,
    });
    expect(await readdir(fixture.globalRoot).catch(() => [])).toEqual([]);
    expect(
      await readdir(path.join(fixture.userHome, ".ai-artifacts", "conversation-registry")).catch(() => []),
    ).toEqual([]);

    // Same selectionToken remains unconsumed and succeeds with valid sourcePath
    const createdRes = await callTool(client, "create_artifact", {
      title: "Created From Source",
      kind: "implementation-plan",
      sourcePath: sourceFile,
      connection: { targetMode: "explicit-window", selectionToken },
    });
    expect(createdRes.isError, createdRes.content?.[0]?.text).toBeFalsy();
    const created = createdRes.structuredContent;
    expect(created).toMatchObject({
      reviewRound: 1,
      artifactSha256: sha256(sourceContent),
      lineCount: 3,
      byteSize: Buffer.byteLength(sourceContent, "utf8"),
      sourcePath: path.resolve(sourceFile),
    });
    const sourceMeta = JSON.parse(await readFile(path.join(created.artifactDirectory, "artifact-source.json"), "utf8"));
    expect(sourceMeta).toMatchObject({
      schemaVersion: 1,
      sourcePath: path.resolve(sourceFile),
      lastSyncedSha256: sha256(sourceContent),
    });

    // One-time copy stays independent when original source file is mutated and deleted
    await writeFile(sourceFile, "# Mutated externally\n", "utf8");
    await rm(sourceFile, { force: true });
    expect(await readFile(created.artifactPath, "utf8")).toBe(sourceContent);
  });

  it("supports edits[] and sourcePath in update_artifact and preserves roundToken across pre-commit errors", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const round1Doc = [
      "# Phase 2 Doc",
      "Line 2: target alpha",
      "Line 3: duplicate line",
      "Line 4: giữ nguyên CRLF",
      "Line 5: duplicate line",
    ].join("\r\n");

    const created = await createArtifact(client, fixture.workspace, {
      title: "Atomic Edits & Recovery",
      kind: "implementation-plan",
      markdown: round1Doc,
    });

    const waitingR1 = callToolTracked(client, "wait_for_artifact_review", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
    });
    await waitingR1.sent;
    await client.waitUntilWaiting(waitingR1.id);
    await submitDecision(created.artifactDirectory, "revise", ["Update Line 2 and Line 5."]);
    const reviseRes = await waitingR1.promise;
    expect(reviseRes.isError).toBeFalsy();
    expect(reviseRes.structuredContent.nextAction.instruction).toContain("edits, sourcePath, or markdown");
    const submittedToken = reviseRes.structuredContent.roundToken as string;

    // 1. Multiple mutually exclusive content branches preserve token
    const multiBranchErr = await callTool(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: submittedToken,
      markdown: "# Replaced\n",
      edits: [{ oldText: "target alpha", newText: "beta" }],
      wait: false,
    });
    expect(multiBranchErr.isError).toBe(true);
    expect(multiBranchErr.structuredContent).toMatchObject({
      code: "INVALID_ARTIFACT_INPUT",
      retryable: true,
      expectedNextTool: "update_artifact",
      reuseRoundToken: true,
      useSameArtifactHandle: true,
      currentReviewRound: 1,
    });

    // 2. No-op edits[] batch is rejected on any token type and preserves token
    const noopErr = await callTool(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: submittedToken,
      edits: [{ oldText: "target alpha", newText: "target alpha" }],
      wait: false,
    });
    expect(noopErr.isError).toBe(true);
    expect(noopErr.structuredContent).toMatchObject({
      code: "INVALID_ARTIFACT_INPUT",
      reuseRoundToken: true,
      currentReviewRound: 1,
    });

    // 3. Unreadable sourcePath fails without consuming roundToken
    const badSourceErr = await callTool(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: submittedToken,
      sourcePath: path.join(fixture.workspace, "nonexistent.md"),
      wait: false,
    });
    expect(badSourceErr.isError).toBe(true);
    expect(badSourceErr.structuredContent).toMatchObject({
      code: "SOURCE_FILE_UNREADABLE",
      reuseRoundToken: true,
      expectedNextTool: "update_artifact",
      useSameArtifactHandle: true,
    });

    // 4. EDIT_TARGET_NOT_FOUND, EDIT_TARGET_AMBIGUOUS (with matchedLines), and EDIT_TARGET_OVERLAP all keep token valid
    const notFoundErr = await callTool(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: submittedToken,
      edits: [{ oldText: "missing phrase", newText: "x" }],
      wait: false,
    });
    expect(notFoundErr.isError).toBe(true);
    expect(notFoundErr.content[0].text).not.toContain("EDIT_TARGET_NOT_FOUND: EDIT_TARGET_NOT_FOUND:");
    expect(notFoundErr.structuredContent).toMatchObject({
      code: "EDIT_TARGET_NOT_FOUND",
      reuseRoundToken: true,
      editIndex: 0,
    });

    const ambiguousErr = await callTool(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: submittedToken,
      edits: [{ oldText: "duplicate line", newText: "changed" }],
      wait: false,
    });
    expect(ambiguousErr.isError).toBe(true);
    expect(ambiguousErr.structuredContent).toMatchObject({
      code: "EDIT_TARGET_AMBIGUOUS",
      reuseRoundToken: true,
      editIndex: 0,
      matchedLines: [3, 5],
    });

    const overlapErr = await callTool(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: submittedToken,
      edits: [
        { oldText: "Line 2: target", newText: "A" },
        { oldText: "target alpha", newText: "B" },
      ],
      wait: false,
    });
    expect(overlapErr.isError).toBe(true);
    expect(overlapErr.structuredContent).toMatchObject({
      code: "EDIT_TARGET_OVERLAP",
      reuseRoundToken: true,
      editIndex: 1,
    });

    // Retry with the exact preserved submittedToken and valid atomic edits[] + wait: false
    const round2Commit = await callTool(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: submittedToken,
      edits: [
        { oldText: "target alpha", newText: "target beta" },
        { oldText: "duplicate line", newText: "resolved line", startLine: 5, endLine: 5 },
      ],
      wait: false,
    });
    expect(round2Commit.isError, round2Commit.content?.[0]?.text).toBeFalsy();
    const expectedRound2Doc = [
      "# Phase 2 Doc",
      "Line 2: target beta",
      "Line 3: duplicate line",
      "Line 4: giữ nguyên CRLF",
      "Line 5: resolved line",
    ].join("\r\n");
    expect(round2Commit.structuredContent).toMatchObject({
      reviewRound: 2,
      artifactSha256: sha256(expectedRound2Doc),
      lineCount: 5,
      byteSize: Buffer.byteLength(expectedRound2Doc, "utf8"),
      waited: false,
    });
    expect(await readFile(created.artifactPath, "utf8")).toBe(expectedRound2Doc);

    // Next: chat-inspection token updating via sourcePath (wait: false)
    await writeComments(created.artifactDirectory, ["Use sourcePath snapshot."]);
    const inspectedR2 = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      wait: false,
    });
    expect(inspectedR2.structuredContent.roundTokenSource).toBe("chat-inspection");
    const r3SourceFile = path.join(fixture.workspace, "round3.md");
    const expectedRound3Doc = "# Phase 2 Round 3\nLine two\nLine three\n";
    await writeFile(r3SourceFile, expectedRound3Doc, "utf8");

    const round3Commit = await callTool(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 2,
      roundToken: inspectedR2.structuredContent.roundToken,
      sourcePath: r3SourceFile,
      wait: false,
    });
    expect(round3Commit.isError, round3Commit.content?.[0]?.text).toBeFalsy();
    expect(round3Commit.structuredContent).toMatchObject({
      reviewRound: 3,
      artifactSha256: sha256(expectedRound3Doc),
      lineCount: 3,
      waited: false,
    });

    // Next: chat-update token with edits[], no-op rejection keeping token alive, then waiting update(wait: true)
    // whose round advances mid-wait via another sourcePath update before submit
    const chatInspectR3 = await callTool(client, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 3,
      intent: "explicit-chat-update",
      wait: false,
    });
    expect(chatInspectR3.structuredContent.roundTokenSource).toBe("chat-update");
    const chatUpdateToken = chatInspectR3.structuredContent.roundToken as string;

    const unchangedChatSource = await callTool(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 3,
      roundToken: chatUpdateToken,
      sourcePath: r3SourceFile,
      wait: false,
    });
    expect(unchangedChatSource.isError).toBe(true);
    expect(unchangedChatSource.structuredContent).toMatchObject({
      code: "INVALID_ARTIFACT_INPUT",
      reuseRoundToken: true,
    });

    const waitingUpdate = callToolTracked(client, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 3,
      roundToken: chatUpdateToken,
      edits: [{ oldText: "Line two", newText: "Line two edited" }],
      wait: true,
    });
    await waitingUpdate.sent;
    await waitForRound(created.artifactDirectory, 4);
    await client.waitUntilWaiting(waitingUpdate.id);

    // Advance mid-wait from round 4 -> round 5 using another client + sourcePath
    const round5Doc = "# Phase 2 Round 5 final\nLast line\n";
    await writeFile(r3SourceFile, round5Doc, "utf8");
    const client2 = startClient(fixture.registry);
    await initialize(client2);
    const chatInspectR4 = await callTool(client2, "inspect_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 4,
      intent: "explicit-chat-update",
      wait: false,
    });
    await callTool(client2, "update_artifact", {
      artifactDirectory: created.artifactDirectory,
      expectedReviewRound: 4,
      roundToken: chatInspectR4.structuredContent.roundToken,
      sourcePath: r3SourceFile,
      wait: false,
    });
    await waitForRound(created.artifactDirectory, 5);
    await submitDecision(created.artifactDirectory, "approve");

    const waitUpdateRes = await waitingUpdate.promise;
    expect(waitUpdateRes.isError, waitUpdateRes.content?.[0]?.text).toBeFalsy();
    expect(waitUpdateRes.structuredContent).toMatchObject({
      decision: "approve",
      reviewRound: 5,
      artifactSha256: sha256(round5Doc),
      lineCount: 2,
      byteSize: Buffer.byteLength(round5Doc, "utf8"),
      sourcePath: path.resolve(r3SourceFile),
    });
  });

  it("links and preserves artifact-source.json across create, inspect, edits, and sourcePath updates while rejecting unsafe paths", async () => {
    const fixture = await workspaceFixture();
    const client = startClient(fixture.registry);
    await initialize(client);

    const fileA = path.join(fixture.workspace, "docs", "doc-a.md");
    const fileB = path.join(fixture.workspace, "docs", "doc-b.md");
    await mkdir(path.dirname(fileA), { recursive: true });
    const contentA = "# Doc A\nLine 1\n";
    const contentB = "# Doc B\nLine 1\n";
    await writeFile(fileA, contentA, "utf8");
    await writeFile(fileB, contentB, "utf8");

    // 1. create_artifact(sourcePath) writes artifact-source.json and returns sourcePath on create and inspect
    const createdRes = await callTool(client, "create_artifact", {
      title: "Linked Doc",
      kind: "spec",
      sourcePath: fileA,
      wait: false,
    });
    expect(createdRes.isError, createdRes.content?.[0]?.text).toBeFalsy();
    expect(createdRes.structuredContent.sourcePath).toBe(path.resolve(fileA));

    const inspected1 = await callTool(client, "inspect_artifact", {
      artifactDirectory: createdRes.structuredContent.artifactDirectory,
      wait: false,
    });
    expect(inspected1.structuredContent.sourcePath).toBe(path.resolve(fileA));

    // 2. Reject create_artifact with sourcePath inside ~/.ai-artifacts
    const insideManaged = path.join(createdRes.structuredContent.artifactDirectory, "artifact.md");
    const badCreate = await callTool(client, "create_artifact", {
      title: "Unsafe Create",
      kind: "spec",
      sourcePath: insideManaged,
    });
    expect(badCreate.isError).toBe(true);
    expect(badCreate.structuredContent).toMatchObject({
      code: "INVALID_ARTIFACT_INPUT",
      useSameArtifactHandle: false,
    });

    // 3. Reject update_artifact with sourcePath inside ~/.ai-artifacts while keeping roundToken reusable
    const chatInspect = await callTool(client, "inspect_artifact", {
      artifactDirectory: createdRes.structuredContent.artifactDirectory,
      expectedReviewRound: 1,
      intent: "explicit-chat-update",
      wait: false,
    });
    const token = chatInspect.structuredContent.roundToken as string;

    const badUpdate = await callTool(client, "update_artifact", {
      artifactDirectory: createdRes.structuredContent.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: token,
      sourcePath: insideManaged,
      wait: false,
    });
    expect(badUpdate.isError).toBe(true);
    expect(badUpdate.structuredContent).toMatchObject({
      code: "INVALID_ARTIFACT_INPUT",
      reuseRoundToken: true,
    });

    // 4. edits[] update preserves existing artifact-source.json
    const editsUpdate = await callTool(client, "update_artifact", {
      artifactDirectory: createdRes.structuredContent.artifactDirectory,
      expectedReviewRound: 1,
      roundToken: token,
      edits: [{ oldText: "Line 1", newText: "Line 1 edited" }],
      wait: false,
    });
    expect(editsUpdate.isError, editsUpdate.content?.[0]?.text).toBeFalsy();
    expect(editsUpdate.structuredContent.sourcePath).toBe(path.resolve(fileA));

    const sourceAfterEdits = JSON.parse(
      await readFile(path.join(createdRes.structuredContent.artifactDirectory, "artifact-source.json"), "utf8"),
    );
    expect(sourceAfterEdits).toMatchObject({
      schemaVersion: 1,
      sourcePath: path.resolve(fileA),
      lastSyncedSha256: sha256(contentA),
    });

    // 5. sourcePath update relinks artifact-source.json to fileB
    const chatInspectR2 = await callTool(client, "inspect_artifact", {
      artifactDirectory: createdRes.structuredContent.artifactDirectory,
      expectedReviewRound: 2,
      intent: "explicit-chat-update",
      wait: false,
    });
    const sourceUpdate = await callTool(client, "update_artifact", {
      artifactDirectory: createdRes.structuredContent.artifactDirectory,
      expectedReviewRound: 2,
      roundToken: chatInspectR2.structuredContent.roundToken,
      sourcePath: fileB,
      wait: false,
    });
    expect(sourceUpdate.isError, sourceUpdate.content?.[0]?.text).toBeFalsy();
    expect(sourceUpdate.structuredContent.sourcePath).toBe(path.resolve(fileB));

    const sourceAfterRelink = JSON.parse(
      await readFile(path.join(createdRes.structuredContent.artifactDirectory, "artifact-source.json"), "utf8"),
    );
    expect(sourceAfterRelink).toMatchObject({
      schemaVersion: 1,
      sourcePath: path.resolve(fileB),
      lastSyncedSha256: sha256(contentB),
    });
  });
});
