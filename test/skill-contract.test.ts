import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  OFFICIAL_SKILL_DESCRIPTIONS,
  USER_CUSTOM_RULES_BEGIN,
  USER_CUSTOM_RULES_END,
} from "../src/extension/mcp-clients/skill-helper";

const skillDirectory = path.resolve(import.meta.dirname, "../skills/create-review-artifact");

describe("create-review-artifact skill contract", () => {
  it("locks the append-only official descriptions and one empty customization block", async () => {
    const skill = await readFile(path.join(skillDirectory, "SKILL.md"), "utf8");
    const expectedOfficialDescriptions = [
      "Create or update a reviewable Markdown artifact and wait for the user's decision in the same Codex turn. Use only when the user explicitly asks to create or update an artifact.",
      "Create, update, inspect, or reconnect an explicitly requested reviewable Markdown artifact and coordinate its review rounds.",
      "Create, update, inspect, or reconnect an explicitly requested reviewable Markdown artifact, join work sessions, and coordinate review rounds.",
      "Create, update, inspect, or reconnect an explicitly requested reviewable Markdown artifact and coordinate its review rounds. Also use when explicitly asked to comment on an artifact, with or without submitting Review.",
    ];

    expect(OFFICIAL_SKILL_DESCRIPTIONS).toEqual(expectedOfficialDescriptions);
    expect(skill).toContain(`description: ${expectedOfficialDescriptions.at(-1)}`);
    expect(skill.match(new RegExp(USER_CUSTOM_RULES_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"))).toHaveLength(1);
    expect(skill.match(new RegExp(USER_CUSTOM_RULES_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"))).toHaveLength(1);
    expect(skill.slice(
      skill.indexOf(USER_CUSTOM_RULES_BEGIN) + USER_CUSTOM_RULES_BEGIN.length,
      skill.indexOf(USER_CUSTOM_RULES_END),
    ).trim()).toBe("");
    expect(skill).toContain("override the default rules in this skill when they conflict");
  });

  it("triggers only for explicit artifact creation, inspection, reconnect, or AI feedback", async () => {
    const [skill, metadata] = await Promise.all([
      readFile(path.join(skillDirectory, "SKILL.md"), "utf8"),
      readFile(path.join(skillDirectory, "agents", "openai.yaml"), "utf8"),
    ]);

    expect(skill).toContain("Create, update, inspect, or reconnect an explicitly requested reviewable Markdown artifact");
    expect(skill).not.toContain("asks for content to be presented as a review artifact");
    expect(skill).not.toContain("explicitly invokes this skill");
    expect(skill).not.toContain("Use automatically for substantive implementation plans");
    expect(skill).not.toContain("Create a plan artifact whenever");
    expect(metadata).toContain("Create, inspect, and review Markdown artifacts");
  });

  it("routes AI-authored comments to two adjacent actions without entering the lifecycle wait flow", async () => {
    const [skill, feedback, contract] = await Promise.all([
      readFile(path.join(skillDirectory, "SKILL.md"), "utf8"),
      readFile(path.join(skillDirectory, "references", "ai-feedback.md"), "utf8"),
      readFile(path.join(skillDirectory, "references", "storage-protocol.md"), "utf8"),
    ]);
    expect(skill).toContain("follow [references/ai-feedback.md](references/ai-feedback.md)");
    expect(skill).toContain("do not enter the create/advance/wait flow");
    expect(feedback.match(/^## /gm)).toHaveLength(2);
    expect(feedback).toContain("## 1. Comment");
    expect(feedback).toContain("## 2. Comment and submit Review");
    expect(feedback).toContain("inspect_artifact` without takeover");
    expect(feedback).toContain("`write_artifact_feedback`");
    expect(feedback).toContain("general feedback items only (`{ body }` without block anchors or offsets)");
    expect(feedback).toContain("only this request's AI-generated batch");
    expect(feedback).toContain('`decision: "revise"`');
    expect(contract).toContain("[AI-authored feedback](ai-feedback.md)");
  });

  it("documents focused-window routing and resolve_artifact_window discovery", async () => {
    const [skill, contract] = await Promise.all([
      readFile(path.join(skillDirectory, "SKILL.md"), "utf8"),
      readFile(path.join(skillDirectory, "references", "storage-protocol.md"), "utf8"),
    ]);
    expect(skill).toContain("## Tools and Window Routing");
    expect(skill).toContain("`resolve_artifact_window`");
    expect(skill).toContain("By default, call `create_artifact` directly without any prior window resolution");
    expect(skill).toContain("The server routes directly to the currently focused VS Code window");
    expect(skill).toContain("`WINDOW_SELECTION_REQUIRED`");
    expect(skill).toContain('`connection: { targetMode: "explicit-window", selectionToken }`');
    expect(skill).toContain("Select a candidate without asking when exactly one clearly matches");
    expect(skill).toContain("Ask the user only when candidates remain tied or ambiguous");
    expect(skill).toContain("call `resolve_artifact_window({ query })`");
    expect(skill).toContain("Read [references/storage-protocol.md](references/storage-protocol.md) only when investigating persisted schemas");
    expect(skill).not.toContain("Read [references/storage-protocol.md](references/storage-protocol.md) before calling");
    expect(skill).toContain("### Tool contract");
    expect(contract).toContain("Read this reference only when investigating persisted schemas or raw window-resolution data");
    expect(contract).not.toContain("## Recovery payload");
    expect(skill).not.toContain("resolve_artifact_workspace");
    expect(skill).not.toContain("tagged-file");
    expect(skill).not.toContain("workspaceRoot");
    expect(contract).toContain("`resolve_artifact_window` accepts an optional `query` string");
    expect(contract).toContain("returns candidates grouped by window");
    expect(contract).toContain('status: "matched"');
    expect(contract).toContain('status: "selection-required"');
    expect(contract).toContain('status: "not-found"');
    expect(skill).toContain("Do not probe MCP resources or run filesystem commands");
  });

  it("uses one chat-visible feedback policy for Review and chat inspection", async () => {
    const [skill, contract] = await Promise.all([
      readFile(path.join(skillDirectory, "SKILL.md"), "utf8"),
      readFile(path.join(skillDirectory, "references", "storage-protocol.md"), "utf8"),
    ]);
    expect(skill).toContain("Treat Review-button feedback exactly like chat-inspected feedback");
    expect(skill).toContain('`nextAction.type: "process-review-feedback"`');
    expect(skill).toContain("`comments.comments`");
    expect(skill).toContain("Apply this policy to all saved comments");
    expect(skill).toContain("Question-only: answer every question directly in user-visible chat");
    expect(skill).toContain("Do not create or update a `## Review responses` section");
    expect(skill).not.toContain("Replace any existing `## Review responses` section");
    expect(skill).toContain("complete validated `comments` document");
    expect(skill).toContain('`roundTokenSource: "submitted-review"`');
    expect(skill).toContain("text JSON and `structuredContent`");
    expect(contract).not.toContain("## Review result");
  });

  it("defines default waiting, chat escape, exact-handle reconnect, and question-only advancement", async () => {
    const [skill, contract] = await Promise.all([
      readFile(path.join(skillDirectory, "SKILL.md"), "utf8"),
      readFile(path.join(skillDirectory, "references", "storage-protocol.md"), "utf8"),
    ]);
    for (const tool of [
      "`resolve_artifact_window`",
      "`create_artifact`",
      "`wait_for_artifact_review`",
      "`inspect_artifact`",
      "`read_artifact`",
      "`update_artifact`",
      "`write_artifact_feedback`",
    ]) expect(skill).toContain(tool);
    expect(skill).not.toContain("`resolve_artifact_workspace`");
    expect(skill).toContain("artifact lifetime > waiter lifetime > chat-turn lifetime");
    expect(skill).toContain("maintain an `artifactDirectory -> { reviewRound, windowInstanceId }` mapping");
    expect(skill).toContain("answer every question directly in user-visible chat");
    expect(skill).toContain("without `markdown`");
    expect(skill).toContain("before starting `update_artifact`");
    expect(skill).toContain("Never repeat the previously approved or saved action");
    expect(skill).toContain('intent: "explicit-chat-update"');
    expect(skill).toContain('intent: "reconnect"');
    expect(skill).toContain('`intent: "reconnect"`');
    expect(skill).toContain("Never ask the user to create dummy comments or click Review");
    expect(skill).toContain("Do not create a new round or wait again");
    expect(skill).toContain('`intent: "explicit-chat-update"`');
    expect(skill).toContain("Check only once per chat lifecycle");
    expect(skill).toContain("If a request such as “look at the artifact” does not distinguish");
    expect(skill).toContain("Never takeover speculatively");
    const inspectOnlyRow = skill.split("\n").find((line) => /^\|\s*Inspect an exact artifact only\s*\|/.test(line));
    expect(inspectOnlyRow).toBeDefined();
    expect(inspectOnlyRow).toContain("Inspect this exact AI Artifact");
    expect(inspectOnlyRow).toContain("`wait: false`");
    expect(inspectOnlyRow).toContain("Omit `intent` and `takeover`");
  });

  it("separates chat update commits from review decisions without broadening creation or feedback", async () => {
    const [skill, contract] = await Promise.all([
      readFile(path.join(skillDirectory, "SKILL.md"), "utf8"),
      readFile(path.join(skillDirectory, "references", "storage-protocol.md"), "utf8"),
    ]);
    const chatUpdate = skill.slice(skill.indexOf("### Direct updates from chat"), skill.indexOf("### After inspection"));
    expect(chatUpdate).toContain("the wait mode from **Tool contract**");
    expect(chatUpdate).toContain("Use the chat-update token");
    expect(skill).toContain("An active Session alone does not select non-waiting mode");
    const decisions = skill.slice(skill.indexOf("### Fresh decisions"), skill.indexOf("## Structured recovery"));
    expect(decisions).toContain("`waited: false`");
    expect(decisions).toContain("not a review decision");
    expect(decisions).toContain("continue the authorized work in the same turn");
    expect(decisions).toContain("do not fetch comments or attach a waiter");
    expect(decisions).toContain("fresh inspection token");
    const updateContract = skill.split("\n").find((line) => /^\|\s*`update_artifact`\s*\|/.test(line));
    expect(updateContract).toContain("`artifactDirectory`, `expectedReviewRound`, `roundToken`");
    expect(updateContract).toContain("`wait` (default `true`)");
    expect(updateContract).toContain("does not accept or echo `artifactConversationId`");
    expect(skill).not.toContain("noWait");
    expect(skill).not.toContain("inspect_artifact_review");
    expect(skill).not.toContain("advance_and_wait_for_artifact");
    expect(decisions).toContain("no `decision`, `comments`, `nextAction`, or new round token");
    expect(skill).toContain("Include checklist/progress content only when requested");
    expect(skill).toContain("this does not authorize automatic artifact creation");
    expect(skill).toContain("do not call a second wait after create has already waited");
    expect(skill).toContain("The expected round is checked at attachment only");
    expect(chatUpdate).toContain("leave any existing waiter attached");
    expect(updateContract).toContain("preserves any existing waiter");
    expect(contract).not.toContain("## Tools");
  });

  it("distinguishes combined-wait decisions from saved snapshots and completed-step errors", async () => {
    const skill = await readFile(path.join(skillDirectory, "SKILL.md"), "utf8");
    const results = skill.slice(skill.indexOf("### Fresh decisions"), skill.indexOf("## Structured recovery"));
    expect(results).toContain("Check `isError` before processing decision fields");
    expect(results).toContain("successful top-level `decision`");
    for (const tool of ["create_artifact", "inspect_artifact", "update_artifact", "wait_for_artifact_review"]) {
      expect(results).toContain(`\`${tool}\``);
    }
    expect(results).toContain("neither the wait argument nor a round token alone identifies a fresh decision");
    expect(results).toContain("`join_session.inspection` always remains an inspection snapshot");
    expect(results).toContain("Never create a duplicate just because waiting failed");
    expect(skill).toContain("Send the returned `artifactLink` before starting the wait");
    expect(skill).toContain("call `wait_for_artifact_review` with the exact retained `artifactDirectory`");
    const createContract = skill.split("\n").find((line) => /^\|\s*`create_artifact`\s*\|/.test(line));
    expect(createContract).toContain("`wait` defaults to `false`");
    expect(skill).not.toContain("If cancellation leaves no `artifactDirectory`");
    expect(skill).not.toContain("library icon");
  });

  it("defines schema-v6 global storage without workspace ownership metadata", async () => {
    const [skill, contract] = await Promise.all([
      readFile(path.join(skillDirectory, "SKILL.md"), "utf8"),
      readFile(path.join(skillDirectory, "references", "storage-protocol.md"), "utf8"),
    ]);
    expect(skill).toContain("schema-v6 lifecycle");
    expect(skill).toContain("global `~/.ai-artifacts/artifacts/<artifact-id>/` collection");
    expect(skill).toContain("exact returned global `artifactDirectory`");
    expect(skill).not.toContain("workspaceRoot");
    expect(skill).not.toContain("ownership evidence");
    expect(contract).toContain("Schema v6 is the only supported lifecycle contract");
    expect(contract).toContain("~/.ai-artifacts/artifacts/<server-generated-id>/");
    expect(contract).not.toContain("workspaceRoot");
    expect(skill).not.toContain("schema-v5");
    expect(skill).not.toContain("schema v5");
    expect(contract).not.toContain("schema-v5");
    expect(contract).not.toContain("schema v5");
  });

  it("documents window selection and exact-handle reconnect routing", async () => {
    const [skill, contract] = await Promise.all([
      readFile(path.join(skillDirectory, "SKILL.md"), "utf8"),
      readFile(path.join(skillDirectory, "references", "storage-protocol.md"), "utf8"),
    ]);

    expect(skill).toContain('retry the same inspect call with `connection: { targetMode: "explicit-window", selectionToken }`');
    expect(skill).toContain('`connection: { targetMode: "artifact-window", windowInstanceId }`');
    expect(skill).toContain("complete committed connection metadata");
    expect(skill).toContain("Reconnect evaluates active windows prioritizing sole live window, validated advisory artifact-window affinity");
    expect(skill).toContain("Do not send or compare `connectionRevision`");
    expect(skill).toContain('`connection: { targetMode: "explicit-window", selectionToken }`');
    for (const field of ["schemaVersion", "windowInstanceId", "connectionRevision", "openRequestId", "source", "updatedAt"]) {
      expect(contract).toContain(field);
    }
  });

  it("always creates implementation plans and treats Proceed as immediate execution authorization", async () => {
    const skill = await readFile(path.join(skillDirectory, "SKILL.md"), "utf8");
    expect(skill).toContain('`kind: "implementation-plan"`');
    expect(skill).toContain('`nextAction.type: "execute-approved-plan"`');
    expect(skill).toContain("execute the complete approved plan immediately in the current turn");
    expect(skill).toContain("ask for another implementation confirmation");
  });

  it("defines machine-readable same-handle recovery without blind replay", async () => {
    const [skill, recovery] = await Promise.all([
      readFile(path.join(skillDirectory, "SKILL.md"), "utf8"),
      readFile(path.join(skillDirectory, "references", "recovery.md"), "utf8"),
    ]);
    expect(skill).toContain("When a lifecycle tool reports an error, read [references/recovery.md](references/recovery.md)");
    expect(skill).toContain("Keep the exact handle and never replay committed operations");
    expect(skill).not.toContain("| Error code | Required recovery |");
    expect(recovery).toContain("Read this reference only when a lifecycle tool reports an error");
    expect(recovery).toContain("type ArtifactRecoveryError");
    expect(recovery).toContain("reuseRoundToken: boolean");
    expect(recovery).toContain("useSameArtifactHandle: boolean");
    expect(recovery).not.toContain("## Directory");
    for (const code of [
      "ROUND_TOKEN_INVALID_OR_EXPIRED",
      "ROUND_TOKEN_IN_USE",
      "ROUND_TOKEN_ALREADY_CONSUMED",
      "ROUND_MISMATCH",
      "ROUND_STATE_CHANGED",
      "ARTIFACT_ALREADY_WAITING",
      "ADVANCE_ROLLED_BACK",
      "ADVANCE_COMMITTED",
      "WINDOW_NOT_FOUND",
      "WINDOW_SELECTION_REQUIRED",
      "WINDOW_SELECTION_EXPIRED",
      "WINDOW_CONNECTION_STALE",
      "WINDOW_CONNECTION_MISMATCH",
      "ARTIFACT_CONNECTION_INVALID",
      "ARTIFACT_CONNECTION_WRITE_FAILED",
      "ARTIFACT_NOT_FOUND",
    ]) expect(recovery).toContain(code);
    expect(skill).toContain("CONVERSATION_NOT_FOUND");
    expect(skill).toContain("CONVERSATION_REGISTRY_INVALID");
    expect(skill).toContain("CONVERSATION_MIGRATION_REQUIRED");
    expect(skill).not.toContain("WORKSPACE_NOT_REGISTERED");
    expect(skill).not.toContain("resolve_artifact_workspace");
    expect(recovery).toContain("inspect the exact handle before retrying");
    expect(recovery).toContain("Stop automated recovery");
    expect(recovery).toContain("Do not retry inspect/reconnect or edit lifecycle files yourself");
    expect(recovery).toContain("For resume-wait intent, keep awaiting the in-flight call");
    expect(recovery).toContain('for pure reconnect, call `inspect_artifact` with `intent: "reconnect"` without takeover');
    expect(skill).not.toContain("reconnect by waiting");
    expect(recovery).toContain("Drop the stale handle mapping and inform the user that the artifact is permanently unavailable");
  });

  it("keeps retention policy in product docs rather than the skill", async () => {
    const [skill, contract, recovery, philosophy, architecture] = await Promise.all([
      readFile(path.join(skillDirectory, "SKILL.md"), "utf8"),
      readFile(path.join(skillDirectory, "references", "storage-protocol.md"), "utf8"),
      readFile(path.join(skillDirectory, "references", "recovery.md"), "utf8"),
      readFile(path.join(skillDirectory, "..", "..", "docs", "PHILOSOPHY.md"), "utf8"),
      readFile(path.join(skillDirectory, "..", "..", "docs", "ARCHITECTURE.md"), "utf8"),
    ]);

    expect(skill).not.toMatch(/retention/i);
    expect(contract).not.toMatch(/retention/i);
    expect(recovery).not.toMatch(/retention/i);
    expect(skill).toContain("never deletes or finishes an artifact");
    expect(skill).toContain("ARTIFACT_NOT_FOUND");
    expect(philosophy).toContain("Unarchived artifacts and Work Sessions are kept regardless of age");
    expect(philosophy).toContain("[Architecture](ARCHITECTURE.md#lifetime-model)");
    expect(architecture).toContain("Only globally archived artifacts are subject to configured retention");
    expect(architecture).toContain("agentPlus.artifactRetentionDays");
    expect(architecture).toContain("artifact-ui-state.json.archivedAt");
    expect(architecture).toContain("Restore clears the archive timestamp");
  });

  it("documents artifactUrl and artifactLink as regular file links", async () => {
    const [skill, contract] = await Promise.all([
      readFile(path.join(skillDirectory, "SKILL.md"), "utf8"),
      readFile(path.join(skillDirectory, "references", "storage-protocol.md"), "utf8"),
    ]);
    expect(skill).toContain("artifactLink");
    expect(skill).toContain("regular file link");
    expect(skill).toContain("It is not a deep link; it opens `artifact.md` in a plain Markdown/text editor");
    expect(skill).toContain("Open Artifact Review");
    expect(skill).not.toContain("re-open the artifact review tab");
    expect(skill).toContain("Whenever sending an artifact link, remind the user");
    expect(skill).toContain("artifactUrl");
    expect(contract).toContain("[SKILL.md](../SKILL.md)");
  });

  it("documents conversation artifact tracking and Session bridge across create, inspect, and reconnect", async () => {
    const [skill, contract] = await Promise.all([
      readFile(path.join(skillDirectory, "SKILL.md"), "utf8"),
      readFile(path.join(skillDirectory, "references", "storage-protocol.md"), "utf8"),
    ]);

    expect(skill).toContain("## Session bridge");
    expect(skill).toContain("artifactConversationId");
    expect(skill).toContain("conversationName");
    expect(skill).toContain("session: null");
    expect(skill).toContain("CONVERSATION_NOT_FOUND");
    expect(skill).toContain("CONVERSATION_REGISTRY_INVALID");
    expect(skill).toContain("CONVERSATION_MIGRATION_REQUIRED");
    expect(skill).toContain("follow [work-session](../work-session/SKILL.md)");

    expect(skill).toContain("without returning Markdown content");
    expect(skill).toContain("### Reading artifact Markdown");
    expect(skill).toContain("Prefer native file tools");
    expect(skill).toContain("Fallback (`read_artifact`)");
    expect(skill).toContain("`artifactSha256` and `reviewRound` match the submitted values");
    expect(skill).toContain("`lineCount` and `byteSize`");
    expect(skill).toContain("sourcePath");
    expect(skill).toContain("edits");
    expect(skill).toContain("reuseRoundToken: true");

    expect(skill).toContain("the ID takes precedence and the name does not rename or create a Session");
    expect(contract).not.toContain("## Optional Work Session arguments");
  });

  it("documents sourcePath import, atomic edits[], and token-preserving recovery codes in SKILL.md and recovery.md", async () => {
    const [skill, recovery] = await Promise.all([
      readFile(path.join(skillDirectory, "SKILL.md"), "utf8"),
      readFile(path.join(skillDirectory, "references", "recovery.md"), "utf8"),
    ]);

    expect(skill).toContain("verified full `read_artifact` pagination");
    expect(skill).toContain("size/lines match the submitted `byteSize` and `lineCount`");
    expect(skill).toContain("fall back to `markdown` on `SOURCE_FILE_UNREADABLE` or `INVALID_ARTIFACT_INPUT`");
    expect(skill).toContain("`SOURCE_FILE_UNREADABLE`, `EDIT_TARGET_*`, or `INVALID_ARTIFACT_INPUT` with `reuseRoundToken: true`");
    expect(skill).toContain("replaced `oldText` covers `< ~40%`");
    expect(skill).toContain(">= 40–50%");

    expect(recovery).toContain("editIndex?: number");
    expect(recovery).toContain("matchedLines?: number[]");
    for (const code of [
      "SOURCE_FILE_UNREADABLE",
      "EDIT_TARGET_NOT_FOUND",
      "EDIT_TARGET_AMBIGUOUS",
      "EDIT_TARGET_OVERLAP",
      "INVALID_ARTIFACT_INPUT",
    ]) {
      expect(recovery).toContain(code);
    }
    expect(recovery).toContain("using the same `roundToken`");
  });

  it("documents sourcePath linking and direct Review UI Save / Sync without agent-side repo copy", async () => {
    const [skill, contract] = await Promise.all([
      readFile(path.join(skillDirectory, "SKILL.md"), "utf8"),
      readFile(path.join(skillDirectory, "references", "storage-protocol.md"), "utf8"),
    ]);

    expect(skill).toContain("artifact-source.json");
    expect(skill).toContain("**Save / Sync** button");
    expect(skill).toContain("Do not copy artifact Markdown into repository files with your own file tools");
    expect(skill).not.toContain("bind `sourcePath` from chat");
    expect(skill).toContain("tell the user the current and new linked paths and wait for confirmation");
    expect(skill).not.toContain("ask for a destination in the workspace");
    expect(contract).toContain("artifact-source.json");
    expect(contract).toContain("lastSyncedSha256");
  });
});
