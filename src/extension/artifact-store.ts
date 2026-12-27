import { createHash, randomUUID } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  ARTIFACT_ROOT_BLOCK_ID,
  ARTIFACT_ROOT_BLOCK_TYPE,
  ARTIFACT_ROOT_TEXT,
  ARTIFACT_SCHEMA_VERSION,
  artifactKindSchema,
  commentsDocumentSchema,
  reviewCommentSchema,
  reviewSubmissionSchema,
  type CommentDraft,
  type CommentsDocument,
  type ReviewDecision,
  type ReviewComment,
  type ReviewState,
  type ReviewSubmission,
} from "../shared/contracts";
import {
  assertManagedArtifactFilePath,
  artifactPaths,
  ensureSafeGlobalArtifactHandle,
  ensureSafeManagedArtifactFile,
  parseArtifactManifest,
  parseBoundCommentsDocument,
  parseBoundReviewSubmission,
} from "../shared/artifact-validation";
import { parseMarkdownBlocks } from "../shared/markdown-blocks";
import {
  ARTIFACT_UPDATE_LOCK_FILE,
  OWNER_ONLY_FILE_MODE,
  type GlobalArtifactsRootOptions,
} from "../shared/artifact-files";
import { resolveArtifactSourceLinkState } from "../shared/artifact-source";
import { getArtifactUiState } from "./artifact-ui-state";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function isWindowsReplaceBlock(error: unknown): boolean {
  const code = errorCode(error);
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

async function writeNewManagedFile(
  artifactDirectory: string,
  filePath: string,
  contents: string,
): Promise<void> {
  const safeFilePath = await ensureSafeManagedArtifactFile(
    artifactDirectory,
    filePath,
    { allowMissing: true },
  );
  await fs.writeFile(safeFilePath, contents, {
    encoding: "utf8",
    flag: "wx",
    mode: OWNER_ONLY_FILE_MODE,
  });
  await ensureSafeManagedArtifactFile(artifactDirectory, safeFilePath);
}

async function copyManagedFile(
  artifactDirectory: string,
  source: string,
  target: string,
  exclusive = false,
): Promise<void> {
  const safeSource = await ensureSafeManagedArtifactFile(artifactDirectory, source);
  const safeTarget = await ensureSafeManagedArtifactFile(
    artifactDirectory,
    target,
    { allowMissing: true },
  );
  await fs.copyFile(safeSource, safeTarget, exclusive ? constants.COPYFILE_EXCL : 0);
  await ensureSafeManagedArtifactFile(artifactDirectory, safeTarget);
}

async function linkManagedFileToMissingTarget(
  artifactDirectory: string,
  source: string,
  target: string,
): Promise<void> {
  const safeSource = await ensureSafeManagedArtifactFile(artifactDirectory, source);
  const safeTarget = await ensureSafeManagedArtifactFile(
    artifactDirectory,
    target,
    { allowMissing: true },
  );
  await fs.link(safeSource, safeTarget);
  await ensureSafeManagedArtifactFile(artifactDirectory, safeTarget);
}

async function replaceManagedFile(
  artifactDirectory: string,
  source: string,
  target: string,
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const safeSource = await ensureSafeManagedArtifactFile(artifactDirectory, source);
    const safeTarget = await ensureSafeManagedArtifactFile(
      artifactDirectory,
      target,
      { allowMissing: true },
    );
    try {
      await fs.rename(safeSource, safeTarget);
      await ensureSafeManagedArtifactFile(artifactDirectory, safeTarget);
      return;
    } catch (error) {
      if (attempt < 2 && isWindowsReplaceBlock(error)) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      if (isWindowsReplaceBlock(error) || errorCode(error) === "EXDEV") {
        await copyManagedFile(artifactDirectory, safeSource, safeTarget);
        return;
      }
      throw error;
    }
  }
}

async function removeCreatedManagedFile(
  artifactDirectory: string,
  filePath: string,
): Promise<void> {
  const safeFilePath = assertManagedArtifactFilePath(artifactDirectory, filePath);
  try {
    const stat = await fs.lstat(safeFilePath);
    if (!stat.isFile() && !stat.isSymbolicLink()) {
      throw new Error("UNSAFE_ARTIFACT_PATH: managed cleanup targets must be regular files or symbolic links.");
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }
  await fs.unlink(safeFilePath);
}

async function waitForArtifactTransaction(artifactDirectory: string): Promise<void> {
  const lockPath = path.join(artifactDirectory, ARTIFACT_UPDATE_LOCK_FILE);
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      await ensureSafeManagedArtifactFile(artifactDirectory, lockPath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("The artifact is still completing a review update. Try again shortly.");
}

function resolveCommentTarget(
  blocks: ReviewState["blocks"],
  draft: CommentDraft,
): Pick<ReviewComment, "block" | "selection"> {
  const { start, end, quote } = draft.selection;

  if (draft.blockId === ARTIFACT_ROOT_BLOCK_ID) {
    if (quote !== ARTIFACT_ROOT_TEXT || start !== 0 || end !== ARTIFACT_ROOT_TEXT.length) {
      throw new Error("Invalid general feedback target.");
    }
    return {
      block: {
        id: ARTIFACT_ROOT_BLOCK_ID,
        type: ARTIFACT_ROOT_BLOCK_TYPE,
        heading: null,
      },
      selection: {
        quote: ARTIFACT_ROOT_TEXT,
        start: 0,
        end: ARTIFACT_ROOT_TEXT.length,
        prefix: "",
        suffix: "",
      },
    };
  }

  const block = blocks.find((candidate) => candidate.id === draft.blockId);
  if (!block) throw new Error("The selected Markdown block no longer exists.");
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) {
    throw new Error("Invalid selection range.");
  }
  if (block.text.slice(start, end) !== quote) {
    throw new Error("The selected text no longer matches the plan.");
  }

  return {
    block: { id: block.id, type: block.type, heading: block.heading },
    selection: {
      quote,
      start,
      end,
      prefix: block.text.slice(Math.max(0, start - 40), start),
      suffix: block.text.slice(end, end + 40),
    },
  };
}

export class ArtifactStore {
  readonly artifactDirectory: string;
  readonly artifactId: string;
  readonly manifestPath: string;
  readonly commentsPath: string;
  readonly submissionPath: string;
  private readonly globalRootOptions: GlobalArtifactsRootOptions;
  private readonly getWorkspaceRoots: () => readonly string[];

  constructor(
    readonly artifactPath: string,
    globalRootOptions: GlobalArtifactsRootOptions = {},
    getWorkspaceRoots: () => readonly string[] = () => [],
  ) {
    this.artifactDirectory = path.dirname(artifactPath);
    this.artifactId = path.basename(this.artifactDirectory);
    const files = artifactPaths(this.artifactDirectory);
    this.manifestPath = files.manifestPath;
    this.commentsPath = files.commentsPath;
    this.submissionPath = files.submissionPath;
    this.globalRootOptions = globalRootOptions;
    this.getWorkspaceRoots = getWorkspaceRoots;
  }

  async load(): Promise<ReviewState> {
    if (!path.isAbsolute(this.artifactPath)) {
      throw new Error("The artifact handle must be an absolute path to artifact.md.");
    }
    const candidateArtifactId = path.basename(this.artifactDirectory);
    const { artifactDirectory: safeArtifactDirectory, files } = await this.safeArtifactFiles(candidateArtifactId);

    await waitForArtifactTransaction(safeArtifactDirectory);
    const [markdown, rawManifest] = await Promise.all([
      this.readManagedText(safeArtifactDirectory, files.artifactPath),
      this.readManagedJson(safeArtifactDirectory, files.manifestPath),
    ]);
    const artifact = parseArtifactManifest(rawManifest);
    if (artifact.artifactId !== candidateArtifactId) {
      throw new Error("artifact.json does not belong to this global artifact directory.");
    }
    const artifactSha256 = sha256(markdown);
    let comments: ReviewState["comments"];
    let commentsRaw: string;
    try {
      commentsRaw = await this.readManagedText(safeArtifactDirectory, files.commentsPath);
      comments = parseBoundCommentsDocument(JSON.parse(commentsRaw), {
        schemaVersion: artifact.schemaVersion,
        artifactId: artifact.artifactId,
        reviewRound: artifact.reviewRound,
        artifactSha256,
      });
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
      const createdComments = commentsDocumentSchema.parse({
        schemaVersion: ARTIFACT_SCHEMA_VERSION,
        artifactId: artifact.artifactId,
        reviewRound: artifact.reviewRound,
        artifactSha256,
        comments: [],
      });
      await this.writeComments(createdComments);
      commentsRaw = await this.readManagedText(safeArtifactDirectory, files.commentsPath);
      comments = createdComments;
    }

    let submission: ReviewState["submission"];
    try {
      const rawSubmission = await this.readManagedJson(safeArtifactDirectory, files.submissionPath);
      submission = parseBoundReviewSubmission(rawSubmission, {
        schemaVersion: artifact.schemaVersion,
        artifactId: artifact.artifactId,
        reviewRound: artifact.reviewRound,
        reviewSessionId: artifact.reviewSessionId,
        artifactSha256,
        commentsSha256: sha256(commentsRaw),
      });
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }

    let uiStateData;
    try {
      const uiState = await getArtifactUiState(artifact.artifactId, this.globalRootOptions);
      uiStateData = {
        pinned: Boolean(uiState.pinned),
        ...(uiState.archivedAt ? { archivedAt: uiState.archivedAt } : {}),
      };
    } catch (err) {
      console.warn(`[ArtifactStore] Failed to read UI state for ${artifact.artifactId}:`, err);
      uiStateData = undefined;
    }

    let sourceLink;
    try {
      sourceLink = await resolveArtifactSourceLinkState(safeArtifactDirectory, artifactSha256, {
        rootOptions: this.globalRootOptions,
        workspaceRoots: this.getWorkspaceRoots(),
      });
    } catch (err) {
      console.warn(`[ArtifactStore] Failed to read source link for ${artifact.artifactId}:`, err);
      sourceLink = undefined;
    }

    return {
      artifact,
      comments,
      blocks: parseMarkdownBlocks(markdown),
      markdown,
      lifecycle: { readOnly: false },
      ...(submission ? { submission } : {}),
      ...(uiStateData ? { uiState: uiStateData } : {}),
      ...(sourceLink ? { sourceLink } : {}),
    };
  }

  async addComment(draft: CommentDraft): Promise<ReviewState> {
    const state = await this.load();
    this.assertWritableState(state);
    if (state.submission) throw new Error("This artifact review round was already submitted.");
    if (!draft.body.trim()) throw new Error("Comment cannot be empty.");
    const target = resolveCommentTarget(state.blocks, draft);

    const comment = reviewCommentSchema.parse({
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      ...target,
      body: draft.body.trim(),
    });
    state.comments.comments.push(comment);
    await this.writeComments(state.comments);
    return this.load();
  }

  async removeComment(commentId: string): Promise<ReviewState> {
    const state = await this.load();
    this.assertWritableState(state);
    if (state.submission) throw new Error("This artifact review round was already submitted.");
    state.comments.comments = state.comments.comments.filter((comment) => comment.id !== commentId);
    await this.writeComments(state.comments);
    return this.load();
  }

  async submitReview(decision: ReviewDecision): Promise<ReviewState> {
    const state = await this.load();
    this.assertWritableState(state);
    if (state.submission) throw new Error("This artifact review round was already submitted.");
    if (decision === "revise" && state.comments.comments.length === 0) {
      throw new Error("Add at least one comment before requesting a revision.");
    }
    // "approve" and "save" have no comment constraints — allowed with or without comments.
    const { artifactDirectory, files } = await this.safeArtifactFiles(state.artifact.artifactId);
    const [markdown, commentsRaw] = await Promise.all([
      this.readManagedText(artifactDirectory, files.artifactPath),
      this.readManagedText(artifactDirectory, files.commentsPath),
    ]);
    const artifactSha256 = sha256(markdown);
    parseBoundCommentsDocument(JSON.parse(commentsRaw), {
      schemaVersion: state.artifact.schemaVersion,
      artifactId: state.artifact.artifactId,
      reviewRound: state.artifact.reviewRound,
      artifactSha256,
    });
    const submission = reviewSubmissionSchema.parse({
      schemaVersion: ARTIFACT_SCHEMA_VERSION,
      artifactId: state.artifact.artifactId,
      reviewRound: state.artifact.reviewRound,
      reviewSessionId: state.artifact.reviewSessionId,
      submittedAt: new Date().toISOString(),
      decision,
      artifactSha256,
      commentsSha256: sha256(commentsRaw),
    });
    await this.createSubmission(submission);
    return this.load();
  }

  async updateMetadata(patch: { title?: string; kind?: string }): Promise<{ title: string; kind: string }> {
    const titlePatch = patch.title !== undefined ? z.string().min(1).max(200).parse(patch.title.trim()) : undefined;
    const kindPatch = patch.kind !== undefined ? artifactKindSchema.parse(patch.kind.trim()) : undefined;
    if (titlePatch === undefined && kindPatch === undefined) {
      throw new Error("No metadata changes provided.");
    }

    const { artifactDirectory, files } = await this.safeArtifactFiles(this.artifactId);
    await waitForArtifactTransaction(artifactDirectory);

    const rawManifest = await this.readManagedJson(artifactDirectory, files.manifestPath);
    const currentManifest = parseArtifactManifest(rawManifest);
    if (currentManifest.artifactId !== this.artifactId) {
      throw new Error("artifact.json does not belong to this global artifact directory.");
    }

    if (
      (titlePatch === undefined || titlePatch === currentManifest.title) &&
      (kindPatch === undefined || kindPatch === currentManifest.kind)
    ) {
      return { title: currentManifest.title, kind: currentManifest.kind };
    }

    const updatedManifest = {
      ...currentManifest,
      ...(titlePatch !== undefined ? { title: titlePatch } : {}),
      ...(kindPatch !== undefined ? { kind: kindPatch } : {}),
    };
    const validated = parseArtifactManifest(updatedManifest);

    const temporaryPath = `${files.manifestPath}.tmp-${process.pid}-${Date.now()}`;
    let temporaryCreated = false;
    try {
      await writeNewManagedFile(
        artifactDirectory,
        temporaryPath,
        `${JSON.stringify(validated, null, 2)}\n`,
      );
      temporaryCreated = true;
      await replaceManagedFile(artifactDirectory, temporaryPath, files.manifestPath);
    } finally {
      if (temporaryCreated) await removeCreatedManagedFile(artifactDirectory, temporaryPath);
    }

    return { title: validated.title, kind: validated.kind };
  }

  private assertWritableState(state: ReviewState): void {
    if (state.lifecycle.readOnly) {
      throw new Error(state.lifecycle.message ?? "This artifact is read-only.");
    }
  }

  private async safeArtifactFiles(artifactId: string): Promise<{
    artifactDirectory: string;
    files: ReturnType<typeof artifactPaths>;
  }> {
    const { artifactDirectory, files } = await ensureSafeGlobalArtifactHandle(
      this.artifactPath,
      this.globalRootOptions,
      artifactId,
    );
    return { artifactDirectory, files };
  }

  private async readManagedText(artifactDirectory: string, filePath: string): Promise<string> {
    const safeFilePath = await ensureSafeManagedArtifactFile(artifactDirectory, filePath);
    return fs.readFile(safeFilePath, "utf8");
  }

  private async readManagedJson(artifactDirectory: string, filePath: string): Promise<unknown> {
    return JSON.parse(await this.readManagedText(artifactDirectory, filePath));
  }

  private async createSubmission(submission: ReviewSubmission): Promise<void> {
    const { artifactDirectory, files } = await this.safeArtifactFiles(submission.artifactId);
    const temporaryPath = `${files.submissionPath}.tmp-${process.pid}-${Date.now()}`;
    let temporaryCreated = false;
    try {
      await writeNewManagedFile(
        artifactDirectory,
        temporaryPath,
        `${JSON.stringify(submission, null, 2)}\n`,
      );
      temporaryCreated = true;
      try {
        await linkManagedFileToMissingTarget(artifactDirectory, temporaryPath, files.submissionPath);
      } catch (error) {
        if (errorCode(error) === "EEXIST") throw new Error("This artifact review round was already submitted.");
        if (!isWindowsReplaceBlock(error) && errorCode(error) !== "ENOSYS") throw error;
        try {
          await copyManagedFile(artifactDirectory, temporaryPath, files.submissionPath, true);
        } catch (copyError) {
          if (errorCode(copyError) === "EEXIST") {
            throw new Error("This artifact review round was already submitted.");
          }
          throw copyError;
        }
      }
    } finally {
      if (temporaryCreated) await removeCreatedManagedFile(artifactDirectory, temporaryPath);
    }
  }

  private async writeComments(comments: CommentsDocument): Promise<void> {
    const validated = commentsDocumentSchema.parse(comments);
    const { artifactDirectory, files } = await this.safeArtifactFiles(validated.artifactId);
    const temporaryPath = `${files.commentsPath}.tmp-${process.pid}-${Date.now()}`;
    let temporaryCreated = false;
    try {
      await writeNewManagedFile(
        artifactDirectory,
        temporaryPath,
        `${JSON.stringify(validated, null, 2)}\n`,
      );
      temporaryCreated = true;
      await replaceManagedFile(artifactDirectory, temporaryPath, files.commentsPath);
    } finally {
      if (temporaryCreated) await removeCreatedManagedFile(artifactDirectory, temporaryPath);
    }
  }
}
