import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFreshWorkspaceSnapshots } from "../src/shared/workspace-registry";

type MockUri = {
  scheme: string;
  fsPath: string;
  toString(): string;
};

type MockWorkspaceFolder = {
  uri: MockUri;
  name: string;
  index: number;
};

function fileUri(fsPath: string): MockUri {
  return {
    scheme: "file",
    fsPath,
    toString: () => `file://${fsPath}`,
  };
}

function customUri(scheme: string, authorityAndPath: string): MockUri {
  return {
    scheme,
    fsPath: authorityAndPath,
    toString: () => `${scheme}://${authorityAndPath}`,
  };
}

const mockVscodeState = vi.hoisted(() => ({
  workspaceFolders: [] as MockWorkspaceFolder[],
  workspaceFile: undefined as MockUri | undefined,
  activeTextEditor: undefined as { document: { uri: MockUri } } | undefined,
  focused: true,
  getWorkspaceFolder: (_uri: MockUri): MockWorkspaceFolder | undefined => undefined,
}));

vi.mock("vscode", () => ({
  workspace: {
    get workspaceFolders() {
      return mockVscodeState.workspaceFolders;
    },
    get workspaceFile() {
      return mockVscodeState.workspaceFile;
    },
    getWorkspaceFolder: (uri: MockUri) => mockVscodeState.getWorkspaceFolder(uri),
    onDidChangeWorkspaceFolders: () => ({ dispose: () => {} }),
  },
  window: {
    get activeTextEditor() {
      return mockVscodeState.activeTextEditor;
    },
    get state() {
      return { focused: mockVscodeState.focused };
    },
    onDidChangeActiveTextEditor: () => ({ dispose: () => {} }),
    onDidChangeWindowState: () => ({ dispose: () => {} }),
  },
}));

import { WorkspaceRegistryPublisher } from "../src/extension/workspace-registry-publisher";

describe("WorkspaceRegistryPublisher", () => {
  let tempRoot: string;
  let tempRegistry: string;
  let previousRegistryEnv: string | undefined;
  let activePublisher: WorkspaceRegistryPublisher | undefined;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    tempRoot = await mkdtemp(path.join(tmpdir(), "ai-artifacts-publisher-"));
    tempRegistry = path.join(tempRoot, "registry");
    await mkdir(tempRegistry, { recursive: true });
    previousRegistryEnv = process.env.CODEX_ARTIFACTS_REGISTRY_DIRECTORY;
    process.env.CODEX_ARTIFACTS_REGISTRY_DIRECTORY = tempRegistry;

    mockVscodeState.workspaceFolders = [];
    mockVscodeState.workspaceFile = undefined;
    mockVscodeState.activeTextEditor = undefined;
    mockVscodeState.focused = true;
    mockVscodeState.getWorkspaceFolder = () => undefined;

    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(async () => {
    if (activePublisher) {
      await activePublisher.refresh();
      activePublisher.dispose();
      await new Promise((resolve) => setTimeout(resolve, 25));
      activePublisher = undefined;
    }
    if (previousRegistryEnv === undefined) {
      delete process.env.CODEX_ARTIFACTS_REGISTRY_DIRECTORY;
    } else {
      process.env.CODEX_ARTIFACTS_REGISTRY_DIRECTORY = previousRegistryEnv;
    }
    warnSpy.mockRestore();
    errorSpy.mockRestore();
    await rm(tempRoot, { recursive: true, force: true });
  });

  it("publishes valid folders when a missing (ENOENT) folder precedes them in multi-root workspace", async () => {
    const missingDir = path.join(tempRoot, "missing-folder");
    const validDirA = path.join(tempRoot, "valid-a");
    const validDirB = path.join(tempRoot, "valid-b");
    await Promise.all([mkdir(validDirA), mkdir(validDirB)]);

    mockVscodeState.workspaceFolders = [
      { uri: fileUri(missingDir), name: "missing-folder", index: 0 },
      { uri: fileUri(validDirA), name: "valid-a", index: 1 },
      { uri: fileUri(validDirB), name: "valid-b", index: 2 },
    ];

    activePublisher = new WorkspaceRegistryPublisher();
    await activePublisher.refresh();

    const snapshots = await readFreshWorkspaceSnapshots(tempRegistry);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.folders).toEqual([
      { path: path.resolve(validDirA), realPath: await realpath(validDirA) },
      { path: path.resolve(validDirB), realPath: await realpath(validDirB) },
    ]);
    expect(snapshots[0]!.activeFile).toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("matches activeFile.workspaceRoot by folder URI rather than array index after skipped folders", async () => {
    const missingDir = path.join(tempRoot, "missing-first");
    const virtualFolder: MockWorkspaceFolder = {
      uri: customUri("vscode-vfs", "github/owner/repo"),
      name: "virtual",
      index: 1,
    };
    const validFirst = path.join(tempRoot, "valid-first");
    const validSecond = path.join(tempRoot, "valid-second");
    await Promise.all([mkdir(validFirst), mkdir(validSecond)]);
    const activeFilePath = path.join(validSecond, "notes.md");
    await writeFile(activeFilePath, "# Notes\n", "utf8");

    const validSecondFolder: MockWorkspaceFolder = {
      uri: fileUri(validSecond),
      name: "valid-second",
      index: 3,
    };
    mockVscodeState.workspaceFolders = [
      { uri: fileUri(missingDir), name: "missing-first", index: 0 },
      virtualFolder,
      { uri: fileUri(validFirst), name: "valid-first", index: 2 },
      validSecondFolder,
    ];
    mockVscodeState.activeTextEditor = {
      document: { uri: fileUri(activeFilePath) },
    };
    mockVscodeState.getWorkspaceFolder = () => validSecondFolder;

    activePublisher = new WorkspaceRegistryPublisher();
    await activePublisher.refresh();

    const snapshots = await readFreshWorkspaceSnapshots(tempRegistry);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.folders).toEqual([
      { path: path.resolve(validFirst), realPath: await realpath(validFirst) },
      { path: path.resolve(validSecond), realPath: await realpath(validSecond) },
    ]);
    expect(snapshots[0]!.activeFile).toEqual({
      path: activeFilePath,
      workspaceRoot: await realpath(validSecond),
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("publishes valid folders with activeFile: null when active editor is inside an unresolvable folder", async () => {
    const missingDir = path.join(tempRoot, "missing-active-root");
    const validDir = path.join(tempRoot, "healthy-root");
    await mkdir(validDir);

    const missingFolder: MockWorkspaceFolder = {
      uri: fileUri(missingDir),
      name: "missing-active-root",
      index: 0,
    };
    mockVscodeState.workspaceFolders = [
      missingFolder,
      { uri: fileUri(validDir), name: "healthy-root", index: 1 },
    ];
    mockVscodeState.activeTextEditor = {
      document: { uri: fileUri(path.join(missingDir, "gone.md")) },
    };
    mockVscodeState.getWorkspaceFolder = () => missingFolder;

    activePublisher = new WorkspaceRegistryPublisher();
    await activePublisher.refresh();

    const snapshots = await readFreshWorkspaceSnapshots(tempRegistry);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.folders).toEqual([
      { path: path.resolve(validDir), realPath: await realpath(validDir) },
    ]);
    expect(snapshots[0]!.activeFile).toBeNull();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("publishes an empty-folders schema-v2 snapshot when all workspace folders fail resolution", async () => {
    const missingDir = path.join(tempRoot, "all-missing");
    const missingFolder: MockWorkspaceFolder = {
      uri: fileUri(missingDir),
      name: "all-missing",
      index: 0,
    };
    const virtualFolder: MockWorkspaceFolder = {
      uri: customUri("vscode-vfs", "github/org/repo"),
      name: "virtual",
      index: 1,
    };

    mockVscodeState.workspaceFolders = [missingFolder, virtualFolder];
    mockVscodeState.activeTextEditor = {
      document: { uri: fileUri(path.join(missingDir, "readme.md")) },
    };
    mockVscodeState.getWorkspaceFolder = () => missingFolder;

    activePublisher = new WorkspaceRegistryPublisher();
    await activePublisher.refresh();

    const snapshots = await readFreshWorkspaceSnapshots(tempRegistry);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.schemaVersion).toBe(2);
    expect(snapshots[0]!.folders).toEqual([]);
    expect(snapshots[0]!.activeFile).toBeNull();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("publishes all canonical folders and activeFile without warnings in a healthy multi-root workspace", async () => {
    const dirA = path.join(tempRoot, "repo-a");
    const dirB = path.join(tempRoot, "repo-b");
    await Promise.all([mkdir(dirA), mkdir(dirB)]);
    const fileA = path.join(dirA, "index.ts");
    await writeFile(fileA, "export {};\n", "utf8");

    const folderA: MockWorkspaceFolder = { uri: fileUri(dirA), name: "repo-a", index: 0 };
    const folderB: MockWorkspaceFolder = { uri: fileUri(dirB), name: "repo-b", index: 1 };
    mockVscodeState.workspaceFolders = [folderA, folderB];
    mockVscodeState.activeTextEditor = { document: { uri: fileUri(fileA) } };
    mockVscodeState.getWorkspaceFolder = () => folderA;

    activePublisher = new WorkspaceRegistryPublisher();
    await activePublisher.refresh();

    const snapshots = await readFreshWorkspaceSnapshots(tempRegistry);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.folders).toEqual([
      { path: path.resolve(dirA), realPath: await realpath(dirA) },
      { path: path.resolve(dirB), realPath: await realpath(dirB) },
    ]);
    expect(snapshots[0]!.activeFile).toEqual({
      path: fileA,
      workspaceRoot: await realpath(dirA),
    });
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
