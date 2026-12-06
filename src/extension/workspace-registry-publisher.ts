import * as vscode from "vscode";
import {
  WORKSPACE_REGISTRY_HEARTBEAT_MS,
  WORKSPACE_REGISTRY_SCHEMA_VERSION,
  WORKSPACE_REGISTRY_TTL_MS,
  canonicalWorkspaceFolder,
  createWorkspaceInstanceId,
  pruneExpiredWorkspaceSnapshots,
  publishWorkspaceSnapshot,
  removeWorkspaceSnapshot,
} from "../shared/workspace-registry";

export class WorkspaceRegistryPublisher implements vscode.Disposable {
  private readonly instanceId = createWorkspaceInstanceId();
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly heartbeat: NodeJS.Timeout;
  private disposed = false;
  private publishing: Promise<void> = Promise.resolve();
  private lastPruneAt = 0;

  public get currentInstanceId(): string {
    return this.instanceId;
  }

  constructor() {
    this.subscriptions.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        void this.refresh();
      }),
      vscode.window.onDidChangeActiveTextEditor(() => {
        void this.refresh();
      }),
      vscode.window.onDidChangeWindowState(() => {
        void this.refresh();
      }),
    );
    this.heartbeat = setInterval(() => {
      void this.refresh();
    }, WORKSPACE_REGISTRY_HEARTBEAT_MS);
    this.heartbeat.unref?.();
    void pruneExpiredWorkspaceSnapshots().catch(() => {});
    void this.refresh();
  }

  refresh(): Promise<void> {
    if (this.disposed) return this.publishing;
    this.publishing = this.publishing
      .catch(() => {})
      .then(async () => {
        const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
        const settledFolders = await Promise.all(
          workspaceFolders.map(async (folder) => {
            if (folder.uri.scheme !== "file") {
              console.warn(
                `Skipping non-file workspace folder from AI Artifacts workspace registry: ${folder.uri.toString()}`,
              );
              return null;
            }
            try {
              const resolved = await canonicalWorkspaceFolder(folder.uri.fsPath);
              return { uriKey: folder.uri.toString(), resolved };
            } catch (error) {
              console.warn(
                `Skipping unresolvable workspace folder "${folder.uri.fsPath}" from AI Artifacts workspace registry:`,
                error,
              );
              return null;
            }
          }),
        );
        const folders: Array<{ path: string; realPath: string }> = [];
        const resolvedByUri = new Map<string, { path: string; realPath: string }>();
        for (const entry of settledFolders) {
          if (!entry) continue;
          folders.push(entry.resolved);
          resolvedByUri.set(entry.uriKey, entry.resolved);
        }
        const activeUri = vscode.window.activeTextEditor?.document.uri;
        const activeWorkspaceFolder =
          activeUri?.scheme === "file" ? vscode.workspace.getWorkspaceFolder(activeUri) : undefined;
        const activeRoot = activeWorkspaceFolder
          ? resolvedByUri.get(activeWorkspaceFolder.uri.toString())
          : undefined;
        const now = Date.now();
        await publishWorkspaceSnapshot({
          schemaVersion: WORKSPACE_REGISTRY_SCHEMA_VERSION,
          instanceId: this.instanceId,
          processId: process.pid,
          workspaceFile: vscode.workspace.workspaceFile?.fsPath ?? null,
          focused: vscode.window.state.focused,
          folders,
          activeFile:
            activeUri?.scheme === "file" && activeRoot
              ? { path: activeUri.fsPath, workspaceRoot: activeRoot.realPath }
              : null,
          updatedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + WORKSPACE_REGISTRY_TTL_MS).toISOString(),
        });
        if (now - this.lastPruneAt >= 60_000) {
          this.lastPruneAt = now;
          void pruneExpiredWorkspaceSnapshots().catch(() => {});
        }
      })
      .catch((error) => console.error("Publishing the AI Artifacts workspace registry failed:", error));
    return this.publishing;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearInterval(this.heartbeat);
    for (const subscription of this.subscriptions) subscription.dispose();
    void this.publishing.finally(() => removeWorkspaceSnapshot(this.instanceId).catch(() => {}));
  }
}
