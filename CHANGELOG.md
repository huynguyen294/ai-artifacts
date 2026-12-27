# Changelog

All notable changes to the **AI Artifacts** (`agent-plus`) project will be documented in this file.

Release history has been standardized and tracked starting from version **0.2.6**. Package builds prior to this version are not considered part of the official changelog.

## [2.2.0] - 2026-12-27

### Breaking Changes

- Replaced the **Just save** review submission flow in the Artifact Review header with direct Extension Host **Save / Sync** (`saveArtifactToSource`):
  - Clicking Save on an unlinked artifact opens VS Code's native `showSaveDialog`, writes `artifact.md` to the chosen location, and stores the link in `artifact-source.json` without submitting a review decision or ending an active AI waiter.
  - Clicking Save on a linked artifact displays a Save+Sync icon with live `synced` / `dirty` / `missing` status and syncs `artifact.md` directly back to the linked `sourcePath` in one click.
  - When the linked file on disk has changed externally since the last import/sync (`diskSha256 !== lastSyncedSha256 && diskSha256 !== artifactSha256`), Save prompts with **`Open Diff`** (`vscode.diff`), **`Overwrite`**, **`Save As…`**, or **`Cancel`**. Missing target files offer **`Recreate file`** (when the parent directory exists) or **`Save As…`**.
  - Historical `review-submission.json` files containing `decision: "save"` remain readable for backward compatibility.

### Improvements

- Added schema-v1 `artifact-source.json` sidecar metadata (`{ schemaVersion: 1, sourcePath, lastSyncedSha256, updatedAt }`) with fail-closed path validation (rejecting symbolic links and targets inside `~/.ai-artifacts/`) and atomic writes with Windows lock fallback.
- `create_artifact(sourcePath)` and `update_artifact(sourcePath)` now automatically link `sourcePath` in `artifact-source.json` (while `edits[]`, `markdown`, and question-only updates preserve any existing link), and `create_artifact`, `inspect_artifact`, and `update_artifact` include optional `sourcePath` in their responses when linked.
- Synchronized `skills/create-review-artifact/SKILL.md` and `references/storage-protocol.md` with the direct UI Save/Sync contract.
- Bumped numeric `MCP_VERSION` from `14` to `15` and `CREATE_REVIEW_ARTIFACT_SKILL_VERSION` (`SKILL_VERSION`) from `6` to `7` (keeping `WORK_SESSION_SKILL_VERSION = 3`) so automatic integration upgrade deploys the updated MCP runtime and `create-review-artifact` skill on startup, bumped `package.json` and root `package-lock.json` metadata to `2.2.0` (no new What's New article), and updated `README.md` with the YouTube installation video thumbnail (removing `media/getting-started-install.gif`) and Save / Sync documentation.

### Bug Fixes

- Fixed broken Mermaid diagram rendering (`Rendered Mermaid diagram` broken image) in Artifact Review when Mermaid v11 emits HTML `<br>` tags inside `<foreignObject>` labels for multiline nodes: `MermaidBlock` (`src/webview/MermaidBlock.tsx`) now serializes rendered `<svg>` elements to valid XML via `XMLSerializer` before encoding `data:image/svg+xml` URIs and falls back to the diagram error/source view on `<img>` load failure.

## [2.1.1] - 2026-12-06

### UI / Webview Improvements

- Reordered the Artifact Review topbar icon buttons from left to right to **Inspect / Connect**, **Copy Markdown**, and **Just save** (`src/webview/ReviewApp.tsx`).
- Synchronized horizontal outer padding (`20px`) and centered container width (`1200px` content area) between Artifact Review and Session Manager (`src/webview/styles.css`), removing double-padding against VS Code's default webview `body` padding and aligning the sticky topbar, utility bar, notice banner, and document card on the same vertical axes.

### Improvements

- Removed the `description` snippet field from `join_session` catalog items (`sessionCatalogAvailableItemSchema` and `resolveWorkSessionContext` in `src/shared/work-session-context.ts`) and skipped reading `artifact.md` content during catalog construction to reduce I/O and context token overhead, while retaining `ensureSafeManagedArtifactFile` validation so missing or unsafe `artifact.md` entries still resolve as `{ artifactId, unavailable: true }` and keeping UI Session Manager card snippets (`WorkSessionArtifactRow`) unchanged; synchronized `skills/work-session/SKILL.md`.
- Added quantitative `oldText` replacement thresholds to `skills/create-review-artifact/SKILL.md` and `update_artifact` input schema descriptions (`src/integration/artifact-review-mcp.ts`): prefer `edits[]` when replaced `oldText` covers `< ~40%` of the existing file (independent of added `newText` length), and prefer full replacement `markdown` for short artifacts or when replacing `>= 40–50%` of existing content, preserving runtime behavior without server-side rejection.
- Bumped numeric `CREATE_REVIEW_ARTIFACT_SKILL_VERSION` (`SKILL_VERSION`) from `5` to `6` and `WORK_SESSION_SKILL_VERSION` from `2` to `3` (alongside `MCP_VERSION = 14`) so automatic integration upgrade deploys the updated `create-review-artifact` and `work-session` skills on startup, and bumped `package.json` and root `package-lock.json` metadata to `2.1.1`.

### Bug Fixes

- Fixed an infinite sidebar refresh loop and high Extension Host CPU/RAM growth on Linux and WSL caused by unconditional `fs.chmod()` calls in `enforceOwnerOnlyDirectory()` and `enforceOwnerOnlyFile()` (`src/shared/artifact-validation.ts`). Both helpers now inspect `lstat()` first (rejecting symbolic links before any permission change) and invoke `fs.chmod()` only when the entry mode differs from `0700` / `0600`, preventing spurious `inotify` (`IN_ATTRIB`) watcher update loops on `Recent Artifacts` and `Sessions`.
- Bumped numeric `MCP_VERSION` from `13` to `14` so automatic integration upgrade deploys the updated MCP runtime bundle (`ai-artifacts-review-mcp.mjs`) containing the POSIX `chmod` fix and keeps Work Sessions runtime verification in sync on upgrade.
- Fixed multi-root workspace registry heartbeat failures (`WINDOW_NOT_FOUND`) when an unrelated workspace folder is missing (`ENOENT`), inaccessible, or uses a non-`file` URI scheme (`src/extension/workspace-registry-publisher.ts`). Each workspace folder is now resolved independently fail-closed (skipping unresolvable or non-`file` folders with a warning without aborting `publishWorkspaceSnapshot`), `activeFile.workspaceRoot` is looked up by folder URI instead of raw array index, and windows whose folders all fail resolution still publish a valid schema-v2 snapshot with `folders: []` and `activeFile: null`.

## [2.1.0] - 2026-11-21

### MCP Metadata & Skill Guidance

- Condensed `initialize.instructions` into 5 concise bullets and shortened tool and input-property descriptions across the 9 existing MCP tools (`src/integration/artifact-review-mcp.ts`, prior to adding `read_artifact`) without changing tool names, schema defaults, validation, or runtime behavior.
- Removed the stale instruction telling agents to attach a waiter on empty inspection, and fixed the `resolve_artifact_window` description to document `status` (`matched`, `selection-required`, `not-found`) and `window` instead of `focused` / `focusedWindow`.
- Added an `Inspect an exact artifact only` row to `skills/create-review-artifact/SKILL.md` for explicit inspect-only prompts (`Inspect this exact AI Artifact`, `wait: false`, omitting `intent` and `takeover`).
- Bumped numeric `MCP_VERSION` from `12` to `13`, `CREATE_REVIEW_ARTIFACT_SKILL_VERSION` (`SKILL_VERSION`) from `4` to `5`, and `WORK_SESSION_SKILL_VERSION` from `1` to `2`.

### Artifact Markdown Read & Write Optimization

- Standardized compact `ArtifactHandle` metadata across `create_artifact`, `inspect_artifact`, `update_artifact`, `wait_for_artifact_review`, `join_session` (with `artifactId`), and `read_artifact`: removed `markdown` from `inspect_artifact` and `join_session.inspection` responses and added `lineCount` and `byteSize` computed from the active or submitted round snapshot (keeping `manifest.json` schema v6 unchanged).
- Added the read-only `read_artifact` MCP tool (`readOnlyHint: true`, `idempotentHint: true`, bringing the catalog to 10 tools including Codex `REQUIRED_CODEX_ARTIFACTS_TOOLS`) with `"range"` (250 lines / 16 KiB serialized cap and UTF-8 `byteOffset` continuation), `"outline"` (200 headings / 12 KiB cap skipping YAML frontmatter and fenced code blocks), and literal `"search"` (1–50 matches / 16 KiB cap with merged context hunks and `matchedLines`), plus bounded `.artifact-update.lock` retry so concurrent round commits do not trigger false `ARTIFACT_NOT_FOUND` errors.
- Added mutually exclusive `sourcePath` (one-time copy from an existing regular UTF-8 text file `<= 2 MiB`, stripping any leading UTF-8 BOM to preserve line-1 headings) to `create_artifact` and `update_artifact`, and atomic batch `edits[]` (`{ oldText, newText, startLine?, endLine?, replaceAll? }` on original-text coordinates with CRLF/LF-normalized matching that preserves untouched bytes and line endings) to `update_artifact`.
- Preserved `roundToken` (`reuseRoundToken: true`) on pre-commit `update_artifact` errors (`SOURCE_FILE_UNREADABLE`, `EDIT_TARGET_NOT_FOUND`, `EDIT_TARGET_AMBIGUOUS` with `matchedLines`, `EDIT_TARGET_OVERLAP`, and pre-commit `INVALID_ARTIFACT_INPUT` including top-level key/type mismatches and no-op `edits[]` batches), and standardized `INVALID_ARTIFACT_INPUT` recovery responses for `read_artifact`.
- Updated `create-review-artifact` (v5) and `work-session` (v2) with Dual-path reading, `sourcePath` import, localized `edits[]` updates, and structured recovery rules, and added a silent (`notify: false`) **2.1.0** release entry to What's New (`src/content/whats-new/2.1.0.md`).
- Release `2.1.0` keeps `WORK_SESSION_REQUIRED_MCP_VERSION = 12` and schema-v6 lifecycle compatibility while bumping `package.json` and root `package-lock.json` metadata to `2.1.0`.

## [2.0.0] - 2026-11-17

Version 1.2.0 was not released; its planned changes are included in 2.0.0.

### MCP Improvements (Breaking Changes)

- Renamed `inspect_artifact_review` to `inspect_artifact` and `advance_and_wait_for_artifact` to `update_artifact`, without compatibility aliases. Added `write_artifact_feedback` for general AI-authored comments (with optional `revise` submission) and Session Waiters runtime tools (`wait_in_session`, `request_waiter_in_session`), bringing the catalog to nine tools alongside `wait_for_artifact_review` for wait-only and resume workflows.
- Added Session Waiters coordination beneath schema-v2 Work Sessions: immutable waiter records with heartbeat leases, one targeted request per wait, cross-process cancellation/cleanup, and Work Session skill guidance.
- Added optional `wait` to create and inspect, sharing the existing wait mechanism. Create and inspect default to `wait: false`; update defaults to `wait: true`. The default create/review flow returns and retains the handle before a separate wait, so cancelling review does not lose it. Inspect can wait internally without a second call; explicit create `wait: true` remains available.
- Replaced update's `noWait` option with positive `wait` and removed `artifactConversationId` from update inputs and results. Updates retain exact-handle, expected-round, one-time token and transactional commit checks. Non-waiting updates preserve existing waiters.
- Inspect returns saved comments, submissions or an explicit chat-update token immediately even with `wait: true`; it does not advance the round. If create/inspect completes before waiting fails, recovery retains the completed operation's handle and avoids duplicate commits.
- Updated Codex tool definitions and existing-configuration migration to use the new names. Reinstall the matching MCP runtime and skills through **AI Artifacts: Installer**, restart the affected AI client, and start a fresh chat.
- Aligned artifact and Work Session skills with the new API while preserving feedback, question-only, approval/save, routing and token safeguards. Non-waiting updates require a specific user or workflow request; active Session membership alone does not choose the wait mode.
- Kept common guidance in `SKILL.md`, with conditional references for AI feedback, error recovery and storage protocol details. Retention guidance remains in product documentation.

### Waiting Room

- Added **Waiting room (n)** beside **Add Artifact** in the Session Manager, with getting-started guidance when empty and active waits listed by registration order.
- Each entry shows the agent name and waiting purpose, with the full text and optional related artifact title on hover. **Stop** ends the selected wait without automatically restarting it; agents send targeted requests through MCP.
- Added scoped waiter patches, heartbeat filtering and lease-expiry refreshes so waiting-room updates preserve unsaved Instructions and unrelated Session sections.

### Artifact Search Ordering

- Search Artifact now uses the same order as Recent Artifacts: pinned first, then most recently updated, with artifact ID as the tie-breaker. Title filtering preserves this order before the 1,000-result cap. Search continues including archived artifacts.

### What's New & Tips and Upgrade Announcements

- Added **`AI Artifacts: What's New & Tips`** (`agentPlus.openWhatsNew`) and a standalone **What's New & Tips** Webview panel (`WhatsNewPanelController`, `WhatsNewApp`) with top-level **What's New** and **Tips** tabs, curated release cards (version label, optional date and `Preview content` badge, title, description, collapsed **Features** / **Bug fixes** lists, and **View more details →**), full article views with **← All updates** navigation, content-mode Markdown rendering (`MarkdownRenderer` `mode="content"`, external HTTP/HTTPS/mailto links only), and packaged PNG/GIF media support (`media/whats-new/`, no video/YouTube embeds). Release `2.0.0` ships the Work Sessions article with multi-agent demonstration GIFs and practical Work Session Tips, without a preview badge; upgrade announcements remain enabled (`notify: true`).
- Added shared pure-Node release metadata (`src/shared/whats-new-releases.ts`), strict host/webview What's New messaging (`src/shared/whats-new-protocol.ts`) with ready/visible flush gating and ACK clearing (`showVersion(version)`), and a client navigation adapter (`src/webview/whats-new-navigation.ts`).
- Added upgrade-only What's New notifications (`src/extension/whats-new-notification.ts`, `src/extension/whats-new-notification-state.ts`) using VS Code `globalState.get/update` with `whatsNew.highestObservedVersion`. Fresh installs initialize silently; a pre-existing `valid` or `invalid` integration receipt permits the exact opt-in announcement on first tracked activation. Later announcements require higher stable `X.Y.Z` versions with `notify: true`. Version persistence completes before UI; normal reloads, dismissals, downgrades, and skipped versions do not trigger catch-up/replay. **View what's new** opens the target article. Custom filesystem notification state and cross-window deduplication were removed, fixing the `vscode-userdata` storage-scheme rejection; simultaneous windows may both notify.

### Multi-Agent Work Sessions

- Added Work Sessions for organizing artifacts and shared instructions across agents and chats, with a dedicated **AI Artifacts** Activity Bar containing **Recent Artifacts** and **Sessions** views.
- Added a Session Manager with editable title and type, Markdown instructions with Save and Open Instructions File actions, and ordered **Working**, **References**, and **Archived** zones.
- Added responsive artifact grids, Markdown description snippets, search and kind filters, and menu actions for moving and reordering artifacts. Sidebar search and filters use native VS Code Quick Pick controls.
- Added global Session type management, including the default Module type, and manual creation of empty Sessions. Existing artifacts can be added to a Session's Working zone through Quick Pick.
- Added **Start a work session** to standalone artifacts: create a Session from the current artifact, open its manager, and copy a connect prompt for the AI chat. Artifacts already in Sessions expose a **Sessions** navigation button.
- Added explicit single and bulk migration from legacy v1 conversations to schema-v2 Work Sessions. Session features require MCP 12; legacy conversations remain unchanged until migration is requested.

### Separate Artifact and Session Skills

- Kept artifact creation and inspection standalone when no Session is requested. The artifact Inspect action now copies a direct inspect prompt without a New/Join dialog.
- Added the independent `work-session` skill and `join_session` MCP tool. Joining returns shared instructions and a zoned artifact catalog with exact Markdown paths; an optional artifact target reuses the existing inspection flow in the same call.
- A chat keeps one active Session at a time; multiple agents and chats can share the same Session. New artifacts default to the active Session unless explicitly requested as standalone.
- Added Session context refresh guidance: read current instructions and known artifact files directly, and refresh the catalog when discovering new artifacts or requesting the latest Session contents.
- Allowed user-requested instruction edits and artifact organization through the exact Session Markdown and layout files, while preserving membership and managed artifact lifecycle boundaries.
- Added non-waiting artifact updates through `update_artifact` with `wait: false`, when explicitly requested by the user or workflow. Direct chat updates work for both standalone and Session artifacts; creation and ordinary review-feedback processing retain their waiting flow.

### Artifact and Session Management

- Added a Settings menu in the Session Manager with **Turn off auto-open artifact** / **Turn on auto-open artifact**. The temporary pause is shared across managers in the current IDE window and resets on reload, without changing the saved IDE setting. Labels update live; enabling remains unavailable when the IDE setting is off. Existing Session actions remain in the menu.
- Added context menus, Pin, Archive, and Delete actions for artifacts and Sessions. Archived items are hidden from normal sidebar lists, remain searchable, and open with a primary Restore action.
- Added separate UI state files for Pin and Archive without changing the artifact schema. Deleting a Session preserves its artifacts; artifact deletion prunes related Session membership and layout entries.
- Added activation-time cleanup of archived Sessions using the same `agentPlus.artifactRetentionDays` setting as artifacts (default 90 days), measured from the Session Archive timestamp. Session deletion preserves artifacts, and empty active v2 Sessions remain available.
- Changed artifact retention to delete only globally archived artifacts after `artifact-ui-state.json.archivedAt` plus `agentPlus.artifactRetentionDays` (default 90 days). Unarchived artifacts, including older artifacts without UI state, are kept; Restore cancels eligibility and archiving again starts a new period. Artifact `updatedAt` no longer determines cleanup.
- Added human-readable Session ZIP export with `Instructions.md` and numbered Markdown artifacts grouped into Working, References, and Archived folders.

### Review Editor and Approval Behavior

- Added opening local file links from Artifact Review in the VS Code text editor, supporting absolute paths and local `file://` URLs. Directories and missing files report errors; external links retain their existing behavior.
- Updated the header to show the review round before the artifact kind, with native actions to edit the title and kind. The kind picker supports fixed kinds, discovered open kinds, and creation of new hyphenated kinds.
- Standardized Proceed behavior: `plan` and `implementation-plan` return `execute-approved-plan`; other fixed and open kinds return `approved` without automatic code execution.
- Review submission handling reads the current artifact kind so a type change made while an agent is waiting is reflected in the returned result and Proceed action.
- Updated application labels and native inputs to English, and added scoped Session refreshes so unrelated artifact changes do not replace instruction text being edited.

### Integration Assets and Upgrade Guidance

- Added grouped `AI Artifacts: Installer` and `AI Artifacts: Uninstall` commands with checkboxes for all seven clients and aggregate results. Installer lists all clients cleanly without running per-client readiness `check()` calls, preselects detected/saved clients, and accepts OK, Run, or Enter; Uninstall displays check status, starts empty, and accepts OK or Enter. Install prepares shared assets once without post-install `check()` calls; uninstall retains shared assets until no client still needs or may need them. Client failures do not stop the remaining selections. The earlier all-detected/per-client install/uninstall commands, Reinstall aliases, and unused legacy integration helpers were removed; the Work Sessions unsupported item and Verify guidance now point to `AI Artifacts: Installer`.
- Unified manual installation notifications (`src/extension/install-notification.ts`) for `AI Artifacts: Installer`: shows a **Reload Window** action (plus external-client restart and fresh-chat guidance) on full or partial success, shows a single error without reload on failure, and isolates view-refresh (`onDidInstall` / sidebar) errors so post-install refresh failures do not create fake installation errors. `AI Artifacts: Verify All Integrations` remains an explicit manual command owning `Ready` readiness checks.
- Updated setup, reinstall, uninstall, and missing-tool recovery documentation to use the grouped pickers, including both bundled skills and the artifact contract. Saved selections merge after successful installation and are removed per client after successful uninstall; user artifacts and Sessions remain preserved.
- Added Antigravity client support: installs `~/.gemini/config/mcp_config.json` (`timeoutSeconds: 3600`) and manages both `create-review-artifact` and `work-session` under `~/.gemini/config/skills/` via the grouped Installer/Uninstall pickers, automatic activation upgrades, independent `antigravity` receipts, and extension uninstall cleanup, without modifying user-managed Antigravity rules or permissions.
- Added single-read activation branching (`src/extension/integration-activation.ts`) and automatic activation upgrades across merged saved and detected AI clients (`~/.ai-artifacts/managed/installed-clients.json`) without suppressing notifications by legacy `globalState` fingerprints:
  - When `~/.ai-artifacts/managed/integration-version.json` is missing on activation, client detection and automatic upgrade are skipped and first-time users receive a single **Run Installer** onboarding invitation until clicked (`installer.onboardingAccepted`, persisted before opening the picker; dismissed prompts re-invite later while still missing, and the flag alone never triggers upgrades).
  - When `integration-version.json` exists (`valid` or `invalid`), that exact snapshot passes directly to `upgradeDetectedIntegrations(context, installedVersion)`. Stale shared runtime/`.agents` skills, stale client skills (Claude, Antigravity), and required MCP definition updates (including migrating Codex's standardized tool definitions) upgrade silently, empty-target and unchanged runs stay silent without freshness warnings or `setup-required` popups, and failures display a single error notification naming the failed client(s), **AI Artifacts: Installer**, and **View Installation Guide**.
- Version **2.0.0** bundles numeric MCP version **12**, `create-review-artifact` skill version **4**, and the first `work-session` skill version **1**. Artifact storage remains schema v6; package and lock metadata use `2.0.0`.
- Added independent per-target installation receipts for both skills (`~/.ai-artifacts/managed/integration-version.json`). Review skill customization remains supported; the Session skill uses the official bundled content.
- Manual install commands remain the explicit path for initial setup and configuration recovery. Whenever an automatic upgrade or manual install updates runtime assets, definitions, or skills on disk, reload the window or restart the affected AI client and start a fresh chat to load the updated MCP and skills. Uninstall removes managed skills and clears saved client selections while preserving user artifacts, Sessions, and user-managed rules.
- Updated product branding and README guidance (including optional user-managed Antigravity global rule and MCP permission guidance) for interactive review and multi-agent Work Sessions.

### AI-authored Artifact Feedback

- Added an on-demand artifact skill reference for two explicit actions: write AI comments, or write AI comments and submit them for Review (`revise`). Comment-only requests leave the waiter pending; submission delivers the AI's own feedback through the existing lifecycle.
- Limited direct writes to `comments.json` and the `revise` submission, with current-round bindings and exact file hashes. No new MCP tool, schema, conflict handling, or standalone submission of other people's comments was added.

### Preserve Active Waiters During Non-waiting Updates

- `update_artifact` with `wait: false` can commit while an existing waiter remains attached. Waiting updates and duplicate waits still reject another waiter in the same MCP process.
- All waiting lifecycle paths validate the current submitted round and issue Review tokens from that result, allowing an original wait request to receive feedback after non-waiting round advances. `expectedReviewRound` remains an attachment precondition.
- Waiters use the existing update lock to stay pending while lifecycle files are replaced, and still terminate when their artifact directory is deleted.
- Updated both skills to preserve waiters during non-waiting updates and use the submitted round and token. Wait-mode selection follows explicit user/workflow direction rather than active Session membership.
- Synchronized lifecycle documentation without changing schemas, version counters, or takeover behavior.

## [1.1.4] - 2026-11-04

### Complete Review Feedback Across MCP Clients

- Both `wait_for_artifact_review` and `advance_and_wait_for_artifact` now return the complete validated comments document for every submitted decision, including comment text and anchors, in both text JSON and `structuredContent`.
- Added `nextAction.type: "process-review-feedback"` for `revise` decisions across all artifact kinds. The directive guides agents to answer questions in chat, update Markdown only for requested changes, preserve question-only document bytes/SHA, clarify ambiguous feedback, and advance using the returned round token.
- Updated the shared MCP review flow and official skill so agents can process submitted feedback without an additional inspection just to retrieve comments. Inspect remains available for chat feedback, reconnect, and recovery.
- Added regression coverage for pending and existing submissions, feedback from advanced rounds, question-only preservation, terminal decisions, and matching text/structured results.
- Created atomic test fixture files with owner-only permissions before rename to match the runtime's POSIX permission contract.

### Integration Assets & Documentation

- Increased numeric `MCP_VERSION` from 10 to 11 and `SKILL_VERSION` from 2 to 3. Reinstall the affected integration, restart the AI client, and start a fresh chat to load the updated assets.
- Synchronized the README, architecture, philosophy, component ownership, contributor instructions, and skill contract with the complete review feedback contract.

## [1.1.3] - 2026-11-02

### Skill Customization & Independent Integration Versioning

- Added independently incremented numeric `MCP_VERSION = 10` and `SKILL_VERSION = 2` contracts. These asset versions are not SemVer and no longer use the extension package version as the reinstall trigger.
- Added `~/.ai-artifacts/managed/integration-version.json` to record verified MCP, shared `.agents`, and Claude `.claude` skill versions independently, including valid partial-install state.
- Changed upgrade notifications to report only stale integration assets and suppress only an identical `{ bundled versions, stale assets }` fingerprint. Extension-only updates with current receipts no longer request reinstall.
- Added customization-preserving skill reinstall:
  - Retains a valid user-modified YAML `description:` trigger.
  - Retains the exact contents of the `USER CUSTOM RULES` block.
  - Keeps `.agents` and `.claude` customizations independent.
  - Fails closed before replacement when target YAML or markers cannot be preserved safely.
- Kept whole-directory staged replacement, obsolete-file cleanup, verification-before-receipt commits, and rollback behavior.

### Documentation

- Added user guidance for supported skill customization, recovery, receipt locations, `Ready` semantics, and asset-version-based upgrade handling.
- Updated architecture, component ownership, contributor invariants, documentation change logs, and release-contract coverage.

## [1.1.2] - 2026-10-18

### Cline MCP Client & Claude Code Agent Skill Sync

- Added dedicated configuration driver for the Cline VS Code extension (`ClineClientDriver`):
  - Automatically manages `ai_artifacts` MCP stdio configuration in `cline_mcp_settings.json` within VS Code global storage.
  - Added Command Palette commands `AI Artifacts: Install Integration for Cline` and `AI Artifacts: Uninstall Integration for Cline`.
- Enhanced Claude Code integration (`ClaudeClientDriver`):
  - Automatically installs and syncs the `create-review-artifact` Agent Skill to `~/.claude/skills/create-review-artifact/`.
  - Verifies presence of `SKILL.md` alongside MCP configuration.
  - Cleans up skill folder upon client uninstallation and full extension uninstallation (`cleanupBaseMcpServer`), safely preserving all unrelated Claude skills.

### Documentation

- Streamlined the **Compatibility & Supported Agents** table in `README.md`, removing the redundant `Supported Features` column and standardizing MCP + Skill integration details for Claude and Cline.

## [1.1.0] - 2026-10-18

### Artifacts in Conversations & MCP server 10.0.0

- Added **Artifacts in Conversation** drawer in the review editor:
  - Quick browsing and switching between all artifacts created or reconnected in the same conversation session.
  - Real-time search filter by title or artifact ID, status badges (`Current`, `Waiting`, `Approved`, `Revised`, `Saved`), and seamless opening of selected artifacts in review editor tabs.
  - Accessible keyboard navigation with focus trap coordination.
- Upgraded MCP server runtime to **10.0.0**:
  - `create_artifact` and `inspect_artifact_review` accept optional flat fields `artifactConversationId?: string` and `conversationName?: string`.
  - Returns `artifactConversationId` on creation and inspection, and echoes `artifactConversationId` when supplied on wait and advance tools.
  - Added multi-process safe conversation registry (`~/.ai-artifacts/conversation-registry/<artifactConversationId>/`, schema v1) with file locking (`.conversation.lock`) and rollback on connection failure.
  - Added error codes `CONVERSATION_NOT_FOUND` and `CONVERSATION_REGISTRY_INVALID`.
- Provider & Extension:
  - Added `ConversationArtifactService` with bounded concurrency (`8`) and strict artifact integrity checks.
  - Added async non-blocking message queue in `ArtifactReviewProvider` separating mutations from read queries.
  - Extended retention cleanup to prune invalid/expired entries from the conversation registry.
  - Added **Open Artifact Review** to Explorer, Markdown editor, and editor-tab context menus for `artifact.md`, allowing a chat file link opened as plain Markdown to be reopened in the validated review editor.

### Documentation

- Reworked the README for a clearer onboarding flow, compatibility guidance, usage instructions, artifact search and reconnect steps, and lifecycle behavior.
- Added walkthrough GIFs for artifact creation, inline feedback, and reconnecting an existing artifact.
- Updated canonical architecture, philosophy, component maps, and agent skill contract for MCP server 10.0.0 and conversation grouping.

## [1.0.1] - 2026-09-21

### Automatic artifact retention cleanup

- Added configurable retention cleanup that permanently deletes expired artifacts when the extension activates.
- Added machine-scoped setting `agentPlus.artifactRetentionDays` (default 30 days, minimum 1) controlling the retention window based on `artifact.json.updatedAt`.
- Implemented core retention logic in `src/extension/artifact-retention.ts`:
  - Enumerates validated schema-v6 direct children of `~/.ai-artifacts/artifacts/` with concurrency bounds.
  - Skips legacy, malformed, mismatched-ID, linked, or escaped artifact entries.
  - Revalidates each candidate immediately before deletion to prevent TOCTOU races.
  - Atomically renames expired artifact directories to managed cleanup staging (`~/.ai-artifacts/managed/cleanup/<artifactId>-<uuid>/`) before recursive deletion. Per-artifact atomic rename resolves multi-window races without a global lock.
  - Drains leftover staging entries from prior crashes at the next activation.
  - Handles `EPERM`/`EBUSY`/`EACCES` errors gracefully by skipping the candidate and continuing.
- Integrated retention cleanup into extension activation (`src/extension/extension.ts`). Cleanup runs asynchronously and does not block activation or commands.
- Active MCP waiters monitoring an artifact that is deleted by retention cleanup terminate with `ARTIFACT_NOT_FOUND` (`retryable: false`, `useSameArtifactHandle: false`) instead of waiting indefinitely.
- Updated agent skill and artifact contract to document `ARTIFACT_NOT_FOUND` recovery: drop the stale handle mapping, inform the user, and do not retry, scan, or recreate.
- Added comprehensive test coverage in `test/artifact-retention.test.ts` (11 tests) and waiter termination tests in `test/review-wait-mcp.test.ts` (2 tests).

### Documentation

- Updated README, philosophy, architecture, components, contributor instructions, agent skill, and artifact contract for bounded artifact lifetime, retention cleanup mechanics, `ARTIFACT_NOT_FOUND` recovery, and long-term content preservation guidance.
- Updated version references from 1.0.0 to 1.0.1 across README, architecture, philosophy, and VSIX paths.

## [1.0.0] - 2026-09-20

### Repository migration

- Migrated repository URL to `https://github.com/huynguyen294/ai-artifacts`.

### Global schema-v6 lifecycle

- Cutt-over artifact manifest to schema-v6, removing `location.workspaceRoot` and decoupling artifact review sessions from workspace ownership.
- Upgraded the only supported lifecycle contract to schema v6 and MCP server 9.0.0. Schemas v3/v4/v5 and workspace-local lifecycles are rejected and are not live-migrated.
- Tool replacement: replaced `resolve_artifact_workspace` with `resolve_artifact_window`. Catalog contains five tools: `resolve_artifact_window`, `create_artifact`, `wait_for_artifact_review`, `inspect_artifact_review`, and `advance_and_wait_for_artifact`.
- Added canonical direct-child validation, linked-path rejection, owner-only POSIX directory/file modes, and rollback-safe create/advance behavior for global storage.

### Window-routed auto-open and regular links

- Focused-first routing: `create_artifact` and `inspect_artifact_review` automatically route to the currently focused VS Code window (or sole live window) without prior workspace resolution rituals.
- Advisory artifact-window affinity: generic reconnect prioritizes sole live window, validated advisory artifact-window affinity (matching stored connection and live in registry), and unique focused window. Stale or mismatched affinity silently falls back to focused resolution and updates the agent's cache.
- Ambiguous multi-window handling: returns `WINDOW_SELECTION_REQUIRED` with candidate summaries and single-use opaque `selectionToken` (`targetMode: "explicit-window"`).
- Bounded registry pruning: workspace registry publisher automatically prunes stale snapshots, retaining at most 10 snapshots and removing files older than 7 days. Supports folderless windows (`folders: []`).
- Added optional schema-v1 `artifact-connection.json` routing state. `artifact.json` remains identity truth; create and reconnect commit connection revisions and unique open-request IDs without changing lifecycle state.
- Replaced the comments-created/focus-gated watcher with validated `artifact-connection.json` create/change handling. Only the matching window instance opens the editor, including when unfocused; non-target windows ignore the request.
- Added bounded transient-read retry with path revalidation, successful-request dedupe, and one shared exact-handle open coordinator for watcher and command paths. Failed opens remain retryable, while same-artifact requests use single-flight behavior and `vscode.openWith` reuse/reveal.
- `agentPlus.autoOpenArtifactReview` disables automatic UI opening without preventing MCP connection commits. Explicit reconnect can rebind the exact artifact to another live window while wait/advance preserve the existing connection.
- Clarified that `artifactLink` is an RFC 8089 regular file link, not a deep link and not a guarantee that the custom editor opens.
- Removed the `.codex-artifacts` custom-editor selector.
- Added VS Code command `AI Artifacts: Search Artifact` (`agentPlus.searchArtifact`) with native Quick Pick UI, accent-insensitive title filtering, bounded concurrency safe discovery, and deterministic ordering capped at 1,000 items. Revalidates and opens selected artifacts in the active window via `ArtifactReviewOpenCoordinator`. Documented the Connect button flow to copy exact artifact handles into AI chat.

### Integration synchronization and upgrade policy

- Consolidated extension-managed runtime and workspace registry assets out of `~/.vscode/ai-artifacts/` into a dedicated `~/.ai-artifacts/managed/` subtree with explicit ownership boundaries.
- Relocated MCP runtime to `~/.ai-artifacts/managed/runtime/ai-artifacts-review-mcp.mjs` and live workspace heartbeat registry snapshots to `~/.ai-artifacts/managed/workspaces/`.
- Reinstall replaces stale MCP/skill assets from packaged source, removes obsolete skill files and legacy runtime aliases, and reports configured clients as `outdated` until shared assets are current.
- Verified install/reinstall/uninstall behavior for Codex, Cursor, Claude, Windsurf, and GitHub Copilot while preserving unrelated configuration.
- Uninstall removes `~/.ai-artifacts/managed/`, legacy `~/.vscode/ai-artifacts/`, and managed skills while deliberately retaining all user review data in `~/.ai-artifacts/artifacts/`.
- Version 1.0.0 is a hard compatibility cutoff and ships MCP 9.0.0 with the matching skill. After upgrading, reinstall all integrations, restart the AI client, and start a new chat. Rollback requires reinstalling the matching older runtime and skill; optional connection files remain preserved user artifact data.

### Documentation and validation

- Updated README, philosophy, architecture, component ownership, contributor instructions, production skill contract, and release metadata for the global v6 model, focused-window routing, and shared-filesystem support boundary.
- Added regression coverage for global path safety, POSIX permissions, schema rejection, window resolution, connection persistence, target-window create/change watching, request dedupe, regular-link encoding, five-client synchronization, and uninstall data retention.

## [0.9.3] - 2026-09-11

### Skill Copy Command & Independent Skill Verification

- **Dedicated Copy Skill Command**:
  - Registered Command Palette command `agentPlus.copyReviewSkill` with title `AI Artifacts: Copy create-review-artifact Skill Markdown`.
  - Copies the full `SKILL.md` markdown content directly to the clipboard, providing an immediate manual setup method for AI Agents that do not automatically discover global skills.
- **Independent Skill Verification**:
  - Decoupled Agent Skill verification from base MCP server script checking in `src/extension/workspace-integration-v4.ts`.
  - Added dedicated `skillAssetsAreCurrent` and `baseScriptIsCurrent` verifiers.
  - `checkAllIntegrations` independently reports `skillCurrent` alongside `baseCurrent`.
  - Updated `AI Artifacts: Verify All Integrations` notification to prioritize Skill status first: `AI Artifacts Skill (.agents): Ready. Base (.vscode): Ready. Clients: [...]`.
- **Table-Aware Codex TOML Scanner & Data Loss Prevention**:
  - Refactored `hasManagedCodexArtifactsMcp`, `withoutManagedBlock`, and `stripBlock` in `src/extension/mcp-config.ts` to use TOML table boundary detection and semantic validation instead of brittle marker string equality.
  - Fixes false-negative `missing (detected)` status for Codex when external TOML formatters or Codex CLI displace the closing marker comment.
  - Eliminates data loss risk by guaranteeing intervening TOML sections (`[mcp_servers.node_repl]`, `[desktop]`, `[plugins]`) are preserved during uninstallation or upsert operations.
- **Documentation & Verification Workflow**:
  - Updated `README.md` with the new command and the refined Verification & Troubleshooting checklist.
- **Automated Tests**:
  - Added unit tests in `test/workspace-integration.test.ts`, `test/mcp-config.test.ts`, and `test/mcp-client-drivers.test.ts` (108/108 tests passing).

### Clickable Artifact Review Link in MCP Server & Agent Chat

- **MCP Tool Response Contract Enhancement**:
  - Implemented `toArtifactFileUrl` using Node.js built-in `pathToFileURL` (`node:url`) conforming to RFC 8089 with forward-slash normalization and explicit percent-encoding for parentheses (`%28`, `%29`).
  - Implemented `formatArtifactLink` adhering strictly to CommonMark 0.31.2: sanitizes newline characters into single spaces and backslash-escapes `\`, `[`, and `]`.
  - Enhanced `artifactHandle` (used by `create_artifact` and `inspect_artifact_review`) to return `artifactUrl` and preformatted Markdown link `artifactLink`.
  - Enhanced `grantSubmittedRound` (used by `wait_for_artifact_review` and `advance_and_wait_for_artifact`) to return `artifactUrl` and `artifactLink`.
  - Enables users to click the Markdown link directly in the AI Agent chat interface to re-open the Artifact Review editor whenever a tab is closed or focus is lost.
- **Agent Skill & Contract Updates**:
  - Updated `skills/create-review-artifact/SKILL.md` instructing the Agent to output `artifactLink` in user-visible chat upon artifact creation and before transitioning to the waiting state on subsequent rounds.
  - Updated `skills/create-review-artifact/references/artifact-contract.md` documenting `artifactUrl` and `artifactLink` in the tool result contract.
- **Automated Tests & Regression Hardening**:
  - Added dedicated test cases in `test/review-wait-mcp.test.ts` verifying path encoding with `#`, spaces, parentheses, and complex titles with newlines, backslashes, and brackets.
  - Added contract verification test in `test/skill-contract.test.ts` (110/110 tests passing).

---

## [0.9.2] - 2026-09-09

### Standardized .ai-artifacts Storage with 100% Backwards Compatibility

- **Default Storage Migration**:
  - Migrated primary artifact storage directory from `.codex-artifacts/` to `.ai-artifacts/` across the core system.
  - New artifacts created via the MCP server `create_artifact` tool are stored in `.ai-artifacts/artifacts/<id>/`.
  - Zero data mutation: existing artifacts in `.codex-artifacts/` are left untouched without disruptive filesystem scanning or file moves.
- **Dual-Directory Validation (`assertArtifactDirectory`)**:
  - Updated core validation in `src/shared/artifact-validation.ts` to accept both primary `.ai-artifacts` and legacy `.codex-artifacts` directories.
  - Exported `ARTIFACTS_DIRECTORIES` containing both paths to unify validation across the extension and MCP server.
- **VS Code Extension Host & Custom Editor Integration**:
  - Updated `customEditors` contribution in `package.json` with multi-pattern selectors matching both `**/.ai-artifacts/artifacts/**/artifact.md` and `**/.codex-artifacts/artifacts/**/artifact.md`.
  - Updated `artifactReadyWatcher` in `src/extension/extension.ts` to watch comments across both directories via `**/{.ai-artifacts,.codex-artifacts}/artifacts/**/comments.json`.
- **MCP Server & Skill Contract**:
  - Updated temporary file naming in `stamp-origin.ts` to `.ai-artifacts-...tmp`.
  - Updated artifact lifecycle contract in `skills/create-review-artifact/references/artifact-contract.md` to reference `.ai-artifacts`.
  - Added comprehensive unit and integration tests verifying dual-directory validation, artifact storage, and legacy `.codex-artifacts` inspection/advancement (90 tests passing).

### MCP Client Uninstallation Engine (Dual Hook & Command Support)

- **Dual-Mechanism Uninstallation**:
  - **Extension Lifecycle Hook (`vscode:uninstall`)**: Standalone, pure Node.js uninstallation script (`dist/uninstall.cjs`) that runs automatically when the extension is uninstalled via VS Code or Cursor. It safely strips all `ai_artifacts` server configurations across all detected AI environments and purges base runtime assets (`~/.vscode/ai-artifacts/` and `~/.agents/skills/create-review-artifact/`).
  - **Manual Command Palette Commands**: Introduced `agentPlus.uninstallAllIntegrations` to cleanly remove MCP client configurations and base assets on demand while retaining the VS Code extension for artifact review. Also added fine-grained, per-editor commands:
    - `agentPlus.uninstallCopilotIntegration`
    - `agentPlus.uninstallCodexIntegration`
    - `agentPlus.uninstallCursorIntegration`
    - `agentPlus.uninstallClaudeIntegration`
    - `agentPlus.uninstallWindsurfIntegration`
- **Driver Architecture (`McpClientDriver.uninstall`)**:
  - Extended the client driver abstraction with `uninstall(): Promise<boolean>`.
  - Implemented atomic removal helper `removeJsonMcpServer` in `src/extension/mcp-clients/json-mcp-helper.ts` for Copilot, Cursor, Claude, and Windsurf JSON configuration files.
  - Implemented TOML managed-block removal `removeCodexArtifactsMcp` in `src/extension/mcp-config.ts` for Codex `config.toml`.
- **Zero Project Data Loss**:
  - Uninstallation operates strictly on external AI client configuration files and centralized user home assets (`~/.vscode/ai-artifacts/`). Workspace artifact storage (`.ai-artifacts/` and `.codex-artifacts/`) is never modified or deleted.
- **Test Coverage**:
  - Added full test coverage for all 5 drivers' `uninstall()` methods and `cleanupBaseMcpServer` (100/100 tests passing).

---

## [0.9.1] - 2026-09-09

### Product Branding and Release Automation

- Rebranded the product to **AI Artifacts - Interactive Planning & Review** (`ai-artifacts`), positioned as an interactive review layer for AI coding agents (Codex, Cursor, Windsurf, Claude, etc.).
- Added official extension brand icon at `media/icon.png` (256x256 px) with clean anti-aliased transparency for light and dark themes.
- Updated `package.json` metadata:
  - Set publisher to `huynguyen294`.
  - Added categories `AI` and `Programming Languages`.
  - Configured 10 high-value SEO keywords for the VS Code Marketplace and Open VSX Registry.
  - Removed `private: true` to unlock public distribution.
  - Added utility scripts: `clean:releases`, `publish:vscode`, and `publish:ovsx`.
- Improved packaging workflow:
  - Automated cleaning of the `releases/` directory prior to each build (`clean:releases`), guaranteeing that the folder contains exclusively the single newest version VSIX (`releases/ai-artifacts-0.9.1.vsix`).
  - Relocated historical builds to `old-releases/` and configured ignore rules in `.gitignore` and `.vscodeignore`.
- Configured automated CI/CD releases via GitHub Actions (`.github/workflows/release.yml`):
  - Triggered automatically on `v*` tag pushes.
  - Runs typechecks (`npm run check`) and all 86 unit/integration tests (`npm test`).
  - Builds and publishes a GitHub Release with the production VSIX asset attached.
- Security and VSIX optimization: added `.env*` and `old-releases/**` to `.vscodeignore` to prevent leaking environment files or bundling legacy builds.
- Comprehensive `README.md` upgrade: added an agent compatibility matrix and detailed end-to-end getting-started walkthrough.

### Multi-Client MCP Architecture and Installation

- Standardized centralized MCP runtime storage at `~/.vscode/ai-artifacts/ai-artifacts-review-mcp.mjs` and moved live workspace heartbeat snapshots to `~/.vscode/ai-artifacts/workspaces/`.
- Introduced modular MCP client drivers under `src/extension/mcp-clients/`:
  - **GitHub Copilot (VS Code)**: Automated configuration in VS Code User configuration (`Code/User/mcp.json` under the official `"servers"` key) across Windows (`%APPDATA%\Code\User\mcp.json`), macOS (`~/Library/Application Support/Code/User/mcp.json`), and Linux (`~/.config/Code/User/mcp.json`), preserving custom servers and settings.
  - **Cursor**: Automated non-destructive configuration in `~/.cursor/mcp.json`.
  - **Codex**: Automated TOML block management in `~/.codex/config.toml` using unified server name `[mcp_servers.ai_artifacts]` and `# >>> AI Artifacts review MCP >>>` markers, with automatic backwards-compatible migration of legacy `[mcp_servers.codex_artifacts]` blocks and encapsulated legacy hook cleanup.
  - **Claude Code**: Automated configuration in `~/.claude.json`.
  - **Windsurf**: Automated configuration in `~/.codeium/windsurf/mcp_config.json`.
- Unified MCP server naming: standardized server name to `ai_artifacts` across all client platforms (Codex, Cursor, Claude Code, Windsurf, GitHub Copilot).
- Stdio transport conformity for VS Code: ensured `CopilotClientDriver` and `upsertJsonMcpServer` automatically inject `"type": "stdio"` when targeting VS Code's `"servers"` container in `Code/User/mcp.json`.
- Implemented dedicated installation commands in the Command Palette:
  - `AI Artifacts: Install All Detected Integrations`: Deploys base server and configures all detected environments including VS Code / Copilot User configuration.
  - `AI Artifacts: Install Integration for GitHub Copilot`: Automatically configures VS Code User configuration (`Code/User/mcp.json`) and provisions base runtime and agent skills.
  - `AI Artifacts: Install Integration for Codex`
  - `AI Artifacts: Install Integration for Cursor`
  - `AI Artifacts: Install Integration for Claude`
  - `AI Artifacts: Install Integration for Windsurf`
  - `AI Artifacts: Copy MCP Configuration JSON`: Copies ready-to-use JSON config snippet directly to clipboard.
  - `AI Artifacts: Verify All Integrations`: Verifies and reports detailed readiness for base assets and each client.
- Implemented robust non-destructive JSON & text helper with atomic file writing (`.tmp` staging with retry and copy fallback) and cross-platform path normalization (`normalizePathForComparison`).
- Preserved repository artifact isolation: repository-level `.codex-artifacts` directory naming and schema v4 contracts remain 100% unchanged.

---

## [0.9.0] - 2026-09-08

### Workspace Resolution and Create Contract

- Added read-only `resolve_artifact_workspace` tool; searches exact-path, exact-name, or similar-name in the fresh focused registry and returns candidate name/paths with an opaque selection token. The skill automatically picks uniquely high-confidence candidates and prompts the user only when ambiguous.
- Normalized separators in search queries so `agent plus`, `agent-plus`, and `agent_plus` match identically. In multi-root workspaces without a match, returns all fresh folders for the same context with `matchMode: "all-available"`; `not-found` strictly indicates an empty fresh scope.
- If a VS Code context contains exactly one folder, the resolver immediately returns `matchMode: "matched"` with `match: "single-folder"` even if the query differs, relieving agents from inferring folder cardinality outside MCP.
- Prevented merging folders across different VS Code windows. When multiple active contexts exist without a unique focused window, MCP fails with `WORKSPACE_CONTEXT_AMBIGUOUS`; duplicate snapshots of the same context are consolidated.
- Reduced create evidence to two explicit types: `tagged-file` and `resolved-workspace`. The resolver token proves the candidate belongs to the fresh focused scope.
- Selection tokens expire after 10 minutes, are consumed only upon successful creation, and bind to candidate and registry contexts; `create_artifact` revalidates registration, focused scope, canonical root, and tagged-file containment before mutation.
- The official skill always sends `kind: "implementation-plan"`; artifact schema remains v4 and MCP retains the required `kind` field for protocol compatibility.

### Skill Orchestration and Reconnect Safety

- Added the resolver to the tool-availability contract; verified once when starting a chat lifecycle unless tools become unavailable, MCP restarts, or a new chat begins.
- Positioned workspace resolution prior to all project actions: when no file is tagged, `resolve_artifact_workspace` is the only MCP tool allowed before reading the contract; the skill may not scan folders, read instructions/docs/source, or draft artifacts before establishing a trusted workspace.
- Once a workspace is selected, the skill reads `artifact-contract.md` before inspecting files or calling remaining lifecycle tools.
- Enforced request/workspace-to-handle mappings for multi-artifact conversations; recency heuristics and post-create resolver calls are disallowed.
- Added an intent decision table distinguishing pure reconnects, saved feedback inspections, and explicit chat updates. Unclear intents or handles require user confirmation before speculative takeover.
- Preserved Case F/H invariants: pure reconnects reattach to the exact handle and round; Proceed executes `execute-approved-plan` immediately within the same turn.

### Structured Lifecycle Recovery

- Enhanced lifecycle errors with human-readable descriptions alongside structured metadata: `code`, `retryable`, `expectedNextTool`, `reuseRoundToken`, `useSameArtifactHandle`, and optional `currentReviewRound`.
- Differentiated invalid/expired tokens, in-use tokens, consumed tokens, round mismatches, state changes, active waiters, confirmed rollbacks, cancellations, and workspace unavailability.
- Tokens may only be reused when MCP confirms pre-commit state and `reuseRoundToken: true`; uncertain states re-inspect the exact handle without replaying previous mutations.
- Bumped extension to `0.9.0` and MCP server to `6.0.0`; synchronized installer approvals, skills, contracts, documentation, and regression tests.
- Final validation: typecheck pass, 76/76 tests pass across 12 test files, and full production build pass.

---

## [0.8.0] - 2026-09-06

### Explicit Chat Updates on Empty Rounds

- Extended MCP tool `inspect_artifact_review` with parameters `intent: "explicit-chat-update"` and `expectedReviewRound`.
- Granted `chat-update` round tokens when users request artifact edits directly in chat while the round has no saved comments or submissions.
- Rejected `explicit-chat-update` if comments or submissions already exist on disk, preventing accidental feedback loss or corrupting Proceed/Just save lifecycles.
- Validated `expectedReviewRound` before takeover and revalidated after takeover, preventing stale requests from canceling active waiters.
- Mandated that `advance_and_wait_for_artifact` with `chat-update` tokens supply replacement `markdown` with a different SHA, preventing empty advances.
- Preserved fail-closed mechanics: standard `inspect_artifact_review` calls on empty rounds issue no token, ensuring pure reconnects reattach to the same round without data mutations or round increments.
- Updated `create-review-artifact` skill and contract to separate Pure reconnects, Saved comment inspection, and Explicit chat updates.
- Bumped extension to `0.8.0` and MCP server to `5.1.0`.
- Synchronized `package-lock.json`, README, component docs, and regression coverage for lifecycle and keyboard behavior.
- Final validation: typecheck pass, 67/67 tests pass across 12 test files, and full production build pass.

### Webview UX

- Supported pressing **Enter** in the review popover (`SelectionCommentPopover`) to quickly submit comments (`Shift + Enter` for newlines).
- Added IME composition checks (`!event.nativeEvent.isComposing`) to prevent accidental submissions during multilingual typing.
- Added automatic text wrapping (`overflow-wrap: anywhere; word-break: break-word;`) across comment inputs and detail drawers.

---

## [0.7.0] - 2026-08-31

### Breaking MCP API

- Removed `create_and_wait_for_artifact` and `update_and_wait_for_artifact`; replaced with four distinct tools: `create_artifact`, `wait_for_artifact_review`, `inspect_artifact_review`, and `advance_and_wait_for_artifact`.
- Bumped extension to `0.7.0` and MCP server to `5.0.0`.
- Preserved artifact schema v4; existing artifacts require no migration; schema v3 remains read-only.

### Chat Escape and Reconnect

- Decoupled durable artifact data from ephemeral waiters following `artifact lifetime > waiter lifetime > chat-turn lifetime`.
- Enabled chat escape: users can save comments and ask the AI to "read the review" without clicking the Review button. The AI takes over the waiter, inspects comments, answers questions in chat, updates the artifact if requested, and starts a new round.
- Unified feedback policies between Review button submissions and in-chat review requests.
- Stopped generating `Review responses` inside the artifact; conversational answers belong exclusively in chat.
- Question-only feedback increments review rounds and resets processed comments while preserving the exact bytes and SHA of `artifact.md`.
- Proceed and Just save conclude rounds without deleting artifacts. Proceed on `plan` or `implementation-plan` returns runtime directive `execute-approved-plan` authorizing immediate execution in the same turn.
- Enforced exact `artifactDirectory` handles; prohibited latest-artifact heuristics and working directory inferences.

### Waiter Ownership and Round Tokens

- Replaced active-waiter sets with an explicit registry tracking request keys, review rounds, `AbortController`, and settled states.
- Unified JSON-RPC cancellation and takeover detach semantics without mutating persistent files.
- Generalized update tokens into in-memory, single-use, 1-hour expiring round tokens bound to artifact, session, round, and document/comment hashes.
- Allowed inspections to issue tokens from saved comments prior to `review-submission.json`.
- Tokens are consumed strictly after successful transaction commits.

### Verification

- Added regression coverage for detached creation, default Review flows, cancellation/reattach, non-racing takeovers, inspection prior to submission, question-only SHA preservation, exact-state token rejection, MCP restarts, concurrent consumption, rollback, and Windows editor locks.
- `npm.cmd run check`, all 57 tests, and `npm.cmd run build` passed.

---

## [0.6.1] - 2026-08-29

- Restored strict workspace evidence gates; disallow `package.json`, project markers, cwd, or folder order from establishing workspace roots independently.
- Upgraded workspace registry to schema v2 with focused-window and active-file contexts.
- Enforced typed `workspaceEvidence`; MCP fails closed before mutation on multi-root ambiguity.
- Streamlined `Review responses` to contain only the immediate preceding round's answers.
- Added regression tests for multi-root ambiguity, active-file evidence, explicit user paths, focused-window scoping, and skill contracts.

---

## [0.6.0] - 2026-08-29

### MCP-Owned Lifecycle

- Replaced creation hooks and App Server trust flows with two MCP tools: `create_and_wait_for_artifact` and `update_and_wait_for_artifact`.
- MCP server generates artifact IDs/sessions, commits schema v4, awaits decisions, and updates `artifact.md` within the originating tool call.
- Used single-use in-memory update tokens bound to artifact/session/round with transactional rollback and Windows editor-lock fallbacks.

### Workspace Boundary

- Extension host publishes registry heartbeats for currently active `workspaceFolders`; MCP requires exact valid canonical roots.
- Blocked stale/unregistered workspaces, unnested root registrations, path escapes, and symlink/junction storage.

### Review Semantics

- **Proceed** on `implementation-plan` grants immediate execution authority in the same turn.
- In-artifact Q&A answers append to `Review responses` at the document bottom for review in subsequent rounds.

---

## [0.5.0] - 2026-08-29

### Markdown Viewer

- Replaced custom renderer with `react-markdown`, `remark-gfm`, and unified remark AST source positions.
- Supported nested lists, task lists, tables, links, inline formatting, code blocks, and Mermaid diagrams.
- Used fine-grained Shiki bundles for syntax highlighting; lazy-loaded Shiki and Mermaid.
- Automatically matched VS Code light, dark, and high-contrast themes.

### Contextual Review

- Displayed comment composer using Floating UI popovers anchored to selected text.
- Replaced static sidebar with collapsible comments drawer navigating directly to highlighted passages.
- Styled `Review (N)` button showing comment counts; `Proceed` remains primary throughout the review.
- Prevented false cross-block selections and compacted padding for improved reading space.

### Security and Verification

- Disabled raw HTML/MDX execution, blocked unsafe URLs and remote images, routed external links through the VS Code host.
- Maintained nonce-based CSP; Shiki tokens rendered via React, Mermaid strict SVG rendered inside data-image contexts.

---

## [0.4.3] - 2026-08-29

- Disallowed using agent cwd, `environment_context`, or the first workspace folder as the active folder.
- Enforced explicit UI/path signals verified against workspace contents; prompted users when missing.

---

## [0.4.2] - 2026-08-29

- Automatically activated Artifact Review for requests creating, viewing, or updating plans, even without the word "artifact".
- Differentiated `implementation-plan` from standard `plan`.

---

## [0.4.1] - 2026-08-29

- Added fallback for updating `artifact.md` when Windows file locks prevent renaming open files.
- Enforced evidence-based workspace determination in skills.

---

## [0.4.0] - 2026-08-28

### Breaking Changes

- Upgraded to `schemaVersion: 3` and `.codex-artifacts/artifacts/<id>/artifact.md` layout.
- Retained identical artifact IDs across review rounds; updated files in place rather than generating replacement artifacts.
- Removed runtime operations `replace`, `replacesArtifactId`, and `.trash` directories.
- Renamed skill to `create-review-artifact` and MCP tools to `wait_for_artifact_review` and `update_artifact`.

### Artifact Lifecycle

- Added `reviewRound`, `updatedAt`, and round-aware comment/submission bindings.
- MCP server issued single-use update tokens and committed transactions with rollback support.

---

## [0.3.0] - 2026-08-28

### Breaking Changes

- Upgraded artifact protocol to `schemaVersion: 2`; deprecated version 1.
- Separated `location.workspaceRoot` from `origin.codexCwd`, enabling multi-root workspace review.
- Standardized `artifact.json` and `plan.md` creation using single `apply_patch` operations.

---

## [0.2.7] - 2026-08-28

### Bug Fixes

- Removed premature `Plan saved` notification upon selecting **Just save**.
- Tightened MCP submission validation: re-checked `schemaVersion`, `artifactId`, plan hashes, and comment structures before returning decisions.
- Corrected copy icon colors: green checkmark upon success; red reserved for delete operations.

---

## [0.2.6] - 2026-08-28

### Topbar UI

- **"Proceed" Button** _(Primary green, rightmost)_: Approves plans and requests immediate execution.
- **"Review" Button** _(Replaced "Request revision")_: Enabled when comments exist; sends feedback back to AI agents.
- **"Just save" Button** _(Ghost style)_: Saves plans to workspace without code execution.
- **Copy Markdown Button**: Copies raw Markdown to clipboard with 2-second success confirmation.

### Core & MCP Upgrades

- Resolved submission hash verification discrepancies in `review-wait-mcp.mjs`.
- Expanded `contracts.ts` with `"save"` decision and `markdown: string` in `ReviewState`.
- Relaxed comment deletion requirements when approving or saving.
