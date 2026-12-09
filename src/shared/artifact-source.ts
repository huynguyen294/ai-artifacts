import { createHash, randomUUID } from "node:crypto";
import { promises as fs, type Stats } from "node:fs";
import path from "node:path";
import {
  ARTIFACT_SOURCE_FILE,
  OWNER_ONLY_FILE_MODE,
  aiArtifactsRoot,
  type GlobalArtifactsRootOptions,
} from "./artifact-files";
import {
  enforceOwnerOnlyFile,
  ensureSafeManagedArtifactFile,
} from "./artifact-validation";
import {
  ARTIFACT_SOURCE_SCHEMA_VERSION,
  MAX_MARKDOWN_BYTES,
  artifactSourceSchema,
  type ArtifactSourceLinkState,
  type ArtifactSourceRecord,
} from "./contracts";

const READ_RETRY_ATTEMPTS = 3;
const READ_RETRY_DELAY_MS = 15;

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function isWindowsReplaceBlock(error: unknown): boolean {
  const code = errorCode(error);
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

/**
 * Compute standard SHA-256 hex digest for UTF-8 Markdown content.
 */
export function computeSourceSha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * Return true when `candidatePath` is lexically equal to or inside `rootDirectory`.
 */
export function isPathInsideDirectory(candidatePath: string, rootDirectory: string): boolean {
  const normalizedCandidate = path.resolve(candidatePath);
  const normalizedRoot = path.resolve(rootDirectory);
  const left = process.platform === "win32" ? normalizedCandidate.toLowerCase() : normalizedCandidate;
  const right = process.platform === "win32" ? normalizedRoot.toLowerCase() : normalizedRoot;
  const relative = path.relative(right, left);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function resolveNearestExistingAncestor(dirPath: string): Promise<{ ancestor: string; stat: Stats } | undefined> {
  let current = path.resolve(dirPath);
  while (true) {
    try {
      const stat = await fs.stat(current);
      return { ancestor: current, stat };
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  }
}

/**
 * Fail-closed path validation for linked repository source files:
 * - Must be a non-empty OS absolute path
 * - Must never resolve inside `~/.ai-artifacts/` (lexically or via realpath)
 * - Must never target a symbolic link or non-regular file when present
 */
export async function assertSafeArtifactSourceTargetPath(
  rawSourcePath: unknown,
  options: GlobalArtifactsRootOptions = {},
): Promise<string> {
  if (typeof rawSourcePath !== "string" || rawSourcePath.length === 0 || !path.isAbsolute(rawSourcePath)) {
    throw new Error("UNSAFE_SOURCE_PATH: sourcePath must be a non-empty absolute OS path.");
  }

  const resolved = path.resolve(rawSourcePath);
  const managedRoot = aiArtifactsRoot(options);
  if (isPathInsideDirectory(resolved, managedRoot)) {
    throw new Error("UNSAFE_SOURCE_PATH: sourcePath cannot point inside ~/.ai-artifacts/.");
  }

  const realManagedRoot = await fs.realpath(managedRoot).catch(() => undefined);

  let stat: Stats | undefined;
  try {
    stat = await fs.lstat(resolved);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }

  if (stat) {
    if (stat.isSymbolicLink()) {
      throw new Error("UNSAFE_SOURCE_PATH: symbolic links are not allowed for sourcePath.");
    }
    if (!stat.isFile()) {
      throw new Error("UNSAFE_SOURCE_PATH: sourcePath must reference a regular file.");
    }
    const realTarget = await fs.realpath(resolved);
    if (realManagedRoot && isPathInsideDirectory(realTarget, realManagedRoot)) {
      throw new Error("UNSAFE_SOURCE_PATH: sourcePath cannot resolve inside ~/.ai-artifacts/.");
    }
    return resolved;
  }

  const existingAncestor = await resolveNearestExistingAncestor(path.dirname(resolved));
  if (existingAncestor) {
    if (!existingAncestor.stat.isDirectory()) {
      throw new Error("UNSAFE_SOURCE_PATH: sourcePath parent path is not a directory.");
    }
    if (realManagedRoot) {
      const realAncestor = await fs.realpath(existingAncestor.ancestor);
      const canonicalCandidate = path.join(realAncestor, path.relative(existingAncestor.ancestor, resolved));
      if (isPathInsideDirectory(canonicalCandidate, realManagedRoot)) {
        throw new Error("UNSAFE_SOURCE_PATH: sourcePath cannot resolve inside ~/.ai-artifacts/.");
      }
    }
  }

  return resolved;
}

/**
 * Parse and validate schema-v1 `artifact-source.json` metadata.
 */
export function parseArtifactSourceRecord(raw: unknown): ArtifactSourceRecord {
  if (
    !raw
    || typeof raw !== "object"
    || !("schemaVersion" in raw)
    || raw.schemaVersion !== ARTIFACT_SOURCE_SCHEMA_VERSION
  ) {
    throw new Error(
      `Unsupported artifact source schema version. AI Artifacts supports version ${ARTIFACT_SOURCE_SCHEMA_VERSION}.`,
    );
  }
  const parsed = artifactSourceSchema.parse(raw);
  if (!path.isAbsolute(parsed.sourcePath)) {
    throw new Error("UNSAFE_SOURCE_PATH: stored sourcePath must be an absolute path.");
  }
  return parsed;
}

/**
 * Read optional `artifact-source.json` from a safe artifact directory.
 * Returns `undefined` when the sidecar file does not exist.
 */
export async function readArtifactSourceRecord(
  artifactDirectory: string,
  _options: GlobalArtifactsRootOptions = {},
): Promise<ArtifactSourceRecord | undefined> {
  const sourceFilePath = path.join(artifactDirectory, ARTIFACT_SOURCE_FILE);
  for (let attempt = 0; attempt < READ_RETRY_ATTEMPTS; attempt++) {
    try {
      const safePath = await ensureSafeManagedArtifactFile(artifactDirectory, sourceFilePath);
      const rawText = await fs.readFile(safePath, "utf8");
      return parseArtifactSourceRecord(JSON.parse(rawText));
    } catch (error) {
      if (errorCode(error) === "ENOENT") return undefined;
      if (error instanceof SyntaxError && attempt < READ_RETRY_ATTEMPTS - 1) {
        await new Promise((resolve) => setTimeout(resolve, READ_RETRY_DELAY_MS));
        continue;
      }
      throw error;
    }
  }
  return undefined;
}

/**
 * Atomically write schema-v1 `artifact-source.json` inside `artifactDirectory`.
 */
export async function writeArtifactSourceRecord(
  artifactDirectory: string,
  input: {
    sourcePath: string;
    lastSyncedSha256: string;
    updatedAt?: string;
  },
  options: GlobalArtifactsRootOptions = {},
): Promise<ArtifactSourceRecord> {
  const safeSourcePath = await assertSafeArtifactSourceTargetPath(input.sourcePath, options);
  const record = artifactSourceSchema.parse({
    schemaVersion: ARTIFACT_SOURCE_SCHEMA_VERSION,
    sourcePath: safeSourcePath,
    lastSyncedSha256: input.lastSyncedSha256,
    updatedAt: input.updatedAt ?? new Date().toISOString(),
  });

  const targetPath = await ensureSafeManagedArtifactFile(
    artifactDirectory,
    path.join(artifactDirectory, ARTIFACT_SOURCE_FILE),
    { allowMissing: true },
  );
  // Suffix must match TRANSACTION_FILE_SUFFIX in artifact-validation.ts (`/^\.(?:tmp|next|previous)-[a-zA-Z0-9_-]+$/`).
  const tempPath = await ensureSafeManagedArtifactFile(
    artifactDirectory,
    `${targetPath}.tmp-${randomUUID()}`,
    { allowMissing: true },
  );

  let tempCreated = false;
  try {
    await fs.writeFile(tempPath, `${JSON.stringify(record, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: OWNER_ONLY_FILE_MODE,
    });
    tempCreated = true;
    await enforceOwnerOnlyFile(tempPath);

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await fs.rename(tempPath, targetPath);
        await enforceOwnerOnlyFile(targetPath);
        return record;
      } catch (error) {
        if (attempt < 2 && isWindowsReplaceBlock(error)) {
          await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
          continue;
        }
        if (isWindowsReplaceBlock(error) || errorCode(error) === "EXDEV") {
          const safeDest = await ensureSafeManagedArtifactFile(artifactDirectory, targetPath, { allowMissing: true });
          await fs.copyFile(tempPath, safeDest);
          await enforceOwnerOnlyFile(safeDest);
          return record;
        }
        throw error;
      }
    }
  } finally {
    if (tempCreated) {
      await fs.unlink(tempPath).catch(() => undefined);
    }
  }

  return record;
}

/**
 * Atomically write artifact Markdown to a validated repository/user file outside `~/.ai-artifacts/`.
 * Preserves existing POSIX file permissions when overwriting an existing file.
 */
export async function writeArtifactMarkdownToSourceFile(
  targetPath: string,
  markdown: string,
  options: GlobalArtifactsRootOptions = {},
): Promise<string> {
  const resolvedTarget = await assertSafeArtifactSourceTargetPath(targetPath, options);
  const parentDir = path.dirname(resolvedTarget);
  let parentStat: Stats;
  try {
    parentStat = await fs.stat(parentDir);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`SOURCE_PARENT_UNAVAILABLE: parent directory could not be accessed: ${detail}`);
  }
  if (!parentStat.isDirectory()) {
    throw new Error("SOURCE_PARENT_UNAVAILABLE: parent path must be a directory.");
  }

  let existingMode: number | undefined;
  try {
    const targetStat = await fs.lstat(resolvedTarget);
    if (targetStat.isSymbolicLink()) {
      throw new Error("UNSAFE_SOURCE_PATH: symbolic links are not allowed for sourcePath.");
    }
    if (!targetStat.isFile()) {
      throw new Error("UNSAFE_SOURCE_PATH: sourcePath must reference a regular file.");
    }
    if (process.platform !== "win32") {
      existingMode = targetStat.mode & 0o777;
    }
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }

  const tempPath = path.join(parentDir, `.ai-artifacts-sync-${randomUUID()}.tmp`);
  let tempCreated = false;
  try {
    await fs.writeFile(tempPath, markdown, {
      encoding: "utf8",
      flag: "wx",
      ...(existingMode !== undefined ? { mode: existingMode } : {}),
    });
    tempCreated = true;
    if (existingMode !== undefined && process.platform !== "win32") {
      await fs.chmod(tempPath, existingMode).catch(() => undefined);
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await fs.rename(tempPath, resolvedTarget);
        return resolvedTarget;
      } catch (error) {
        if (attempt < 2 && isWindowsReplaceBlock(error)) {
          await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
          continue;
        }
        if (isWindowsReplaceBlock(error) || errorCode(error) === "EXDEV") {
          const destStat = await fs.lstat(resolvedTarget).catch((statErr) => {
            if (errorCode(statErr) === "ENOENT") return undefined;
            throw statErr;
          });
          if (destStat && (destStat.isSymbolicLink() || !destStat.isFile())) {
            throw new Error("UNSAFE_SOURCE_PATH: copy target must be a regular file.");
          }
          await fs.copyFile(tempPath, resolvedTarget);
          return resolvedTarget;
        }
        throw error;
      }
    }
  } finally {
    if (tempCreated) {
      await fs.unlink(tempPath).catch(() => undefined);
    }
  }

  return resolvedTarget;
}

/**
 * Format a linked source path relative to an open workspace folder when possible.
 */
export function formatSourceDisplayPath(sourcePath: string, workspaceRoots: readonly string[] = []): string {
  for (const root of workspaceRoots) {
    if (!root || !path.isAbsolute(root)) continue;
    if (!isPathInsideDirectory(sourcePath, root)) continue;
    const rel = path.relative(path.resolve(root), path.resolve(sourcePath));
    if (rel.length === 0) continue;
    const posixRel = rel.split(path.sep).join("/");
    return workspaceRoots.length > 1 ? `${path.basename(path.resolve(root))}/${posixRel}` : posixRel;
  }
  return sourcePath;
}

/**
 * Resolve live sync status (`synced`, `dirty`, `missing`, or `unreadable`) for an artifact's linked source file.
 */
export async function resolveArtifactSourceLinkState(
  artifactDirectory: string,
  artifactSha256: string,
  options: {
    rootOptions?: GlobalArtifactsRootOptions;
    workspaceRoots?: readonly string[];
  } = {},
): Promise<ArtifactSourceLinkState | undefined> {
  const record = await readArtifactSourceRecord(artifactDirectory, options.rootOptions);
  if (!record) return undefined;

  const displayPath = formatSourceDisplayPath(record.sourcePath, options.workspaceRoots);

  try {
    await assertSafeArtifactSourceTargetPath(record.sourcePath, options.rootOptions);
  } catch {
    return {
      sourcePath: record.sourcePath,
      displayPath,
      status: "unreadable",
      updatedAt: record.updatedAt,
    };
  }

  let stat: Stats;
  try {
    stat = await fs.lstat(record.sourcePath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return {
        sourcePath: record.sourcePath,
        displayPath,
        status: "missing",
        updatedAt: record.updatedAt,
      };
    }
    return {
      sourcePath: record.sourcePath,
      displayPath,
      status: "unreadable",
      updatedAt: record.updatedAt,
    };
  }

  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_MARKDOWN_BYTES) {
    return {
      sourcePath: record.sourcePath,
      displayPath,
      status: "unreadable",
      updatedAt: record.updatedAt,
    };
  }

  let diskText: string;
  try {
    diskText = await fs.readFile(record.sourcePath, "utf8");
  } catch {
    return {
      sourcePath: record.sourcePath,
      displayPath,
      status: "unreadable",
      updatedAt: record.updatedAt,
    };
  }

  const diskSha256 = computeSourceSha256(diskText);
  if (diskSha256 === artifactSha256) {
    return {
      sourcePath: record.sourcePath,
      displayPath,
      status: "synced",
      updatedAt: record.updatedAt,
    };
  }

  return {
    sourcePath: record.sourcePath,
    displayPath,
    status: "dirty",
    hasExternalConflict: diskSha256 !== record.lastSyncedSha256,
    updatedAt: record.updatedAt,
  };
}
