import { promises as fs, type Stats } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArtifactStore } from "../src/extension/artifact-store";
import { computeSourceSha256, readArtifactSourceRecord } from "../src/shared/artifact-source";
import { ARTIFACT_SCHEMA_VERSION, type ArtifactSessionTarget, type ExtensionToWebviewMessage, type ReviewState, type WorkSession } from "../src/shared/contracts";

const {
  executeCommandMock,
  showInformationMessageMock,
  showWarningMessageMock,
  showErrorMessageMock,
  showQuickPickMock,
  showInputBoxMock,
  showSaveDialogMock,
  workspaceFoldersRef,
  writeTextMock,
  openExternalMock,
  showTextDocumentMock,
  mockResolveWorkSessionSupport,
  mockRunSingleMigration,
  mockValidateArtifactReviewTarget,
  mockRemoveConversation,
} = vi.hoisted(() => ({
  executeCommandMock: vi.fn(async () => undefined),
  showInformationMessageMock: vi.fn(),
  showWarningMessageMock: vi.fn(),
  showErrorMessageMock: vi.fn(),
  showQuickPickMock: vi.fn(),
  showInputBoxMock: vi.fn<(_options?: any) => Promise<string | undefined>>(async () => undefined),
  showSaveDialogMock: vi.fn<(_options?: any) => Promise<any>>(async () => undefined),
  workspaceFoldersRef: { current: undefined as Array<{ uri: { fsPath: string } }> | undefined },
  writeTextMock: vi.fn(async () => undefined),
  openExternalMock: vi.fn(async () => true),
  showTextDocumentMock: vi.fn(async () => undefined),
  mockResolveWorkSessionSupport: vi.fn<
    () => Promise<{
      supported: boolean;
      requiredMcpVersion: number;
      installedMcpVersion?: number;
      reason?: string;
    }>
  >(async () => ({
    supported: true,
    requiredMcpVersion: 12,
    installedMcpVersion: 12,
  })),
  mockRunSingleMigration: vi.fn(async (deps: any) => {
    deps.onDidMigrate?.();
    await deps.openWorkSession(deps.sessionId);
    return true;
  }),
  mockValidateArtifactReviewTarget: vi.fn<(_targetPath: string, _options?: any) => Promise<any>>(),
  mockRemoveConversation: vi.fn<(_sessionId?: string, _options?: any) => Promise<boolean>>(async () => true),
}));

vi.mock("vscode", () => ({
  Uri: {
    file: (fsPath: string) => ({ fsPath: path.normalize(fsPath) }),
    joinPath: (base: { fsPath: string }, ...segments: string[]) => ({
      fsPath: path.join(base.fsPath, ...segments),
    }),
    parse: (url: string) => {
      const parsed = new URL(url);
      return {
        scheme: parsed.protocol.replace(":", ""),
        toString: () => url,
      };
    },
  },
  RelativePattern: class {
    constructor(
      public readonly base: string,
      public readonly pattern: string,
    ) {}
  },
  commands: {
    executeCommand: executeCommandMock,
  },
  window: {
    showTextDocument: showTextDocumentMock,
    showInformationMessage: showInformationMessageMock,
    showWarningMessage: showWarningMessageMock,
    showErrorMessage: showErrorMessageMock,
    showQuickPick: showQuickPickMock,
    showInputBox: showInputBoxMock,
    showSaveDialog: showSaveDialogMock,
  },
  workspace: {
    get workspaceFolders() {
      return workspaceFoldersRef.current;
    },
    onDidChangeTextDocument: () => ({ dispose: vi.fn() }),
    createFileSystemWatcher: () => ({
      onDidCreate: vi.fn(),
      onDidChange: vi.fn(),
      onDidDelete: vi.fn(),
      dispose: vi.fn(),
    }),
  },
  env: {
    clipboard: {
      writeText: writeTextMock,
    },
    openExternal: openExternalMock,
  },
}));

vi.mock("../src/extension/work-session-support", () => ({
  WORK_SESSION_REQUIRED_MCP_VERSION: 12,
  resolveWorkSessionSupport: () => mockResolveWorkSessionSupport(),
}));

vi.mock("../src/extension/session-migration-command", () => ({
  runSingleMigration: (deps: any) => mockRunSingleMigration(deps),
}));

vi.mock("../src/extension/artifact-review-open", () => ({
  validateArtifactReviewTarget: (targetPath: string, options?: any) =>
    mockValidateArtifactReviewTarget(targetPath, options),
}));

vi.mock("../src/shared/conversation-artifact-registry", () => ({
  removeConversation: (sessionId: string, options?: any) =>
    mockRemoveConversation(sessionId, options),
}));

import {
  ArtifactReviewProvider,
  type ArtifactStoreController,
  type ConversationArtifactProviderController,
} from "../src/extension/artifact-review-provider";

function sampleReviewState(artifactId = "artifact-current"): ReviewState {
  const now = new Date().toISOString();
  return {
    artifact: {
      schemaVersion: 6,
      kind: "implementation-plan",
      artifactId,
      title: "Sample Plan",
      createdAt: now,
      updatedAt: now,
      reviewRound: 1,
      reviewSessionId: "11111111-1111-4111-8111-111111111111",
    },
    markdown: "# Sample Plan\n",
    blocks: [
      {
        id: "block-1",
        index: 0,
        type: "heading",
        heading: "Sample Plan",
        text: "Sample Plan",
        sourceStart: 0,
        sourceEnd: 13,
      },
    ],
    comments: {
      schemaVersion: 6,
      artifactId,
      reviewRound: 1,
      artifactSha256: "a".repeat(64),
      comments: [],
    },
    lifecycle: {
      readOnly: false,
    },
  };
}

function createFakePanel() {
  const postedMessages: ExtensionToWebviewMessage[] = [];
  let messageListener: ((rawMessage: unknown) => Promise<void>) | undefined;
  let disposeListener: (() => void) | undefined;

  const panel = {
    webview: {
      options: {},
      html: "",
      cspSource: "vscode-webview://test",
      asWebviewUri: (uri: { fsPath: string }) => uri.fsPath,
      postMessage: vi.fn(async (msg: ExtensionToWebviewMessage) => {
        postedMessages.push(msg);
        return true;
      }),
      onDidReceiveMessage: (listener: (rawMessage: unknown) => Promise<void>) => {
        messageListener = listener;
        return { dispose: vi.fn() };
      },
    },
    onDidDispose: (listener: () => void) => {
      disposeListener = listener;
      return { dispose: vi.fn() };
    },
  };

  return {
    panel: panel as any,
    postedMessages,
    sendMessage: async (msg: unknown) => {
      await messageListener?.(msg);
    },
    disposePanel: () => {
      disposeListener?.();
    },
  };
}

function createFakeStore(artifactId = "artifact-current"): ArtifactStoreController & {
  loadMock: ReturnType<typeof vi.fn>;
  updateMetadataMock: ReturnType<typeof vi.fn>;
} {
  const loadMock = vi.fn(async () => sampleReviewState(artifactId));
  const updateMetadataMock = vi.fn(async (patch: { title?: string; kind?: string }) => ({
    title: patch.title ?? "Current Artifact Title",
    kind: patch.kind ?? "implementation-plan",
  }));
  return {
    artifactDirectory: `/home/.ai-artifacts/artifacts/${artifactId}`,
    artifactId,
    load: loadMock,
    loadMock,
    addComment: vi.fn(async () => sampleReviewState(artifactId)),
    removeComment: vi.fn(async () => sampleReviewState(artifactId)),
    submitReview: vi.fn(async () => sampleReviewState(artifactId)),
    updateMetadata: updateMetadataMock,
    updateMetadataMock,
  };
}

function createSampleWorkSession(sessionId: string, title: string): WorkSession {
  return {
    schemaVersion: 2,
    sessionId,
    title,
    typeId: "conversation",
    createdAt: "2026-11-08T00:00:00.000Z",
    updatedAt: "2026-11-08T00:00:00.000Z",
    instructions: "",
    working: [],
    references: [],
    archived: [],
  };
}

describe("ArtifactReviewProvider sessions transport (Chặng 3)", () => {
  afterEach(() => vi.restoreAllMocks());

  beforeEach(() => {
    vi.clearAllMocks();
    workspaceFoldersRef.current = undefined;
    mockResolveWorkSessionSupport.mockResolvedValue({
      supported: true,
      requiredMcpVersion: 12,
      installedMcpVersion: 12,
    });
    mockValidateArtifactReviewTarget.mockResolvedValue({
      artifactId: "artifact-current",
      artifactPath: "/home/.ai-artifacts/artifacts/artifact-current/artifact.md",
      artifactDirectory: "/home/.ai-artifacts/artifacts/artifact-current",
      manifest: {
        schemaVersion: 6,
        kind: "implementation-plan",
        artifactId: "artifact-current",
        title: "Current Artifact Title",
        createdAt: "2026-11-08T00:00:00.000Z",
        updatedAt: "2026-11-08T00:00:00.000Z",
        reviewRound: 1,
        reviewSessionId: "00000000-0000-4000-8000-000000000001",
      },
    });
    mockRemoveConversation.mockResolvedValue(true);
  });

  it.each(["path", "file URI"])("opens a local %s in the VS Code text editor", async (format) => {
    const filePath = path.resolve("test/local file.ts");
    const url = format === "file URI" ? pathToFileURL(filePath).href : filePath.replaceAll("\\", "/").replaceAll(" ", "%20");
    const stat = vi.spyOn(fs, "stat").mockResolvedValueOnce({ isFile: () => true } as Stats);
    const store = createFakeStore();
    const provider = new ArtifactReviewProvider({ extensionUri: { fsPath: "/ext" } } as any, undefined, () => store);
    const { panel, sendMessage, postedMessages } = createFakePanel();
    await provider.resolveCustomTextEditor({ uri: { fsPath: `${store.artifactDirectory}/artifact.md` } } as any, panel);

    await sendMessage({ type: "openLocalFile", url });

    expect(stat).toHaveBeenCalledWith(filePath);
    expect(showTextDocumentMock).toHaveBeenCalledWith({ fsPath: filePath }, { preview: false });
    expect(openExternalMock).not.toHaveBeenCalled();
    expect(postedMessages).toEqual([]);
    expect(store.loadMock).not.toHaveBeenCalled();
  });

  it("reports missing files and directories without opening an editor", async () => {
    const stat = vi.spyOn(fs, "stat");
    const store = createFakeStore();
    const provider = new ArtifactReviewProvider({ extensionUri: { fsPath: "/ext" } } as any, undefined, () => store);
    const { panel, sendMessage, postedMessages } = createFakePanel();
    await provider.resolveCustomTextEditor({ uri: { fsPath: `${store.artifactDirectory}/artifact.md` } } as any, panel);

    stat.mockRejectedValueOnce(new Error("File not found."));
    await sendMessage({ type: "openLocalFile", url: "/workspace/missing.ts" });
    expect(postedMessages).toContainEqual({ type: "error", message: "File not found." });

    stat.mockResolvedValueOnce({ isFile: () => false } as Stats);
    await sendMessage({ type: "openLocalFile", url: "/workspace/folder" });
    expect(postedMessages).toContainEqual({ type: "error", message: "Only local files can be opened in the editor." });
    expect(showTextDocumentMock).not.toHaveBeenCalled();
    expect(openExternalMock).not.toHaveBeenCalled();
  });

  it("keeps external links in the existing external opener", async () => {
    const store = createFakeStore();
    const provider = new ArtifactReviewProvider({ extensionUri: { fsPath: "/ext" } } as any, undefined, () => store);
    const { panel, sendMessage } = createFakePanel();
    await provider.resolveCustomTextEditor({ uri: { fsPath: `${store.artifactDirectory}/artifact.md` } } as any, panel);

    await sendMessage({ type: "openExternal", url: "https://example.com/docs" });
    expect(openExternalMock).toHaveBeenCalledWith(expect.objectContaining({ scheme: "https" }));
    expect(showTextDocumentMock).not.toHaveBeenCalled();
  });

  it("posts central ReviewState and artifactSessionsState on ready", async () => {
    const store = createFakeStore("artifact-current");
    const sampleSessions: ArtifactSessionTarget[] = [
      {
        sessionId: "sess-1",
        title: "Session 1",
        version: 2,
        typeId: "feature",
        typeLabel: "Feature",
      },
    ];

    const conversationService: ConversationArtifactProviderController = {
      getArtifactSessions: vi.fn(async () => sampleSessions),
      onDidChange: vi.fn(() => ({ dispose: vi.fn() })),
    };

    const provider = new ArtifactReviewProvider(
      { extensionUri: { fsPath: "/ext" } } as any,
      conversationService,
      () => store,
    );

    const { panel, postedMessages, sendMessage } = createFakePanel();
    const document = {
      uri: {
        fsPath: "/home/.ai-artifacts/artifacts/artifact-current/artifact.md",
        toString: () => "file:///home/.ai-artifacts/artifacts/artifact-current/artifact.md",
      },
    } as any;

    await provider.resolveCustomTextEditor(document, panel);
    await sendMessage({ type: "ready" });

    await vi.waitFor(() => {
      expect(postedMessages).toHaveLength(2);
    });

    expect(postedMessages[0]).toEqual({
      type: "state",
      state: expect.objectContaining({
        artifact: expect.objectContaining({ artifactId: "artifact-current" }),
      }),
    });

    expect(postedMessages[1]).toEqual({
      type: "artifactSessionsState",
      supported: true,
      sessions: sampleSessions,
    });
    expect(store.loadMock).toHaveBeenCalledTimes(1);
  });

  it("posts artifactSessionsState with supported: false when MCP < 12", async () => {
    mockResolveWorkSessionSupport.mockResolvedValueOnce({
      supported: false,
      requiredMcpVersion: 12,
      installedMcpVersion: 11,
      reason: "MCP version 11 < 12",
    });

    const store = createFakeStore("artifact-current");
    const conversationService: ConversationArtifactProviderController = {
      getArtifactSessions: vi.fn(async () => []),
      onDidChange: vi.fn(() => ({ dispose: vi.fn() })),
    };

    const provider = new ArtifactReviewProvider(
      { extensionUri: { fsPath: "/ext" } } as any,
      conversationService,
      () => store,
    );

    const { panel, postedMessages, sendMessage } = createFakePanel();
    const document = {
      uri: {
        fsPath: "/home/.ai-artifacts/artifacts/artifact-current/artifact.md",
        toString: () => "file:///home/.ai-artifacts/artifacts/artifact-current/artifact.md",
      },
    } as any;

    await provider.resolveCustomTextEditor(document, panel);
    await sendMessage({ type: "ready" });

    await vi.waitFor(() => {
      expect(postedMessages).toHaveLength(2);
    });

    expect(postedMessages[1]).toEqual({
      type: "artifactSessionsState",
      supported: false,
      sessions: [],
    });
  });

  it("refreshes only artifactSessionsState on conversationService.onDidChange without calling store.load() and cleans up on dispose", async () => {
    const store = createFakeStore("artifact-current");
    let changeHandler: (() => void | Promise<void>) | undefined;
    const disposeSubscription = vi.fn();

    const conversationService: ConversationArtifactProviderController = {
      getArtifactSessions: vi.fn(async () => []),
      onDidChange: vi.fn((listener) => {
        changeHandler = listener;
        return { dispose: disposeSubscription };
      }),
    };

    const provider = new ArtifactReviewProvider(
      { extensionUri: { fsPath: "/ext" } } as any,
      conversationService,
      () => store,
    );

    const { panel, postedMessages, sendMessage, disposePanel } = createFakePanel();
    const document = {
      uri: {
        fsPath: "/home/.ai-artifacts/artifacts/artifact-current/artifact.md",
        toString: () => "file:///home/.ai-artifacts/artifacts/artifact-current/artifact.md",
      },
    } as any;

    await provider.resolveCustomTextEditor(document, panel);
    await sendMessage({ type: "ready" });
    await vi.waitFor(() => expect(postedMessages).toHaveLength(2));

    expect(store.loadMock).toHaveBeenCalledTimes(1);

    // Trigger change event
    await changeHandler?.();
    await vi.waitFor(() => expect(postedMessages).toHaveLength(3));

    // Must NOT call store.load() again
    expect(store.loadMock).toHaveBeenCalledTimes(1);
    expect(postedMessages[2]).toEqual({
      type: "artifactSessionsState",
      supported: true,
      sessions: [],
    });

    disposePanel();
    expect(disposeSubscription).toHaveBeenCalledTimes(1);
  });

  it("handles openArtifactSessions for single v2 session", async () => {
    const store = createFakeStore("artifact-current");
    const sampleSessions: ArtifactSessionTarget[] = [
      {
        sessionId: "sess-v2",
        title: "Session v2",
        version: 2,
        typeId: "feature",
        typeLabel: "Feature",
      },
    ];

    const conversationService: ConversationArtifactProviderController = {
      getArtifactSessions: vi.fn(async () => sampleSessions),
      onDidChange: vi.fn(() => ({ dispose: vi.fn() })),
    };

    const provider = new ArtifactReviewProvider(
      { extensionUri: { fsPath: "/ext" } } as any,
      conversationService,
      () => store,
    );

    const { panel, sendMessage } = createFakePanel();
    const document = {
      uri: {
        fsPath: "/home/.ai-artifacts/artifacts/artifact-current/artifact.md",
        toString: () => "file:///home/.ai-artifacts/artifacts/artifact-current/artifact.md",
      },
    } as any;

    await provider.resolveCustomTextEditor(document, panel);
    await sendMessage({ type: "openArtifactSessions" });

    expect(executeCommandMock).toHaveBeenCalledWith("agentPlus.openWorkSession", "sess-v2");
  });

  it("handles openArtifactSessions for single v1 session with migration confirmation", async () => {
    const store = createFakeStore("artifact-current");
    const sampleSessions: ArtifactSessionTarget[] = [
      {
        sessionId: "conv-v1",
        title: "Legacy Conversation",
        version: 1,
      },
    ];

    showInformationMessageMock.mockResolvedValueOnce("Migrate");

    const conversationService: ConversationArtifactProviderController = {
      getArtifactSessions: vi.fn(async () => sampleSessions),
      onDidChange: vi.fn(() => ({ dispose: vi.fn() })),
    };

    const provider = new ArtifactReviewProvider(
      { extensionUri: { fsPath: "/ext" } } as any,
      conversationService,
      () => store,
    );

    const { panel, sendMessage } = createFakePanel();
    const document = {
      uri: {
        fsPath: "/home/.ai-artifacts/artifacts/artifact-current/artifact.md",
        toString: () => "file:///home/.ai-artifacts/artifacts/artifact-current/artifact.md",
      },
    } as any;

    await provider.resolveCustomTextEditor(document, panel);
    await sendMessage({ type: "openArtifactSessions" });

    expect(showInformationMessageMock).toHaveBeenCalledWith(
      expect.stringContaining('Legacy Conversation'),
      "Migrate",
      "Cancel",
    );
    expect(mockRunSingleMigration).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "conv-v1",
      }),
    );
  });

  it("handles copyArtifactConnectPrompt with exact canonical 2-line prompt without dialog", async () => {
    const store = createFakeStore("artifact-current");
    const provider = new ArtifactReviewProvider(
      { extensionUri: { fsPath: "/ext" } } as any,
      undefined,
      () => store,
    );

    const { panel, postedMessages, sendMessage } = createFakePanel();
    const document = {
      uri: {
        fsPath: "/home/.ai-artifacts/artifacts/artifact-current/artifact.md",
        toString: () => "file:///home/.ai-artifacts/artifacts/artifact-current/artifact.md",
      },
    } as any;

    await provider.resolveCustomTextEditor(document, panel);

    await sendMessage({
      type: "copyArtifactConnectPrompt",
    });

    expect(writeTextMock).toHaveBeenLastCalledWith(
      "Inspect this exact AI Artifact:\n"
      + 'artifactDirectory: "/home/.ai-artifacts/artifacts/artifact-current"',
    );
    expect(postedMessages).toContainEqual({ type: "artifactConnectPromptCopied" });
  });

  describe("startWorkSession", () => {
    it("creates work session, registers artifact, opens session, and copies prompt", async () => {
      const store = createFakeStore("artifact-current");
      const createdSession = createSampleWorkSession(
        "00000000-0000-4000-8000-000000000001",
        "New Feature Session",
      );
      const createSessionMock = vi.fn(async () => createdSession);
      const registerArtifactInSessionMock = vi.fn(async () => undefined);

      const conversationService: ConversationArtifactProviderController = {
        getArtifactSessions: vi.fn(async () => []),
        createSession: createSessionMock,
        registerArtifactInSession: registerArtifactInSessionMock,
        onDidChange: vi.fn(() => ({ dispose: vi.fn() })),
      };

      showInputBoxMock.mockResolvedValueOnce("New Feature Session");

      const provider = new ArtifactReviewProvider(
        { extensionUri: { fsPath: "/ext" } } as any,
        conversationService,
        () => store,
      );

      const { panel, sendMessage } = createFakePanel();
      const document = {
        uri: {
          fsPath: "/home/.ai-artifacts/artifacts/artifact-current/artifact.md",
          toString: () => "file:///home/.ai-artifacts/artifacts/artifact-current/artifact.md",
        },
      } as any;

      await provider.resolveCustomTextEditor(document, panel);

      await sendMessage({ type: "startWorkSession" });

      expect(showInputBoxMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Start a work session",
          prompt: "Enter a name for the new work session",
          placeHolder: "Work session name",
          value: "Current Artifact Title",
        }),
      );
      expect(createSessionMock).toHaveBeenCalledWith({ title: "New Feature Session" });
      expect(registerArtifactInSessionMock).toHaveBeenCalledWith(
        "00000000-0000-4000-8000-000000000001",
        "artifact-current",
      );
      expect(executeCommandMock).toHaveBeenCalledWith(
        "agentPlus.openWorkSession",
        "00000000-0000-4000-8000-000000000001",
      );
      expect(writeTextMock).toHaveBeenCalledWith(
        expect.stringContaining('sessionId: "00000000-0000-4000-8000-000000000001"'),
      );
      expect(showInformationMessageMock).toHaveBeenCalledWith(
        "Work session created. Connect prompt copied. Paste it into your AI chat to connect.",
      );
    });

    it("returns early when user cancels input box", async () => {
      const store = createFakeStore("artifact-current");
      const createSessionMock = vi.fn();
      const conversationService: ConversationArtifactProviderController = {
        getArtifactSessions: vi.fn(async () => []),
        createSession: createSessionMock,
        registerArtifactInSession: vi.fn(),
        onDidChange: vi.fn(() => ({ dispose: vi.fn() })),
      };

      showInputBoxMock.mockResolvedValueOnce(undefined);

      const provider = new ArtifactReviewProvider(
        { extensionUri: { fsPath: "/ext" } } as any,
        conversationService,
        () => store,
      );

      const { panel, sendMessage } = createFakePanel();
      const document = {
        uri: {
          fsPath: "/home/.ai-artifacts/artifacts/artifact-current/artifact.md",
          toString: () => "file:///home/.ai-artifacts/artifacts/artifact-current/artifact.md",
        },
      } as any;

      await provider.resolveCustomTextEditor(document, panel);
      await sendMessage({ type: "startWorkSession" });

      expect(createSessionMock).not.toHaveBeenCalled();
    });

    it("rolls back created session when registration fails", async () => {
      const store = createFakeStore("artifact-current");
      const createdSession = createSampleWorkSession(
        "00000000-0000-4000-8000-000000000002",
        "Failing Registration Session",
      );
      const createSessionMock = vi.fn(async () => createdSession);
      const registerArtifactInSessionMock = vi.fn(async () => {
        throw new Error("Disk write failed");
      });

      const conversationService: ConversationArtifactProviderController = {
        getArtifactSessions: vi.fn(async () => []),
        createSession: createSessionMock,
        registerArtifactInSession: registerArtifactInSessionMock,
        onDidChange: vi.fn(() => ({ dispose: vi.fn() })),
      };

      showInputBoxMock.mockResolvedValueOnce("Failing Registration Session");

      const provider = new ArtifactReviewProvider(
        { extensionUri: { fsPath: "/ext" } } as any,
        conversationService,
        () => store,
      );

      const { panel, sendMessage } = createFakePanel();
      const document = {
        uri: {
          fsPath: "/home/.ai-artifacts/artifacts/artifact-current/artifact.md",
          toString: () => "file:///home/.ai-artifacts/artifacts/artifact-current/artifact.md",
        },
      } as any;

      await provider.resolveCustomTextEditor(document, panel);
      await sendMessage({ type: "startWorkSession" });

      expect(mockRemoveConversation).toHaveBeenCalledWith("00000000-0000-4000-8000-000000000002", expect.anything());
      expect(showErrorMessageMock).toHaveBeenCalledWith(
        expect.stringContaining("Failed to register artifact in session: Disk write failed"),
      );
    });

    it("retains session and shows warning if open fails after commit", async () => {
      const store = createFakeStore("artifact-current");
      const createdSession = createSampleWorkSession(
        "00000000-0000-4000-8000-000000000003",
        "Session Open Fail",
      );

      const conversationService: ConversationArtifactProviderController = {
        getArtifactSessions: vi.fn(async () => []),
        createSession: vi.fn(async () => createdSession),
        registerArtifactInSession: vi.fn(async () => undefined),
        onDidChange: vi.fn(() => ({ dispose: vi.fn() })),
      };

      showInputBoxMock.mockResolvedValueOnce("Session Open Fail");
      executeCommandMock.mockRejectedValueOnce(new Error("Editor crashed"));

      const provider = new ArtifactReviewProvider(
        { extensionUri: { fsPath: "/ext" } } as any,
        conversationService,
        () => store,
      );

      const { panel, sendMessage } = createFakePanel();
      const document = {
        uri: {
          fsPath: "/home/.ai-artifacts/artifacts/artifact-current/artifact.md",
          toString: () => "file:///home/.ai-artifacts/artifacts/artifact-current/artifact.md",
        },
      } as any;

      await provider.resolveCustomTextEditor(document, panel);
      await sendMessage({ type: "startWorkSession" });

      expect(mockRemoveConversation).not.toHaveBeenCalled();
      expect(showWarningMessageMock).toHaveBeenCalledWith(
        "Work session created and Connect prompt copied, but the session could not be opened. Paste the prompt into your AI chat to connect.",
      );
    });

    it("retains session and shows warning if copy fails after commit", async () => {
      const store = createFakeStore("artifact-current");
      const createdSession = createSampleWorkSession(
        "00000000-0000-4000-8000-000000000004",
        "Session Copy Fail",
      );

      const conversationService: ConversationArtifactProviderController = {
        getArtifactSessions: vi.fn(async () => []),
        createSession: vi.fn(async () => createdSession),
        registerArtifactInSession: vi.fn(async () => undefined),
        onDidChange: vi.fn(() => ({ dispose: vi.fn() })),
      };

      showInputBoxMock.mockResolvedValueOnce("Session Copy Fail");
      writeTextMock.mockRejectedValueOnce(new Error("Clipboard unavailable"));

      const provider = new ArtifactReviewProvider(
        { extensionUri: { fsPath: "/ext" } } as any,
        conversationService,
        () => store,
      );

      const { panel, sendMessage } = createFakePanel();
      const document = {
        uri: {
          fsPath: "/home/.ai-artifacts/artifacts/artifact-current/artifact.md",
          toString: () => "file:///home/.ai-artifacts/artifacts/artifact-current/artifact.md",
        },
      } as any;

      await provider.resolveCustomTextEditor(document, panel);
      await sendMessage({ type: "startWorkSession" });

      expect(mockRemoveConversation).not.toHaveBeenCalled();
      expect(showWarningMessageMock).toHaveBeenCalledWith(
        "Work session created, but the Connect prompt could not be copied. Open the session and use Connect to try again.",
      );
    });

    it("shows error and prevents creation if artifact target on disk is invalid", async () => {
      const store = createFakeStore("artifact-current");
      mockValidateArtifactReviewTarget.mockRejectedValueOnce(new Error("File not found"));

      const conversationService: ConversationArtifactProviderController = {
        getArtifactSessions: vi.fn(async () => []),
        createSession: vi.fn(),
        registerArtifactInSession: vi.fn(),
        onDidChange: vi.fn(() => ({ dispose: vi.fn() })),
      };

      const provider = new ArtifactReviewProvider(
        { extensionUri: { fsPath: "/ext" } } as any,
        conversationService,
        () => store,
      );

      const { panel, sendMessage } = createFakePanel();
      const document = {
        uri: {
          fsPath: "/home/.ai-artifacts/artifacts/artifact-current/artifact.md",
          toString: () => "file:///home/.ai-artifacts/artifacts/artifact-current/artifact.md",
        },
      } as any;

      await provider.resolveCustomTextEditor(document, panel);
      await sendMessage({ type: "startWorkSession" });

      expect(showErrorMessageMock).toHaveBeenCalledWith(
        'Artifact "artifact-current" is no longer valid or has been removed.',
      );
      expect(showInputBoxMock).not.toHaveBeenCalled();
    });
  });

  it("handles migrateSelectedConversation only when candidate is v1 and MCP >= 12", async () => {
    const store = createFakeStore("artifact-current");
    const candidateSession: ArtifactSessionTarget = {
      sessionId: "00000000-0000-4000-8000-000000000002",
      title: "Candidate Conv",
      version: 1,
    };
    const conversationService: ConversationArtifactProviderController = {
      getArtifactSessions: vi.fn(async () => [candidateSession]),
      onDidChange: vi.fn(() => ({ dispose: vi.fn() })),
    };

    const provider = new ArtifactReviewProvider(
      { extensionUri: { fsPath: "/ext" } } as any,
      conversationService,
      () => store,
    );

    const { panel, sendMessage } = createFakePanel();
    const document = {
      uri: {
        fsPath: "/home/.ai-artifacts/artifacts/artifact-current/artifact.md",
        toString: () => "file:///home/.ai-artifacts/artifacts/artifact-current/artifact.md",
      },
    } as any;

    await provider.resolveCustomTextEditor(document, panel);

    // 1. Valid migration
    await sendMessage({
      type: "migrateSelectedConversation",
      sessionId: "00000000-0000-4000-8000-000000000002",
    });
    expect(mockRunSingleMigration).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "00000000-0000-4000-8000-000000000002" }),
    );

    // 2. Invalid migration (session not v1) -> rejected by host
    await sendMessage({
      type: "migrateSelectedConversation",
      sessionId: "00000000-0000-4000-8000-000000000099",
    });
    expect(showErrorMessageMock).toHaveBeenCalledWith(
      expect.stringContaining("00000000-0000-4000-8000-000000000099"),
    );
  });

  it("selectively refreshes session targets only on relevant changes", async () => {
    const store = createFakeStore("artifact-current");
    let changeListener: ((changes?: any[]) => void) | undefined;

    const getArtifactSessionsMock = vi.fn(async () => []);
    const conversationService: ConversationArtifactProviderController = {
      getArtifactSessions: getArtifactSessionsMock,
      onDidChange: vi.fn((listener) => {
        changeListener = listener;
        return { dispose: vi.fn() };
      }),
    };

    const provider = new ArtifactReviewProvider(
      { extensionUri: { fsPath: "/ext" } } as any,
      conversationService,
      () => store,
    );

    const { panel, sendMessage } = createFakePanel();
    const document = {
      uri: {
        fsPath: "/home/.ai-artifacts/artifacts/artifact-current/artifact.md",
        toString: () => "file:///home/.ai-artifacts/artifacts/artifact-current/artifact.md",
      },
    } as any;

    await provider.resolveCustomTextEditor(document, panel);
    await sendMessage({ type: "ready" });
    expect(getArtifactSessionsMock).toHaveBeenCalledTimes(1);

    expect(changeListener).toBeDefined();

    // 1. Layout change -> should NOT trigger refreshSessions
    changeListener!([{ kind: "layout", sessionId: "sess-1" }]);
    expect(getArtifactSessionsMock).toHaveBeenCalledTimes(1);

    // 2. Membership of a different artifact -> should NOT trigger refreshSessions
    changeListener!([{ kind: "membership", sessionId: "sess-1", artifactId: "unrelated-artifact" }]);
    expect(getArtifactSessionsMock).toHaveBeenCalledTimes(1);

    // 3. Artifact manifest change -> should NOT trigger refreshSessions
    changeListener!([{ kind: "artifact", artifactId: "artifact-current" }]);
    expect(getArtifactSessionsMock).toHaveBeenCalledTimes(1);

    // 4. Membership of current artifact -> SHOULD trigger refreshSessions
    changeListener!([{ kind: "membership", sessionId: "sess-1", artifactId: "artifact-current" }]);
    await vi.waitFor(() => {
      expect(getArtifactSessionsMock).toHaveBeenCalledTimes(2);
    });

    // 5. Types change -> SHOULD trigger refreshSessions
    changeListener!([{ kind: "types" }]);
    await vi.waitFor(() => {
      expect(getArtifactSessionsMock).toHaveBeenCalledTimes(3);
    });
  });

  it("handles renameArtifact and changeArtifactType messages by posting artifactMetadataPatch", async () => {
    const store = createFakeStore("artifact-current");
    const provider = new ArtifactReviewProvider(
      { extensionUri: { fsPath: "/ext" } } as any,
      undefined,
      () => store,
    );

    const { panel, sendMessage, postedMessages } = createFakePanel();
    const document = {
      uri: {
        fsPath: "/home/.ai-artifacts/artifacts/artifact-current/artifact.md",
        toString: () => "file:///home/.ai-artifacts/artifacts/artifact-current/artifact.md",
      },
    } as any;

    await provider.resolveCustomTextEditor(document, panel);
    await sendMessage({ type: "ready" });

    // 1. Rename artifact
    showInputBoxMock.mockResolvedValueOnce("Renamed Artifact Title");
    await sendMessage({ type: "renameArtifact" });

    expect(store.updateMetadataMock).toHaveBeenCalledWith({ title: "Renamed Artifact Title" });
    expect(postedMessages).toContainEqual({
      type: "artifactMetadataPatch",
      artifactId: "artifact-current",
      title: "Renamed Artifact Title",
      kind: "implementation-plan",
    });

    // 2. Change artifact type
    showQuickPickMock.mockImplementationOnce(async (items: any[]) => {
      return items.find((it: any) => it.kindSlug === "guide");
    });
    await sendMessage({ type: "changeArtifactType" });

    expect(store.updateMetadataMock).toHaveBeenCalledWith({ kind: "guide" });
    expect(postedMessages).toContainEqual({
      type: "artifactMetadataPatch",
      artifactId: "artifact-current",
      title: "Current Artifact Title",
      kind: "guide",
    });
  });
});

describe("ArtifactReviewProvider Save / Sync to sourcePath (v2.2.0)", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    showSaveDialogMock.mockReset().mockResolvedValue(undefined);
    showWarningMessageMock.mockReset();
    executeCommandMock.mockReset().mockResolvedValue(undefined);
  });

  afterEach(async () => {
    workspaceFoldersRef.current = undefined;
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  async function createRealArtifactFixture(options?: {
    markdown?: string;
    decision?: "approve" | "revise";
  }) {
    const base = await mkdtemp(path.join(os.tmpdir(), "ai-artifacts-provider-sync-"));
    tempDirs.push(base);
    const userHome = path.join(base, "home");
    const workspace = path.join(base, "workspace");
    const artifactId = "artifact-sync-001";
    const artifactDir = path.join(userHome, ".ai-artifacts", "artifacts", artifactId);
    const artifactPath = path.join(artifactDir, "artifact.md");
    await mkdir(artifactDir, { recursive: true });
    await mkdir(workspace, { recursive: true });
    workspaceFoldersRef.current = [{ uri: { fsPath: workspace } }];

    const markdown = options?.markdown ?? "# Sync Plan\n\nInitial content.\n";
    const now = new Date().toISOString();
    await writeFile(artifactPath, markdown, "utf8");
    await writeFile(
      path.join(artifactDir, "artifact.json"),
      `${JSON.stringify(
        {
          schemaVersion: ARTIFACT_SCHEMA_VERSION,
          kind: "implementation-plan",
          artifactId,
          title: "Sync Plan",
          createdAt: now,
          updatedAt: now,
          reviewRound: 1,
          reviewSessionId: "11111111-1111-4111-8111-111111111111",
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const store = new ArtifactStore(
      artifactPath,
      { userHome },
      () => [workspace],
    );
    await store.load();
    if (options?.decision === "approve") {
      await store.submitReview("approve");
    }

    const provider = new ArtifactReviewProvider(
      { extensionUri: { fsPath: "/ext" } } as any,
      undefined,
      undefined,
      { userHome },
    );
    const { panel, sendMessage, postedMessages, disposePanel } = createFakePanel();
    const document = {
      uri: {
        fsPath: artifactPath,
        toString: () => pathToFileURL(artifactPath).toString(),
      },
    } as any;

    await provider.resolveCustomTextEditor(document, panel);
    await sendMessage({ type: "ready" });

    const updateArtifactRound = async (nextMarkdown: string, nextRound: number) => {
      const updatedAt = new Date().toISOString();
      await writeFile(artifactPath, nextMarkdown, "utf8");
      await writeFile(
        path.join(artifactDir, "artifact.json"),
        `${JSON.stringify(
          {
            schemaVersion: ARTIFACT_SCHEMA_VERSION,
            kind: "implementation-plan",
            artifactId,
            title: "Sync Plan",
            createdAt: now,
            updatedAt,
            reviewRound: nextRound,
            reviewSessionId: "11111111-1111-4111-8111-111111111111",
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      await writeFile(
        path.join(artifactDir, "comments.json"),
        `${JSON.stringify(
          {
            schemaVersion: ARTIFACT_SCHEMA_VERSION,
            artifactId,
            reviewRound: nextRound,
            artifactSha256: computeSourceSha256(nextMarkdown),
            comments: [],
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      await rm(path.join(artifactDir, "review-submission.json"), { force: true });
    };

    return {
      userHome,
      workspace,
      artifactDir,
      artifactPath,
      markdown,
      store,
      updateArtifactRound,
      sendMessage,
      postedMessages,
      disposePanel,
    };
  }

  it("opens showSaveDialog when unlinked, writes file + artifact-source.json without creating review-submission.json, and handles cancel", async () => {
    const fx = await createRealArtifactFixture();
    const targetFile = path.join(fx.workspace, "docs", "sync-plan.md");
    await mkdir(path.dirname(targetFile), { recursive: true });

    // 1. Cancel dialog
    showSaveDialogMock.mockResolvedValueOnce(undefined);
    await fx.sendMessage({ type: "saveArtifactToSource" });
    expect(fx.postedMessages).toContainEqual({ type: "saveSourceResult", status: "cancelled" });
    expect(await readArtifactSourceRecord(fx.artifactDir, { userHome: fx.userHome })).toBeUndefined();

    // 2. Confirm save dialog
    showSaveDialogMock.mockResolvedValueOnce({ fsPath: targetFile });
    await fx.sendMessage({ type: "saveArtifactToSource" });

    expect(await readFile(targetFile, "utf8")).toBe(fx.markdown);
    const record = await readArtifactSourceRecord(fx.artifactDir, { userHome: fx.userHome });
    expect(record).toMatchObject({
      schemaVersion: 1,
      sourcePath: targetFile,
      lastSyncedSha256: computeSourceSha256(fx.markdown),
    });
    expect(fx.postedMessages).toContainEqual(
      expect.objectContaining({
        type: "saveSourceResult",
        status: "saved",
        sourceLink: expect.objectContaining({
          sourcePath: targetFile,
          displayPath: "docs/sync-plan.md",
          status: "synced",
        }),
      }),
    );
    await expect(readFile(path.join(fx.artifactDir, "review-submission.json"), "utf8")).rejects.toThrow();
    fx.disposePanel();
  });

  it("syncs 1-click when artifact changes without external conflict, even after Proceed submission", async () => {
    const fx = await createRealArtifactFixture({ decision: "approve" });
    const targetFile = path.join(fx.workspace, "docs", "sync-plan.md");
    await mkdir(path.dirname(targetFile), { recursive: true });

    showSaveDialogMock.mockResolvedValueOnce({ fsPath: targetFile });
    await fx.sendMessage({ type: "saveArtifactToSource" });
    showSaveDialogMock.mockClear();

    // Simulate next round artifact edit (disk still matches lastSyncedSha256)
    const v2Markdown = "# Sync Plan\n\nUpdated round 2 content.\n";
    await fx.updateArtifactRound(v2Markdown, 2);

    await fx.sendMessage({ type: "saveArtifactToSource" });
    expect(showSaveDialogMock).not.toHaveBeenCalled();
    expect(showWarningMessageMock).not.toHaveBeenCalled();
    expect(await readFile(targetFile, "utf8")).toBe(v2Markdown);
    const record = await readArtifactSourceRecord(fx.artifactDir, { userHome: fx.userHome });
    expect(record?.lastSyncedSha256).toBe(computeSourceSha256(v2Markdown));
    expect(fx.postedMessages).toContainEqual(
      expect.objectContaining({
        type: "saveSourceResult",
        status: "synced",
      }),
    );
    fx.disposePanel();
  });

  it("handles external conflict with Open Diff, Overwrite, and Save As… choices", async () => {
    const fx = await createRealArtifactFixture();
    const targetFile = path.join(fx.workspace, "docs", "sync-plan.md");
    await mkdir(path.dirname(targetFile), { recursive: true });
    showSaveDialogMock.mockResolvedValueOnce({ fsPath: targetFile });
    await fx.sendMessage({ type: "saveArtifactToSource" });

    // Modify both artifact and disk file independently
    const v2Markdown = "# Sync Plan\n\nArtifact v2.\n";
    const diskEdit = "# Sync Plan\n\nDisk external edit.\n";
    await fx.updateArtifactRound(v2Markdown, 2);
    await writeFile(targetFile, diskEdit, "utf8");

    // 1. Open Diff does not overwrite disk file
    showWarningMessageMock.mockResolvedValueOnce("Open Diff");
    await fx.sendMessage({ type: "saveArtifactToSource" });
    expect(executeCommandMock).toHaveBeenCalledWith(
      "vscode.diff",
      expect.objectContaining({ fsPath: path.normalize(fx.artifactPath) }),
      expect.objectContaining({ fsPath: path.normalize(targetFile) }),
      expect.stringContaining("Sync Conflict:"),
    );
    expect(await readFile(targetFile, "utf8")).toBe(diskEdit);
    expect(fx.postedMessages).toContainEqual(
      expect.objectContaining({ type: "saveSourceResult", status: "diff-opened" }),
    );

    // 2. Overwrite replaces disk file and updates baseline SHA
    showWarningMessageMock.mockResolvedValueOnce("Overwrite");
    await fx.sendMessage({ type: "saveArtifactToSource" });
    expect(await readFile(targetFile, "utf8")).toBe(v2Markdown);
    const record = await readArtifactSourceRecord(fx.artifactDir, { userHome: fx.userHome });
    expect(record?.lastSyncedSha256).toBe(computeSourceSha256(v2Markdown));

    // 3. Save As… on another conflict relinks to a new file
    const secondTarget = path.join(fx.workspace, "docs", "sync-plan-v2.md");
    await fx.updateArtifactRound("# Artifact v3\n", 3);
    await writeFile(targetFile, "# External v3\n", "utf8");
    showWarningMessageMock.mockResolvedValueOnce("Save As…");
    showSaveDialogMock.mockResolvedValueOnce({ fsPath: secondTarget });
    await fx.sendMessage({ type: "saveArtifactToSource" });
    expect(await readFile(secondTarget, "utf8")).toBe("# Artifact v3\n");
    expect(await readFile(targetFile, "utf8")).toBe("# External v3\n");
    const relinked = await readArtifactSourceRecord(fx.artifactDir, { userHome: fx.userHome });
    expect(relinked?.sourcePath).toBe(secondTarget);
    fx.disposePanel();
  });

  it("handles missing linked file with Recreate file when parent exists and Save As… when parent is gone", async () => {
    const fx = await createRealArtifactFixture();
    const nestedDir = path.join(fx.workspace, "nested");
    const targetFile = path.join(nestedDir, "note.md");
    await mkdir(nestedDir, { recursive: true });
    showSaveDialogMock.mockResolvedValueOnce({ fsPath: targetFile });
    await fx.sendMessage({ type: "saveArtifactToSource" });

    // Remove file only -> Recreate file
    await rm(targetFile);
    showWarningMessageMock.mockResolvedValueOnce("Recreate file");
    await fx.sendMessage({ type: "saveArtifactToSource" });
    expect(await readFile(targetFile, "utf8")).toBe(fx.markdown);

    // Remove entire parent folder -> offers Save As…
    await rm(nestedDir, { recursive: true, force: true });
    const fallbackTarget = path.join(fx.workspace, "fallback.md");
    showWarningMessageMock.mockResolvedValueOnce("Save As…");
    showSaveDialogMock.mockResolvedValueOnce({ fsPath: fallbackTarget });
    await fx.sendMessage({ type: "saveArtifactToSource" });
    expect(await readFile(fallbackTarget, "utf8")).toBe(fx.markdown);
    fx.disposePanel();
  });
});
