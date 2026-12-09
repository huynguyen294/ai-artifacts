import { promises as fs, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as vscode from "vscode";
import { buildArtifactConnectPrompt } from "../shared/artifact-connect-prompt";
import { ARTIFACT_SOURCE_FILE, ARTIFACT_UI_STATE_FILE, type GlobalArtifactsRootOptions } from "../shared/artifact-files";
import {
  assertSafeArtifactSourceTargetPath,
  computeSourceSha256,
  formatSourceDisplayPath,
  readArtifactSourceRecord,
  resolveArtifactSourceLinkState,
  writeArtifactMarkdownToSourceFile,
  writeArtifactSourceRecord,
} from "../shared/artifact-source";
import {
  conversationNameSchema,
  webviewToExtensionMessageSchema,
  type ArtifactSessionTarget,
  type ArtifactSourceLinkState,
  type ExtensionToWebviewMessage,
  type ReviewState,
  type WorkSession,
  type WorkSessionDataChange,
} from "../shared/contracts";
import { removeConversation } from "../shared/conversation-artifact-registry";
import { buildSessionConnectPrompt } from "../shared/session-connect-prompt";
import { parseArtifactManifest } from "../shared/artifact-validation";
import { promptChangeArtifactType, promptRenameArtifact } from "./artifact-metadata-command";
import { validateArtifactReviewTarget } from "./artifact-review-open";
import { ArtifactStore } from "./artifact-store";
import { getArtifactUiState, patchArtifactUiState } from "./artifact-ui-state";
import { runSingleMigration } from "./session-migration-command";
import { sanitizeFilenamePart } from "./work-session-export";
import { resolveWorkSessionSupport } from "./work-session-support";

function nonce(): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from({ length: 32 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join("");
}

export type ConversationArtifactProviderController = {
  getArtifactSessions: (artifactId: string) => Promise<ArtifactSessionTarget[]>;
  createSession?: (input: { title: string; typeId?: string; instructions?: string }) => Promise<WorkSession>;
  registerArtifactInSession?: (sessionId: string, artifactId: string) => Promise<void>;
  onDidChange: (listener: (changes?: readonly WorkSessionDataChange[]) => void | Promise<void>) => { dispose: () => void };
};

export type ArtifactStoreController = Pick<
  ArtifactStore,
  "artifactDirectory" | "artifactId" | "load" | "addComment" | "removeComment" | "submitReview"
> & {
  updateMetadata?: ArtifactStore["updateMetadata"];
  artifactPath?: string;
};

export class ArtifactReviewProvider implements vscode.CustomTextEditorProvider {
  static readonly viewType = "agentPlus.artifactReview";

  private readonly createStore: (artifactPath: string) => ArtifactStoreController;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly conversationService?: ConversationArtifactProviderController,
    createStore?: (artifactPath: string) => ArtifactStoreController,
    private readonly rootOptions: GlobalArtifactsRootOptions = {},
  ) {
    this.createStore =
      createStore
      ?? ((artifactPath) =>
        new ArtifactStore(
          artifactPath,
          this.rootOptions,
          () => (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath),
        ));
  }

  async resolveCustomTextEditor(document: vscode.TextDocument, panel: vscode.WebviewPanel): Promise<void> {
    const store = this.createStore(document.uri.fsPath);
    let sending = false;
    let savingToSource = false;
    let disposed = false;
    let conversationRefreshSeq = 0;
    let watchedSourcePath: string | undefined;
    let linkedFileWatcher: vscode.FileSystemWatcher | undefined;

    const getWorkspaceRoots = (): string[] =>
      (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);

    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "dist", "webview")],
    };
    panel.webview.html = this.html(panel.webview);

    const post = (message: ExtensionToWebviewMessage): Thenable<boolean> => panel.webview.postMessage(message);
    let lastLoadedState: ReviewState | undefined;

    const syncLinkedFileWatcher = (nextSourcePath: string | undefined): void => {
      if (nextSourcePath === watchedSourcePath) return;
      linkedFileWatcher?.dispose();
      linkedFileWatcher = undefined;
      watchedSourcePath = nextSourcePath;
      if (!disposed && nextSourcePath) {
        linkedFileWatcher = vscode.workspace.createFileSystemWatcher(
          new vscode.RelativePattern(path.dirname(nextSourcePath), path.basename(nextSourcePath)),
        );
        linkedFileWatcher.onDidCreate(() => void refreshSourceLink());
        linkedFileWatcher.onDidChange(() => void refreshSourceLink());
        linkedFileWatcher.onDidDelete(() => void refreshSourceLink());
      }
    };

    const refreshSourceLink = async (): Promise<void> => {
      if (disposed || !lastLoadedState) return;
      try {
        const nextSourceLink = await resolveArtifactSourceLinkState(
          store.artifactDirectory,
          computeSourceSha256(lastLoadedState.markdown),
          {
            rootOptions: this.rootOptions,
            workspaceRoots: getWorkspaceRoots(),
          },
        );
        if (disposed) return;
        if (nextSourceLink) {
          lastLoadedState.sourceLink = nextSourceLink;
        } else {
          delete lastLoadedState.sourceLink;
        }
        syncLinkedFileWatcher(nextSourceLink?.sourcePath);
        await post({
          type: "artifactSourceLinkPatch",
          artifactId: store.artifactId,
          sourceLink: nextSourceLink ?? null,
        });
      } catch (err) {
        if (disposed) return;
        console.warn(`[ArtifactReviewProvider] Failed to refresh source link for ${store.artifactId}:`, err);
      }
    };

    const refresh = async (): Promise<void> => {
      if (disposed) return;
      try {
        const state = await store.load();
        lastLoadedState = state;
        if (disposed) return;
        syncLinkedFileWatcher(state.sourceLink?.sourcePath);
        await post({ type: "state", state });
      } catch (error) {
        if (disposed) return;
        try {
          await fs.access(store.artifactDirectory);
        } catch (accessErr: any) {
          if (accessErr && (accessErr.code === "ENOENT" || accessErr.code === "ENOTDIR")) {
            await post({ type: "artifactDeleted", artifactId: store.artifactId });
            return;
          }
        }
        await post({ type: "error", message: error instanceof Error ? error.message : String(error) });
      }
    };

    const refreshSessions = async (): Promise<void> => {
      if (disposed) return;
      const seq = ++conversationRefreshSeq;
      try {
        const support = await resolveWorkSessionSupport(this.rootOptions, this.context);
        if (!support.supported || !this.conversationService) {
          if (disposed || seq !== conversationRefreshSeq) return;
          await post({
            type: "artifactSessionsState",
            supported: false,
            sessions: [],
          });
          return;
        }

        const sessions = await this.conversationService.getArtifactSessions(store.artifactId);
        if (disposed || seq !== conversationRefreshSeq) return;
        await post({
          type: "artifactSessionsState",
          supported: true,
          sessions,
        });
      } catch {
        if (disposed || seq !== conversationRefreshSeq) return;
        await post({
          type: "artifactSessionsState",
          supported: false,
          sessions: [],
        });
      }
    };

    const messageSubscription = panel.webview.onDidReceiveMessage(async (rawMessage: unknown) => {
      try {
        const message = webviewToExtensionMessageSchema.parse(rawMessage);
        switch (message.type) {
          case "ready":
            await refresh();
            void refreshSessions();
            return;
          case "openConversationArtifact":
            return;
          case "addComment":
            await store.addComment(message);
            await refresh();
            return;
          case "removeComment":
            await store.removeComment(message.commentId);
            await refresh();
            return;
          case "restoreArtifact": {
            try {
              const updated = await patchArtifactUiState(store.artifactId, { archivedAt: null }, this.rootOptions);
              (this.conversationService as any)?.scheduleChangeNotification?.([{ kind: "artifactUiState", artifactId: store.artifactId }]);
              await post({
                type: "artifactUiStatePatch",
                artifactId: store.artifactId,
                uiState: {
                  pinned: Boolean(updated.pinned),
                  ...(updated.archivedAt ? { archivedAt: updated.archivedAt } : {}),
                },
              });
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              void vscode.window.showErrorMessage(`Failed to restore artifact: ${message}`);
              await post({ type: "error", message: `Failed to restore artifact: ${message}` });
            }
            return;
          }
          case "renameArtifact": {
            try {
              const result = await promptRenameArtifact(store as ArtifactStore, lastLoadedState?.artifact.title);
              if (result) {
                if (lastLoadedState) {
                  lastLoadedState.artifact.title = result.title;
                  lastLoadedState.artifact.kind = result.kind;
                }
                await post({
                  type: "artifactMetadataPatch",
                  artifactId: store.artifactId,
                  title: result.title,
                  kind: result.kind,
                });
                (this.conversationService as any)?.scheduleChangeNotification?.([{ kind: "artifact", artifactId: store.artifactId }]);
              }
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              void vscode.window.showErrorMessage(`Failed to rename artifact: ${message}`);
            }
            return;
          }
          case "changeArtifactType": {
            try {
              const result = await promptChangeArtifactType(
                store as ArtifactStore,
                this.rootOptions,
                lastLoadedState?.artifact.kind,
              );
              if (result) {
                if (lastLoadedState) {
                  lastLoadedState.artifact.title = result.title;
                  lastLoadedState.artifact.kind = result.kind;
                }
                await post({
                  type: "artifactMetadataPatch",
                  artifactId: store.artifactId,
                  title: result.title,
                  kind: result.kind,
                });
                (this.conversationService as any)?.scheduleChangeNotification?.([{ kind: "artifact", artifactId: store.artifactId }]);
              }
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              void vscode.window.showErrorMessage(`Failed to change artifact type: ${message}`);
            }
            return;
          }
          case "copyArtifactConnectPrompt": {
            const prompt = buildArtifactConnectPrompt(store.artifactDirectory);
            await vscode.env.clipboard.writeText(prompt);
            await post({ type: "artifactConnectPromptCopied" });
            return;
          }
          case "startWorkSession": {
            const support = await resolveWorkSessionSupport(this.rootOptions, this.context);
            if (
              !support.supported
              || !this.conversationService?.createSession
              || !this.conversationService?.registerArtifactInSession
            ) {
              void vscode.window.showInformationMessage("Sessions require MCP server version 12 or higher.");
              return;
            }

            const artifactFilePath = store.artifactPath ?? document.uri.fsPath;
            let targetTitle = store.artifactId;
            try {
              const target = await validateArtifactReviewTarget(artifactFilePath, this.rootOptions);
              targetTitle = target.manifest.title;
            } catch {
              void vscode.window.showErrorMessage(
                `Artifact "${store.artifactId}" is no longer valid or has been removed.`,
              );
              return;
            }

            const rawTitle = await vscode.window.showInputBox({
              title: "Start a work session",
              prompt: "Enter a name for the new work session",
              placeHolder: "Work session name",
              value: targetTitle,
              validateInput: (value) => {
                const parsed = conversationNameSchema.safeParse(value?.trim());
                if (!parsed.success) {
                  return "Work session name must be between 1 and 200 characters.";
                }
                return undefined;
              },
            });

            if (rawTitle === undefined) {
              return;
            }

            const title = rawTitle.trim();
            const parsedTitle = conversationNameSchema.safeParse(title);
            if (!parsedTitle.success) {
              void vscode.window.showErrorMessage("Work session name must be between 1 and 200 characters.");
              return;
            }

            let session: WorkSession;
            try {
              session = await this.conversationService.createSession({ title: parsedTitle.data });
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              void vscode.window.showErrorMessage(`Failed to create work session: ${message}`);
              return;
            }

            try {
              await this.conversationService.registerArtifactInSession(session.sessionId, store.artifactId);
            } catch (error) {
              await removeConversation(session.sessionId, this.rootOptions).catch(() => undefined);
              const message = error instanceof Error ? error.message : String(error);
              void vscode.window.showErrorMessage(`Failed to register artifact in session: ${message}`);
              return;
            }

            void refreshSessions();

            let openSucceeded = false;
            try {
              await vscode.commands.executeCommand("agentPlus.openWorkSession", session.sessionId);
              openSucceeded = true;
            } catch {
              openSucceeded = false;
            }

            let copySucceeded = false;
            try {
              const prompt = buildSessionConnectPrompt({ sessionId: session.sessionId, title: parsedTitle.data });
              await vscode.env.clipboard.writeText(prompt);
              copySucceeded = true;
            } catch {
              copySucceeded = false;
            }

            if (openSucceeded && copySucceeded) {
              void vscode.window.showInformationMessage(
                "Work session created. Connect prompt copied. Paste it into your AI chat to connect.",
              );
            } else if (openSucceeded && !copySucceeded) {
              void vscode.window.showWarningMessage(
                "Work session created, but the Connect prompt could not be copied. Open the session and use Connect to try again.",
              );
            } else if (!openSucceeded && copySucceeded) {
              void vscode.window.showWarningMessage(
                "Work session created and Connect prompt copied, but the session could not be opened. Paste the prompt into your AI chat to connect.",
              );
            } else {
              void vscode.window.showErrorMessage(
                "Work session created, but it could not be opened and the Connect prompt could not be copied. Open it from Sessions to continue.",
              );
            }
            return;
          }
          case "openArtifactSessions": {
            const support = await resolveWorkSessionSupport(this.rootOptions, this.context);
            if (!support.supported || !this.conversationService) {
              void vscode.window.showInformationMessage("Sessions require MCP server version 12 or higher.");
              return;
            }

            const sessions = await this.conversationService.getArtifactSessions(store.artifactId);
            if (sessions.length === 0) {
              void vscode.window.showInformationMessage("This artifact does not belong to any session.");
              return;
            }

            if (sessions.length === 1) {
              const target = sessions[0]!;
              if (target.version === 2) {
                await vscode.commands.executeCommand("agentPlus.openWorkSession", target.sessionId);
              } else {
                const choice = await vscode.window.showInformationMessage(
                  `This artifact belongs to conversation "${target.title}". Do you want to migrate it to Session v2 to open?`,
                  "Migrate",
                  "Cancel",
                );
                if (choice === "Migrate") {
                  await runSingleMigration({
                    sessionId: target.sessionId,
                    rootOptions: this.rootOptions,
                    openWorkSession: async (id) => {
                      await vscode.commands.executeCommand("agentPlus.openWorkSession", id);
                    },
                    showErrorMessage: (msg) => vscode.window.showErrorMessage(msg),
                    onDidMigrate: () => {
                      void refreshSessions();
                    },
                  });
                }
              }
              return;
            }

            // Multiple sessions: show QuickPick
            const items = sessions.map((s) => ({
              label: s.title,
              description: s.version === 2 ? `Session · ${s.typeLabel ?? "conversation"}` : "Legacy conversation · Migration required",
              target: s,
            }));

            const selected = await vscode.window.showQuickPick(items, {
              title: "Select Artifact Session to Open",
            });

            if (!selected) return;

            if (selected.target.version === 2) {
              await vscode.commands.executeCommand("agentPlus.openWorkSession", selected.target.sessionId);
            } else {
              const choice = await vscode.window.showInformationMessage(
                `Migrate conversation "${selected.target.title}" to Session v2 to open?`,
                "Migrate",
                "Cancel",
              );
              if (choice === "Migrate") {
                await runSingleMigration({
                  sessionId: selected.target.sessionId,
                  rootOptions: this.rootOptions,
                  openWorkSession: async (id) => {
                    await vscode.commands.executeCommand("agentPlus.openWorkSession", id);
                  },
                  showErrorMessage: (msg) => vscode.window.showErrorMessage(msg),
                  onDidMigrate: () => {
                    void refreshSessions();
                  },
                });
              }
            }
            return;
          }
          case "migrateSelectedConversation": {
            const support = await resolveWorkSessionSupport(this.rootOptions, this.context);
            if (!support.supported || !this.conversationService) {
              void vscode.window.showInformationMessage("Sessions require MCP server version 12 or higher.");
              return;
            }

            const sessions = await this.conversationService.getArtifactSessions(store.artifactId);
            const targetCandidate = sessions.find((s) => s.sessionId === message.sessionId);
            if (!targetCandidate || targetCandidate.version !== 1) {
              void vscode.window.showErrorMessage(
                `Conversation "${message.sessionId}" is no longer in a state requiring migration.`,
              );
              void refreshSessions();
              return;
            }

            await runSingleMigration({
              sessionId: message.sessionId,
              rootOptions: this.rootOptions,
              openWorkSession: async (id) => {
                await vscode.commands.executeCommand("agentPlus.openWorkSession", id);
              },
              showErrorMessage: (msg) => vscode.window.showErrorMessage(msg),
              onDidMigrate: () => {
                void refreshSessions();
              },
            });
            return;
          }
          case "openLocalFile": {
            const filePath = /^file:/i.test(message.url)
              ? fileURLToPath(message.url)
              : decodeURIComponent(message.url);
            const uri = vscode.Uri.file(filePath);
            if (!(await fs.stat(uri.fsPath)).isFile()) {
              throw new Error("Only local files can be opened in the editor.");
            }
            await vscode.window.showTextDocument(uri, { preview: false });
            return;
          }
          case "openExternal": {
            const uri = vscode.Uri.parse(message.url, true);
            if (!new Set(["http", "https", "mailto"]).has(uri.scheme.toLowerCase())) {
              throw new Error("This link protocol is not allowed in Artifact Review.");
            }
            await vscode.env.openExternal(uri);
            return;
          }
          case "saveArtifactToSource": {
            if (savingToSource) return;
            savingToSource = true;
            try {
              const currentState = await store.load();
              lastLoadedState = currentState;
              if (currentState.lifecycle.readOnly || currentState.uiState?.archivedAt) {
                await post({
                  type: "saveSourceResult",
                  status: "error",
                  message: "Archived or read-only artifacts cannot be saved.",
                });
                return;
              }

              const workspaceRoots = getWorkspaceRoots();
              const artifactSha256 = computeSourceSha256(currentState.markdown);

              const persistAndNotify = async (
                targetPath: string,
                mode: "saved" | "synced",
                customMessage?: string,
              ): Promise<void> => {
                const writtenPath = await writeArtifactMarkdownToSourceFile(
                  targetPath,
                  currentState.markdown,
                  this.rootOptions,
                );
                const record = await writeArtifactSourceRecord(
                  store.artifactDirectory,
                  {
                    sourcePath: writtenPath,
                    lastSyncedSha256: artifactSha256,
                    updatedAt: new Date().toISOString(),
                  },
                  this.rootOptions,
                );
                const nextSourceLink: ArtifactSourceLinkState = {
                  sourcePath: record.sourcePath,
                  displayPath: formatSourceDisplayPath(record.sourcePath, workspaceRoots),
                  status: "synced",
                  updatedAt: record.updatedAt,
                };
                if (lastLoadedState) {
                  lastLoadedState.sourceLink = nextSourceLink;
                }
                syncLinkedFileWatcher(record.sourcePath);
                await post({
                  type: "saveSourceResult",
                  status: mode,
                  message:
                    customMessage
                    ?? (mode === "saved"
                      ? `Saved and linked to ${nextSourceLink.displayPath}.`
                      : `Synced to ${nextSourceLink.displayPath}.`),
                  sourceLink: nextSourceLink,
                });
              };

              const runSaveAsDialog = async (defaultHintPath?: string): Promise<void> => {
                const defaultDir = workspaceRoots[0] ?? this.rootOptions.userHome ?? os.homedir();
                const defaultFilename = `${sanitizeFilenamePart(currentState.artifact.title, store.artifactId)}.md`;
                const defaultUri = defaultHintPath
                  ? vscode.Uri.file(defaultHintPath)
                  : vscode.Uri.file(path.join(defaultDir, defaultFilename));
                const selectedUri = await vscode.window.showSaveDialog({
                  defaultUri,
                  filters: { Markdown: ["md"], "All Files": ["*"] },
                  saveLabel: "Save & Link",
                  title: "Save artifact Markdown to file",
                });
                if (!selectedUri) {
                  await post({ type: "saveSourceResult", status: "cancelled" });
                  return;
                }
                await persistAndNotify(selectedUri.fsPath, "saved");
              };

              let record;
              try {
                record = await readArtifactSourceRecord(store.artifactDirectory, this.rootOptions);
              } catch (readErr) {
                const detail = readErr instanceof Error ? readErr.message : String(readErr);
                const choice = await vscode.window.showWarningMessage(
                  `Linked source metadata is unreadable (${detail}). Choose a file to save and link.`,
                  { modal: true },
                  "Save As…",
                );
                if (choice === "Save As…") {
                  await runSaveAsDialog();
                } else {
                  await post({ type: "saveSourceResult", status: "cancelled" });
                }
                return;
              }

              if (!record) {
                await runSaveAsDialog();
                return;
              }

              const displayPath = formatSourceDisplayPath(record.sourcePath, workspaceRoots);
              try {
                await assertSafeArtifactSourceTargetPath(record.sourcePath, this.rootOptions);
              } catch (safetyErr) {
                const detail = safetyErr instanceof Error ? safetyErr.message : String(safetyErr);
                const choice = await vscode.window.showWarningMessage(
                  `Linked path "${displayPath}" is unsafe or invalid (${detail}). Choose another file.`,
                  { modal: true },
                  "Save As…",
                );
                if (choice === "Save As…") {
                  await runSaveAsDialog();
                } else {
                  await post({ type: "saveSourceResult", status: "cancelled" });
                }
                return;
              }

              let diskStat: Stats | undefined;
              try {
                diskStat = await fs.lstat(record.sourcePath);
              } catch (statErr: any) {
                if (!statErr || statErr.code !== "ENOENT") {
                  throw statErr;
                }
              }

              if (!diskStat) {
                let parentExists = false;
                try {
                  const parentStat = await fs.stat(path.dirname(record.sourcePath));
                  parentExists = parentStat.isDirectory();
                } catch {
                  parentExists = false;
                }

                if (parentExists) {
                  const choice = await vscode.window.showWarningMessage(
                    `Linked file "${displayPath}" does not exist on disk.`,
                    { modal: true },
                    "Recreate file",
                    "Save As…",
                  );
                  if (choice === "Recreate file") {
                    await persistAndNotify(
                      record.sourcePath,
                      "synced",
                      `Recreated and synced ${displayPath}.`,
                    );
                  } else if (choice === "Save As…") {
                    await runSaveAsDialog(record.sourcePath);
                  } else {
                    await post({ type: "saveSourceResult", status: "cancelled" });
                  }
                } else {
                  const choice = await vscode.window.showWarningMessage(
                    `The folder for linked file "${displayPath}" no longer exists.`,
                    { modal: true },
                    "Save As…",
                  );
                  if (choice === "Save As…") {
                    await runSaveAsDialog();
                  } else {
                    await post({ type: "saveSourceResult", status: "cancelled" });
                  }
                }
                return;
              }

              if (diskStat.isSymbolicLink() || !diskStat.isFile()) {
                const choice = await vscode.window.showWarningMessage(
                  `Linked target "${displayPath}" is not a regular file.`,
                  { modal: true },
                  "Save As…",
                );
                if (choice === "Save As…") {
                  await runSaveAsDialog();
                } else {
                  await post({ type: "saveSourceResult", status: "cancelled" });
                }
                return;
              }

              const diskText = await fs.readFile(record.sourcePath, "utf8");
              const diskSha256 = computeSourceSha256(diskText);
              const hasExternalConflict =
                diskSha256 !== record.lastSyncedSha256 && diskSha256 !== artifactSha256;

              if (hasExternalConflict) {
                const choice = await vscode.window.showWarningMessage(
                  `"${displayPath}" changed on disk since the last sync. Overwriting will replace external changes.`,
                  { modal: true },
                  "Open Diff",
                  "Overwrite",
                  "Save As…",
                );
                if (choice === "Open Diff") {
                  const artifactFileUri = vscode.Uri.file(store.artifactPath ?? document.uri.fsPath);
                  const sourceFileUri = vscode.Uri.file(record.sourcePath);
                  await vscode.commands.executeCommand(
                    "vscode.diff",
                    artifactFileUri,
                    sourceFileUri,
                    `Sync Conflict: ${currentState.artifact.title} ↔ ${path.basename(record.sourcePath)}`,
                  );
                  await post({
                    type: "saveSourceResult",
                    status: "diff-opened",
                    message: `Opened diff with ${displayPath}.`,
                  });
                  return;
                }
                if (choice === "Save As…") {
                  await runSaveAsDialog(record.sourcePath);
                  return;
                }
                if (choice !== "Overwrite") {
                  await post({ type: "saveSourceResult", status: "cancelled" });
                  return;
                }
              }

              await persistAndNotify(record.sourcePath, "synced");
            } catch (error) {
              const messageText = error instanceof Error ? error.message : String(error);
              await post({ type: "saveSourceResult", status: "error", message: messageText });
              void vscode.window.showErrorMessage(`Failed to save artifact to file: ${messageText}`);
            } finally {
              savingToSource = false;
            }
            return;
          }
          case "submitReview":
            if (sending) return;
            sending = true;
            await post({
              type: "sendState",
              status: "submitting",
              message: "Returning this decision to the waiting AI turn…",
            });
            try {
              await store.submitReview(message.decision);
              await refresh();
              const text =
                message.decision === "revise"
                  ? "Review comments returned to the waiting AI turn."
                  : message.decision === "save"
                    ? undefined
                    : "Artifact approved. Return to the AI chat to continue.";
              await post({
                type: "sendState",
                status: "submitted",
                ...(text ? { message: text } : {}),
              });
            } catch (error) {
              await post({
                type: "sendState",
                status: "error",
                message: error instanceof Error ? error.message : String(error),
              });
            } finally {
              sending = false;
            }
            return;
        }
      } catch (error) {
        await post({ type: "error", message: error instanceof Error ? error.message : String(error) });
      }
    });

    const documentSubscription = vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document.uri.toString() === document.uri.toString()) void refresh();
    });
    const fileWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(
        store.artifactDirectory,
        "{artifact.json,artifact.md,comments.json,review-submission.json}",
      ),
    );
    const handleFileChange = async (uri: vscode.Uri) => {
      if (disposed) return;
      if (uri.fsPath.endsWith("artifact.json") && lastLoadedState) {
        try {
          const raw = await fs.readFile(uri.fsPath, "utf8");
          const manifest = parseArtifactManifest(JSON.parse(raw));
          if (
            manifest.artifactId === lastLoadedState.artifact.artifactId &&
            manifest.reviewRound === lastLoadedState.artifact.reviewRound &&
            manifest.createdAt === lastLoadedState.artifact.createdAt &&
            manifest.reviewSessionId === lastLoadedState.artifact.reviewSessionId
          ) {
            lastLoadedState.artifact.title = manifest.title;
            lastLoadedState.artifact.kind = manifest.kind;
            await post({
              type: "artifactMetadataPatch",
              artifactId: store.artifactId,
              title: manifest.title,
              kind: manifest.kind,
            });
            return;
          }
        } catch {
          // Fall through to full refresh
        }
      }
      void refresh();
    };
    fileWatcher.onDidCreate(() => void refresh());
    fileWatcher.onDidChange((uri) => void handleFileChange(uri));
    fileWatcher.onDidDelete(() => void refresh());

    const uiStateWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(store.artifactDirectory, ARTIFACT_UI_STATE_FILE),
    );
    const handleUiStateChange = async () => {
      if (disposed) return;
      try {
        const uiState = await getArtifactUiState(store.artifactId, this.rootOptions);
        if (disposed) return;
        await post({
          type: "artifactUiStatePatch",
          artifactId: store.artifactId,
          uiState: {
            pinned: Boolean(uiState.pinned),
            ...(uiState.archivedAt ? { archivedAt: uiState.archivedAt } : {}),
          },
        });
      } catch (error) {
        if (disposed) return;
        console.warn(`[ArtifactReviewProvider] Failed to read UI state for ${store.artifactId}:`, error);
      }
    };
    uiStateWatcher.onDidCreate(() => void handleUiStateChange());
    uiStateWatcher.onDidChange(() => void handleUiStateChange());
    uiStateWatcher.onDidDelete(() => void handleUiStateChange());

    const sourceMetaWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(store.artifactDirectory, ARTIFACT_SOURCE_FILE),
    );
    sourceMetaWatcher.onDidCreate(() => void refreshSourceLink());
    sourceMetaWatcher.onDidChange(() => void refreshSourceLink());
    sourceMetaWatcher.onDidDelete(() => void refreshSourceLink());

    const conversationSubscription = this.conversationService?.onDidChange((changes) => {
      if (!changes || changes.length === 0) {
        void refreshSessions();
        return;
      }
      const relevant = changes.some((c) => {
        if (c.kind === "types" || c.kind === "support") return true;
        if (c.kind === "membership" && c.artifactId === store.artifactId) return true;
        if (c.kind === "metadata") return true;
        return false;
      });
      if (relevant) {
        void refreshSessions();
      }
      const hasUiState = changes.some(
        (c) => c.kind === "artifactUiState" && c.artifactId === store.artifactId,
      );
      if (hasUiState) {
        void handleUiStateChange();
      }
      const hasArtifact = changes.some(
        (c) => c.kind === "artifact" && c.artifactId === store.artifactId,
      );
      if (hasArtifact) {
        void refresh();
      }
    });

    panel.onDidDispose(() => {
      disposed = true;
      messageSubscription.dispose();
      documentSubscription.dispose();
      fileWatcher.dispose();
      uiStateWatcher.dispose();
      sourceMetaWatcher.dispose();
      linkedFileWatcher?.dispose();
      conversationSubscription?.dispose();
    });
  }

  private html(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "dist", "webview", "review.js"),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "dist", "webview", "review.css"),
    );
    const shikiUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "dist", "webview", "shiki.js"),
    );
    const mermaidUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "dist", "webview", "mermaid.js"),
    );
    const token = nonce();
    return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src ${webview.cspSource} 'nonce-${token}'; script-src 'nonce-${token}';" />
    <link rel="stylesheet" href="${styleUri}" />
    <title>Artifact Review</title>
  </head>
  <body>
    <div id="root" data-app="review" data-style-nonce="${token}" data-shiki-uri="${shikiUri}" data-mermaid-uri="${mermaidUri}"></div>
    <script nonce="${token}" src="${scriptUri}"></script>
  </body>
</html>`;
  }
}
