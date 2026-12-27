import { chmod, lstat, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ARTIFACT_SOURCE_FILE,
  artifactCollectionRoot,
  artifactDirectory,
  artifactSourcePath,
} from "../src/shared/artifact-files";
import {
  assertSafeArtifactSourceTargetPath,
  computeSourceSha256,
  formatSourceDisplayPath,
  readArtifactSourceRecord,
  resolveArtifactSourceLinkState,
  writeArtifactMarkdownToSourceFile,
  writeArtifactSourceRecord,
} from "../src/shared/artifact-source";
import { ensureSafeGlobalArtifactsRoot } from "../src/shared/artifact-validation";

const tempRoots: string[] = [];

async function makeTempHome(): Promise<{ userHome: string; workspace: string; artifactDir: string }> {
  const base = await mkdtemp(path.join(os.tmpdir(), "ai-artifacts-source-test-"));
  tempRoots.push(base);
  const userHome = path.join(base, "home");
  const workspace = path.join(base, "workspace");
  await mkdir(userHome, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await ensureSafeGlobalArtifactsRoot({ userHome });
  const artifactId = "artifact-source-001";
  const artifactDir = artifactDirectory(artifactId, { userHome });
  await mkdir(artifactDir, { recursive: true });
  return { userHome, workspace, artifactDir };
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("artifact-source sidecar and sync safety", () => {
  it("validates safe source paths and rejects relative paths, directories, symlinks, and ~/.ai-artifacts targets", async () => {
    const { userHome, workspace, artifactDir } = await makeTempHome();
    const regularFile = path.join(workspace, "docs", "guide.md");
    await mkdir(path.dirname(regularFile), { recursive: true });
    await writeFile(regularFile, "# Guide\n", "utf8");

    expect(await assertSafeArtifactSourceTargetPath(regularFile, { userHome })).toBe(path.resolve(regularFile));
    const missingInWorkspace = path.join(workspace, "docs", "new-spec.md");
    expect(await assertSafeArtifactSourceTargetPath(missingInWorkspace, { userHome })).toBe(
      path.resolve(missingInWorkspace),
    );

    await expect(assertSafeArtifactSourceTargetPath("relative/guide.md", { userHome })).rejects.toThrow(
      "UNSAFE_SOURCE_PATH",
    );
    await expect(assertSafeArtifactSourceTargetPath("", { userHome })).rejects.toThrow("UNSAFE_SOURCE_PATH");
    await expect(assertSafeArtifactSourceTargetPath(workspace, { userHome })).rejects.toThrow("UNSAFE_SOURCE_PATH");

    const insideArtifact = path.join(artifactDir, "artifact.md");
    await writeFile(insideArtifact, "# Inside\n", "utf8");
    await expect(assertSafeArtifactSourceTargetPath(insideArtifact, { userHome })).rejects.toThrow(
      "UNSAFE_SOURCE_PATH",
    );
    await expect(
      assertSafeArtifactSourceTargetPath(path.join(artifactCollectionRoot({ userHome }), "future.md"), { userHome }),
    ).rejects.toThrow("UNSAFE_SOURCE_PATH");

    const symlinkTarget = path.join(workspace, "docs", "link.md");
    await symlink(regularFile, symlinkTarget);
    await expect(assertSafeArtifactSourceTargetPath(symlinkTarget, { userHome })).rejects.toThrow(
      "UNSAFE_SOURCE_PATH",
    );

    const symlinkDir = path.join(workspace, "sneaky-dir");
    await symlink(artifactDir, symlinkDir, process.platform === "win32" ? "junction" : "dir");
    await expect(
      assertSafeArtifactSourceTargetPath(path.join(symlinkDir, "escaped.md"), { userHome }),
    ).rejects.toThrow("UNSAFE_SOURCE_PATH");
  });

  it("writes and reads artifact-source.json atomically and enforces owner-only permissions on POSIX", async () => {
    const { userHome, workspace, artifactDir } = await makeTempHome();
    expect(await readArtifactSourceRecord(artifactDir, { userHome })).toBeUndefined();

    const targetFile = path.join(workspace, "plan.md");
    const content = "# Plan\n";
    await writeFile(targetFile, content, "utf8");
    const sha = computeSourceSha256(content);

    const written = await writeArtifactSourceRecord(
      artifactDir,
      { sourcePath: targetFile, lastSyncedSha256: sha },
      { userHome },
    );
    expect(written.schemaVersion).toBe(1);
    expect(written.sourcePath).toBe(path.resolve(targetFile));
    expect(written.lastSyncedSha256).toBe(sha);

    const readBack = await readArtifactSourceRecord(artifactDir, { userHome });
    expect(readBack).toEqual(written);

    const sidecarPath = artifactSourcePath("artifact-source-001", { userHome });
    expect(path.basename(sidecarPath)).toBe(ARTIFACT_SOURCE_FILE);
    if (process.platform !== "win32") {
      const stat = await lstat(sidecarPath);
      expect(stat.mode & 0o777).toBe(0o600);
    }

    // Reject symlinked artifact-source.json
    await rm(sidecarPath);
    await symlink(targetFile, sidecarPath);
    await expect(readArtifactSourceRecord(artifactDir, { userHome })).rejects.toThrow("UNSAFE_ARTIFACT_PATH");
  });

  it("writes artifact Markdown safely to repo target preserving POSIX mode and rejecting symlinks or missing parents", async () => {
    const { userHome, workspace } = await makeTempHome();
    const targetFile = path.join(workspace, "README.md");

    const newWritten = await writeArtifactMarkdownToSourceFile(targetFile, "# First\n", { userHome });
    expect(newWritten).toBe(path.resolve(targetFile));
    expect(await readFile(targetFile, "utf8")).toBe("# First\n");

    if (process.platform !== "win32") {
      await chmod(targetFile, 0o644);
    }
    await writeArtifactMarkdownToSourceFile(targetFile, "# Updated\n", { userHome });
    expect(await readFile(targetFile, "utf8")).toBe("# Updated\n");
    if (process.platform !== "win32") {
      expect((await lstat(targetFile)).mode & 0o777).toBe(0o644);
    }

    const symlinkTarget = path.join(workspace, "alias.md");
    await symlink(targetFile, symlinkTarget);
    await expect(writeArtifactMarkdownToSourceFile(symlinkTarget, "# Hijack\n", { userHome })).rejects.toThrow(
      "UNSAFE_SOURCE_PATH",
    );

    const missingParentTarget = path.join(workspace, "no-such-dir", "doc.md");
    await expect(writeArtifactMarkdownToSourceFile(missingParentTarget, "# Missing\n", { userHome })).rejects.toThrow(
      "SOURCE_PARENT_UNAVAILABLE",
    );
  });

  it("resolves live synced, dirty, external conflict, missing, and unreadable states with workspace-relative displayPath", async () => {
    const { userHome, workspace, artifactDir } = await makeTempHome();
    const docPath = path.join(workspace, "docs", "ARCHITECTURE.md");
    await mkdir(path.dirname(docPath), { recursive: true });
    const v1 = "# Architecture v1\n";
    await writeFile(docPath, v1, "utf8");
    const v1Sha = computeSourceSha256(v1);

    // 1. Unlinked
    expect(
      await resolveArtifactSourceLinkState(artifactDir, v1Sha, {
        rootOptions: { userHome },
        workspaceRoots: [workspace],
      }),
    ).toBeUndefined();

    await writeArtifactSourceRecord(artifactDir, { sourcePath: docPath, lastSyncedSha256: v1Sha }, { userHome });

    // 2. Synced
    const synced = await resolveArtifactSourceLinkState(artifactDir, v1Sha, {
      rootOptions: { userHome },
      workspaceRoots: [workspace],
    });
    expect(synced).toMatchObject({
      sourcePath: path.resolve(docPath),
      displayPath: "docs/ARCHITECTURE.md",
      status: "synced",
    });

    // 3. Dirty (artifact changed, disk matches baseline)
    const v2ArtifactSha = computeSourceSha256("# Architecture v2\n");
    const dirtyNoConflict = await resolveArtifactSourceLinkState(artifactDir, v2ArtifactSha, {
      rootOptions: { userHome },
      workspaceRoots: [workspace],
    });
    expect(dirtyNoConflict).toMatchObject({
      displayPath: "docs/ARCHITECTURE.md",
      status: "dirty",
      hasExternalConflict: false,
    });

    // 4. Dirty with external conflict (disk modified outside)
    await writeFile(docPath, "# Architecture edited on disk\n", "utf8");
    const dirtyConflict = await resolveArtifactSourceLinkState(artifactDir, v2ArtifactSha, {
      rootOptions: { userHome },
      workspaceRoots: [workspace],
    });
    expect(dirtyConflict).toMatchObject({
      status: "dirty",
      hasExternalConflict: true,
    });

    // 5. Missing target
    await rm(docPath);
    const missing = await resolveArtifactSourceLinkState(artifactDir, v2ArtifactSha, {
      rootOptions: { userHome },
      workspaceRoots: [workspace],
    });
    expect(missing).toMatchObject({
      status: "missing",
      displayPath: "docs/ARCHITECTURE.md",
    });

    // 6. Unreadable (replaced with symlink)
    const other = path.join(workspace, "other.md");
    await writeFile(other, "# Other\n", "utf8");
    await symlink(other, docPath);
    const unreadable = await resolveArtifactSourceLinkState(artifactDir, v2ArtifactSha, {
      rootOptions: { userHome },
      workspaceRoots: [workspace],
    });
    expect(unreadable).toMatchObject({
      status: "unreadable",
    });

    // Multi-root display formatting
    expect(formatSourceDisplayPath(other, [workspace, path.join(path.dirname(workspace), "ws2")])).toBe(
      "workspace/other.md",
    );
  });
});
