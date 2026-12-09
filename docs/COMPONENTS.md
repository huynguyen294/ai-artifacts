# Components and Responsibilities

This document describes the technical components in the current AI Artifacts review and Work Session workflows. It explains what each component owns, how components communicate, and which responsibilities must remain outside each boundary.

It complements the existing documentation:

- [PHILOSOPHY.md](./PHILOSOPHY.md) defines product intent, usage situations, UX principles, product boundaries, and the meaning of **Review**, **Proceed**, and **Save / Sync to file**.
- [ARCHITECTURE.md](./ARCHITECTURE.md) defines the high-level topology, ownership boundaries, and safety constraints.
- This file is the component-level responsibility reference: **which technical component is responsible for what**.

## Component overview

The product capabilities map to the technical components as follows:

| Product capability | Supporting components | Responsibility boundary |
| --- | --- | --- |
| Review and refine one request | Artifact skill, MCP lifecycle, review provider/store, Markdown pipeline and Review webview | The agent authors and synthesizes the document; the product makes it readable and reviewable. No Work Session is required. |
| Organize work and reuse context | Session registry/provider, Session Manager, Work Session skill and MCP Session access | The manager provides a document overview for people; Instructions and the catalog guide agents to relevant saved context. One agent is sufficient, and chat transcripts are not transferred. |
| Coordinate agents | Session Instructions, Work Session skill, MCP Session wait/request delivery and artifact feedback | Agents follow the user's roles and handoff rules. The manager need not remain open; Waiting room only exposes active waits. Review methods and quality judgments remain with the user and agents. |

```mermaid
flowchart LR
    User[User]
    Agent[Supported AI client / agent]
    Skill[Create Review Artifact Skill]
    SessionSkill[Work Session Skill]
    SessionProvider[Work Session Provider]
    SessionFiles[Session Metadata, Instructions, Layout and Memberships]
    MCP[Artifact Review MCP]
    Registry[Workspace Registry]
    Files[Artifact Files]
    Extension[VS Code Extension Entry]
    Provider[Artifact Review Provider]
    Store[Artifact Store]
    Webview[Review Webview]
    Markdown[Markdown Review Pipeline]
    Installer[Integration Manager]
    Shared[Shared Contracts and Validation]

    Agent --> Skill
    Skill --> MCP
    Agent --> SessionSkill
    SessionSkill --> MCP
    MCP --> SessionFiles
    Extension --> SessionProvider
    SessionProvider <--> Webview
    SessionProvider --> SessionFiles
    Extension --> Registry
    MCP --> Registry
    MCP --> Files
    Extension --> Provider
    Provider --> Store
    Store --> Files
    Provider <--> Webview
    Webview --> Markdown
    User --> Webview
    Installer --> Skill
    Installer --> SessionSkill
    Installer --> MCP

    Shared -. schemas .-> MCP
    Shared -. schemas .-> Store
    Shared -. messages .-> Provider
    Shared -. messages .-> Webview
```

The core responsibility split is:

| Component                | Primary responsibility                        | State or resources it owns                                                   |
| ------------------------ | --------------------------------------------- | ---------------------------------------------------------------------------- |
| Artifact skill           | Agent-side artifact lifecycle and chat policy | Exact artifact handles, complete proposed Markdown, and current tool result |
| Work Session skill       | Shared Session context across related requests | One active Session ID, current Instructions and catalog paths, separate from review handles |
| Artifact Review MCP      | Artifact persistence, routing, and waiters     | Artifact creation, connection commits, waiter registry, grants, transactions |
| Workspace Registry       | Evidence of currently open VS Code workspaces | Short-lived, per-window workspace snapshots                                  |
| Work Session Registry    | Work Session organization and zones           | Schema-v2 metadata, instructions.md, layout.json zones, registered artifact indexes, and global session types |
| Artifact file protocol   | Persistent lifecycle and routing communication | Manifest, Markdown, comments, decision, and optional connection state         |
| Extension entry          | VS Code activation and composition            | Commands, watchers, Activity Bar views, activation onboarding, auto-upgrade & What's New triggers, and panel/provider registration |
| Artifact Review Provider | Webview/extension orchestration               | One custom-editor session, submission guard, and its subscriptions        |
| Work Session Provider    | Work Session management orchestration         | `agentPlus.workSession` custom readonly editor, scoped patches, per-session panel state, and host actions |
| What's New panel & notifications | Standalone release viewer & upgrade alerts | `agentPlus.whatsNew` panel controller, navigation handshake, upgrade-only controller, and VS Code `globalState` version history |
| Artifact Store           | Trusted artifact persistence adapter          | Validated review state, comments, and submission writes                      |
| Review Webview, Session & What's New | Human review, Work Session management & updates | Ephemeral UI state, `ReviewApp`, `SessionApp`, `WhatsNewApp`, and typed user intent |
| Markdown review pipeline | Document rendering and comment anchoring      | Parsed blocks and rendered annotations (plus external-only `mode="content"`) |
| Shared contracts & metadata | Cross-process protocol and release metadata | Schemas, types, filenames, binding rules, `whats-new-releases`, and `whats-new-protocol` |
| Integration manager      | Installation, upgrade, and verification       | Extension-managed MCP runtime, both skills, saved client selections, version receipts, and supported-client configuration |

The governing lifetime relationship is `artifact lifetime > waiter lifetime > chat-turn lifetime`. Only globally archived artifacts are subject to configured retention (`agentPlus.artifactRetentionDays`), measured from `artifact-ui-state.json.archivedAt`; expired archived artifacts are permanently deleted when the extension activates. Missing UI state or `archivedAt` preserves the artifact regardless of age. Artifact files persist across cancellation, takeover, chat completion, and MCP restart. The MCP waiter registry is temporary process state, while the skill retains the exact artifact handle needed to inspect or reconnect that persistent state.

## 1. Agent skills

**Source**

- [`skills/create-review-artifact/SKILL.md`](../skills/create-review-artifact/SKILL.md)
- [`skills/create-review-artifact/references/storage-protocol.md`](../skills/create-review-artifact/references/storage-protocol.md)
- [`skills/create-review-artifact/references/recovery.md`](../skills/create-review-artifact/references/recovery.md)
- [`skills/work-session/SKILL.md`](../skills/work-session/SKILL.md)

**Responsibilities**

- Decide whether an explicit user request should create/update an artifact, inspect saved feedback, or reconnect an exact artifact.
- Keep lifecycle handling in the artifact skill and use its short Session bridge for optional arguments. No active Session means standalone; active S supplies `artifactConversationId: S` by default, except for explicit standalone, which preserves S. Explicit New supplies `conversationName` without the old ID.
- Produce one complete Markdown document.
- By default, call `create_artifact` directly; the MCP server automatically targets the currently focused live VS Code window (or sole live window).
- When multiple windows exist and focus is ambiguous, handle `WINDOW_SELECTION_REQUIRED` and retry with `connection: { targetMode: "explicit-window", selectionToken }`.
- Call `resolve_artifact_window` when proactive window discovery or candidate inspection is needed before creation.
- Call `create_artifact` with a chosen kind, complete Markdown and `wait: false`; retain its returned handle/Session/connection and share the link before calling `wait_for_artifact_review`, unless creation without review was requested. If create explicitly uses `wait: true`, process its returned review result without a second wait.
- Interpret the returned decision.
- Apply one feedback policy to submitted `revise` and chat-inspected comments: answer questions visibly, update Markdown only for requested changes, and advance unchanged Markdown for question-only rounds.
- For explicitly requested AI-authored feedback, call `write_artifact_feedback` to write the AI's own general comments and optionally create a `revise` submission using the artifact skill's reference, without taking over or starting a waiter.
- For chat escape, inspect the exact interrupted handle with takeover before applying that shared policy.
- For an explicit chat update on an empty round, inspect the exact handle with `intent: "explicit-chat-update"`, replace the Markdown, and advance without requiring a UI comment or Review submission.
- For update, select `wait: false` only on explicit user or workflow direction; active Session membership alone is insufficient. Treat `waited: false` as a committed round, preserve existing waiters and continue authorized work without fetching absent feedback. Update has no Session UUID argument/output.
- Use `inspect_artifact(wait: true)` to inspect and wait on an empty round without advancing. Read-only/reconnect inspection uses `wait: false`; ambiguous exact handles require clarification.
- Use the intent decision table before reconnect/inspection/chat update and never takeover when the intent or exact handle is ambiguous.
- Reconnect only through `inspect_artifact` on the exact handle. Ambiguous window reconnect retries inspect with the selected `connection.selectionToken`.
- Follow structured lifecycle recovery metadata and retain exact handles. On `CONVERSATION_NOT_FOUND`, `CONVERSATION_REGISTRY_INVALID`, or `CONVERSATION_MIGRATION_REQUIRED`, retain active context and follow Session recovery. Never silently clear an ID, create a replacement Session, retry standalone, or replay an uncertain update.
- For `approve` on `plan` or `implementation-plan`, obey `execute-approved-plan` immediately; for other fixed or open kinds, acknowledge `approved` and conclude review without automatic implementation.
- For `save`, ask for a destination and copy the Markdown without performing the proposed work.

**Does not own**

- Artifact IDs, review session IDs, or round numbers.
- Lifecycle-file creation, edit, or repair in skills.
- Direct comment or submission file writes outside MCP tools.
- Token creation or validation.
- Waiter ownership, cancellation, or takeover mechanics.

The skills must never directly create or edit artifact lifecycle files, including `artifact.md`, `artifact.json`, `comments.json`, `review-submission.json`, and `artifact-connection.json`.

**Work Session skill responsibilities**

- Require `join_session` for Session entry/refresh (and use `wait_in_session` / `request_waiter_in_session` only when participating in the Session waiter workflow); the artifact skill requires only its six artifact tools. Keep at most one active Session per chat, adopting New/Join/switch context only after success. Memberships do not choose the active Session, and the MCP stores no per-chat active ID.
- Cache Instructions returned by `join_session` and refresh `SessionContext` via `join_session` (or reload `instructionsPath` directly on explicit reload/missing cache). Session-bound `create_artifact` and `inspect_artifact` return a lightweight `SessionHandle` (`sessionId`, metadata, `sessionDirectory`, `instructionsPath`, `layoutPath`) without `instructions` content or `catalog`. Before each related task, check the cached role, required onboarding, and workflow step. AI may edit the exact `instructionsPath` only when explicitly requested; it may also move or reorder existing Session members in `layoutPath` (or the sibling `layout.json` inside `sessionDirectory`) when Session organization is requested, following the skill's read/write/refresh rules. Metadata, membership files, and artifact lifecycle files remain outside direct agent edits.
- Refresh the catalog via `join_session` before selecting artifacts for latest/recent/current-overview requests (or after creating/linking/reordering when an updated catalog is needed), even when an old path is known. Otherwise read known exact artifacts' current Markdown directly; unknown targets require a current catalog from `join_session`, and ambiguity requires clarification. Reuse fresh context already returned for the same request.
- Replace the active catalog after successful `join_session` results; never merge old snapshots. Adopting a `SessionHandle` from `create_artifact` or `inspect_artifact` updates the active ID/paths while keeping cached `instructions`/`catalog` for the same Session. Preserve review handles separately. A standalone `session: null` does not clear an active Session.
- Delegate artifact update token/commit/result handling to the artifact skill. Updates wait by default; select non-waiting mode only on explicit user or Instructions/workflow direction, never from Session membership alone. A non-waiting update returns no new Session context; retain the active context and record the new artifact round separately.
- Join-only reads context without takeover, artifact inspection, routing, waiters, or tokens. Explicit Join with artifact uses the shared inspect core; normalize `inspection` before applying the artifact skill.
- Retain exact Session identity and paths in requested handoffs. No background watcher pushes changes into chat. Session entry and Instructions do not independently authorize unrelated actions.

## 2. Artifact Review MCP

**Source**

- [`src/integration/artifact-review-mcp.ts`](../src/integration/artifact-review-mcp.ts)
- Session Waiters runtime loop: [`src/integration/session-waiter-runtime.ts`](../src/integration/session-waiter-runtime.ts)

**Responsibilities**

- Expose one window resolver, six artifact lifecycle/read tools, and three Session tools (numeric MCP version 14):
  - `resolve_artifact_window`
  - `create_artifact`
  - `wait_for_artifact_review`
  - `inspect_artifact`
  - `read_artifact`
  - `update_artifact`
  - `write_artifact_feedback`
  - `join_session`
  - `wait_in_session`
  - `request_waiter_in_session`
- Validate tool arguments, artifact kind, title, and Markdown size.
- Group fresh window candidates and issue short-lived, single-use window selection tokens.
- Generate the artifact ID and `reviewSessionId`.
- Create a schema-v6 artifact beneath the global per-user collection at review round 1.
- Manage schema-v2 Work Sessions beneath `~/.ai-artifacts/conversation-registry/<sessionId>/`: support standalone create/inspect (default when no session params are passed), accept optional `artifactConversationId` or `conversationName`, handle preflight migration checks for legacy v1 conversations (`CONVERSATION_MIGRATION_REQUIRED`), rollback session registration if connection commits fail, serve read-only session inspection via `join_session`, and run Session Waiters coordination via `wait_in_session` / `request_waiter_in_session` (shared `proper-lockfile` `.coordination.lock`, immutable waiter records with `fs.utimes` `mtime` heartbeats, single-winner request delivery/claim commits, and isolated `sessionWaiterToolError` codes). The Session Manager reads active waiters and stops individual waits through the shared store.
- Select the focused live target window (or explicit selection token), atomically commit connection state, and return the persistent artifact handle plus connection metadata before attaching any waiter.
- Attach one transient tool call to `review-submission.json`, or return an existing submission immediately.
- Detect a submission through filesystem watching with periodic polling as a fallback.
- Validate that the submission belongs to the same schema, artifact, session, round, Markdown hash, and comments hash.
- Return the complete validated comments document for every submitted decision from either waiting tool, identically in text JSON and `structuredContent`; `revise` also returns a `process-review-feedback` next action for any artifact kind.
- Reserve at most one live waiter per canonical artifact directory and let cancellation/takeover detach it without touching lifecycle files.
- Inspect validated artifact metadata (`lineCount`, `byteSize`, without `markdown`), comments, and optional submission even when no Review submission exists, and serve pure read-only `read_artifact` (`range`, `outline`, `search`) slices.
- For explicit reconnect, re-evaluate target window routing and atomically commit a new revision/open-request ID without changing lifecycle state.
- Grant in-memory, single-use, one-hour round tokens after submitted `revise` or a consumable chat inspection.
- Bind tokens to artifact/session/round plus artifact, comments, and submission hashes/presence.
- Transactionally preserve or update Markdown (via atomic `edits[]`, full `markdown`, or `sourcePath` copy that also updates `artifact-source.json`, preserving `roundToken` on pre-commit validation/match errors), increment `reviewRound`, reset comments, remove the previous submission, and wait for the next decision.
- Consume the token only after a successful commit; leave a newly committed round detached if its waiter is cancelled.
- Roll back a failed round transition.
- Return additive machine-readable recovery metadata for token, round, state, waiter, transaction, Session, and window-selection failures while preserving readable error text.

**Owns and may write**

- Initial `artifact.json`, `artifact.md`, `comments.json`, and `artifact-connection.json`.
- Conversation registry manifests and artifact registration entries under `~/.ai-artifacts/conversation-registry/`.
- Connection revisions and `.artifact-connection.lock` for create/reconnect commits.
- New-round Markdown, manifest, and empty comments state.
- AI-authored general `comments.json` updates and optional create-once `revise` `review-submission.json` writes via `write_artifact_feedback`.
- Temporary staged files, backups, and `.artifact-update.lock`.
- In-memory active waiter registry and round-token grants.

**Does not own**

- User-interface state.
- Comment authoring or the user's decision.
- Extension commands or custom-editor behavior.
- Direct implementation of an approved plan.

## 3. Workspace Registry

**Source**

- Publisher: [`src/extension/workspace-registry-publisher.ts`](../src/extension/workspace-registry-publisher.ts)
- Contract and resolver: [`src/shared/workspace-registry.ts`](../src/shared/workspace-registry.ts)
- Active window routing: [`src/shared/window-routing.ts`](../src/shared/window-routing.ts)

This component has two cooperating halves.

### Registry publisher

The VS Code extension publishes:

- Canonical paths for currently open workspace folders, resolved independently fail-closed (skipping non-`file` URI schemes and unresolvable folders with a warning without aborting snapshot publication).
- Window focus state.
- Active file and its owning workspace when available, matched by folder URI rather than array index (`null` if the active editor's folder fails resolution).
- A unique extension-window instance ID.
- Snapshot creation and expiration timestamps.

It refreshes on workspace, active-editor, or focus changes and also sends a periodic heartbeat. It removes its snapshot when disposed.

### Registry resolver

The MCP-side resolver:

- Reads only fresh, schema-valid snapshots.
- Preserves each fresh snapshot as a window group with stable instance ID, focus hint, snapshot context, and folder candidates.
- Uses `src/shared/window-routing.ts` for window candidates, query matching, and single-use selection tokens. Create targets the sole live or unique focused window unless an explicit token selects one.
- Generic reconnect prioritizes sole live window, validated advisory artifact-window affinity, then unique focused window. Ambiguity returns `WINDOW_SELECTION_REQUIRED` before mutation; focus is not artifact ownership or authorization.
- Validates token identity, expiry, and current window state. Artifacts are global and contain no workspace ownership field; exact artifact identity and path safety are checked separately.

Retained workspace-evidence helpers in `workspace-registry.ts` are not the active create/reconnect ownership contract.

**Does not own**

- Artifact content or review state.
- Artifact selection based on cwd, folder order, package markers, untagged active files, or recency.
- Persistent workspace configuration.

The registry supplies current window and folder facts for routing; it neither establishes artifact workspace ownership nor decides when an artifact should be created.

## 4. Artifact file protocol

**Source**

- Filenames: [`src/shared/artifact-files.ts`](../src/shared/artifact-files.ts)
- Schemas: [`src/shared/contracts.ts`](../src/shared/contracts.ts)
- Binding validation: [`src/shared/artifact-validation.ts`](../src/shared/artifact-validation.ts)

Each artifact is a direct child of the global per-user collection:

```text
~/.ai-artifacts/artifacts/<artifactId>/
├── artifact.json
├── artifact.md
├── comments.json
├── review-submission.json   # exists after submission
├── artifact-connection.json # optional schema-v1 UI-routing state
├── artifact-ui-state.json # optional Pin/Archive state; archivedAt drives retention
├── artifact-source.json   # optional schema-v1 linked source path & sync SHA-256
├── .artifact-connection.lock # temporary during create/reconnect routing commit
└── .artifact-update.lock   # temporary during a round update

~/.ai-artifacts/conversation-registry/<artifactConversationId>/
├── conversation.json      # schema-v2 Session metadata
├── instructions.md        # effective Instructions (empty when absent)
├── layout.json            # optional schema-v1 zone ordering
├── registered-artifacts/   # per-artifact index entries
│   └── <artifactId>.json
├── waiters/                # Phase 1 Session Waiters active records + .coordination.lock
│   ├── .coordination.lock
│   └── <waitId>.json
└── waiter-requests/        # Phase 1 one-shot targeted waiter requests
    └── <waitId>.json
```

| File                     | Responsible writer                                         | Responsibility                                                                                     |
| ------------------------ | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `artifact.json`          | MCP                                                        | Identify the artifact and bind kind, title, reviewSessionId, timestamps, and current round; no Work Session membership field |
| `artifact.md`            | MCP                                                        | Store the complete Markdown for the current round                                                  |
| `comments.json`          | Artifact Store (user comments); MCP (`write_artifact_feedback` for general AI feedback; round resets) | Store comments and bind them to the current artifact hash and round                    |
| `review-submission.json` | Artifact Store; MCP (`write_artifact_feedback` for create-once `revise`) | Record the immutable `revise`, `approve`, or `save` decision for one round                         |
| `artifact-connection.json` | MCP                                                      | Store only target window, connection revision, open-request ID, source, and timestamp              |
| `artifact-ui-state.json` | Extension via user Pin/Archive/Restore actions | Optional Pin/Archive state; `archivedAt` starts retention, Restore removes it, and missing state means unarchived |
| `artifact-source.json` | MCP (`create_artifact`/`update_artifact` with `sourcePath`) and Extension (`saveArtifactToSource`) | Optional schema-v1 linked repository `sourcePath` and `lastSyncedSha256` baseline |
| `.artifact-connection.lock` | MCP                                                      | Serialize connection commits without changing lifecycle state                                      |
| `.artifact-update.lock`  | MCP                                                        | Prevent readers from observing an incomplete multi-file update                                     |
| `conversation.json`      | Shared registry via MCP creation or Extension metadata actions | Session v2 identity, title, typeId, createdAt; MCP registration does not rewrite metadata |
| `instructions.md`        | Extension; AI for explicit instruction-edit requests | Effective raw Markdown Instructions; no inline JSON fallback |
| `layout.json`            | Shared registry via Extension organization/migration/cleanup | Ordered zone IDs, reconciled with membership |
| `registered-artifacts/<id>.json` | MCP / Extension via shared registry | Membership and registeredAt; create/inspect registration refreshes Session activity |
| `waiters/<waitId>.json`  | Shared store (`session-waiter-store.ts`) via MCP registration/heartbeat and extension Stop           | Immutable schema-v1 active Session waiter descriptor; lease expiration uses file `mtime` (`utimes`) |
| `waiters/.coordination.lock` | Shared store (`proper-lockfile`)                       | Coordinate waiter register, lease renewal, request send/claim, cancel, and expired cleanup         |
| `waiter-requests/<waitId>.json` | Shared store via MCP                                  | Exclusive schema-v1 targeted request payload consumed and removed on waiter claim                  |

The protocol is the communication medium between the independently running MCP process and VS Code extension. It is not a revision-history store.

`artifact.json` stores the schema-v6 manifest without repository ownership fields. Schemas v3/v4/v5 and workspace-local artifact directories are rejected and are not live-migrated.

`artifact.json` remains the source of truth for artifact identity. Optional `artifact-connection.json` is routing state only: revisions order successful create/reconnect commits, and open-request IDs deduplicate watcher events. Wait and advance preserve it unchanged.

`conversation.json` is schema-v2 metadata (`schemaVersion`, `sessionId`, `title`, `typeId`, `createdAt`). Its strict parser accepts optional legacy inline `instructions`, but effective Instructions come only from `instructions.md` (empty if absent); new metadata writes omit that field, and reads never migrate or rewrite it. `layout.json` is schema-v1 state (`working`, `references`, `archived`); independent membership files are authoritative. Session `updatedAt` derives from `max(createdAt, ...registeredAt)`. Writes are atomic without Session lockfiles; layout uses last-write-wins. Cleanup preserves empty v2 Sessions. Legacy v1 migration is explicitly triggered through single/bulk UI and retains `conversation.v1.backup.json`; MCP access to v1 fails with `CONVERSATION_MIGRATION_REQUIRED`.

## 5. VS Code extension entry

**Source**

- [`src/extension/extension.ts`](../src/extension/extension.ts)
- VS Code contributions in [`package.json`](../package.json)

**Responsibilities**

- Activate the extension.
- Construct the review provider, session provider, work session sidebar providers, and workspace-registry publisher.
- Register the `agentPlus.artifactReview` custom editor and `agentPlus.workSession` custom readonly editor.
- Register the Activity Bar container `agentPlus-artifacts` (built-in Codicon `library`) with `agentPlus.recentArtifacts` and `agentPlus.sessions` TreeDataProviders (using `createTreeView` for `agentPlus.sessions` to display active session type filter descriptions).
- Ensure and validate the global collection root before registering direct-child `artifact-connection.json` create/change events.
- Revalidate the connection path, manifest binding, and linked-path safety on each bounded read attempt; ignore events whose target instance ID does not match the current window.
- Automatically open the corresponding `artifact.md` when configured and targeted, even if that window is unfocused. `ArtifactAutoOpenController` combines the live IDE setting with a window-local RAM pause, shared with Session Manager Settings and reset on window reload. Its updates synchronize open managers without changing saved configuration or Session data. Disabling auto-open does not undo the MCP connection commit or block manual opening.
- Deduplicate successful open-request IDs, coordinate concurrent opens by canonical artifact path, and call `vscode.openWith` for VS Code reuse/reveal behavior. Failed opens remain retryable.
- Register commands to:
  - Open an artifact review from a selected `artifact.md`, an active Markdown or Artifact Review editor, or the global-collection file-picker fallback. Expose **Open Artifact Review** in Explorer, Markdown editor, and editor-tab context menus for file-backed `artifact.md`, then use the shared safe open coordinator rather than bypassing artifact validation.
  - Search artifacts by title in the global collection (`agentPlus.searchArtifact`).
  - Open a work session (`agentPlus.openWorkSession`).
  - Filter the Sessions sidebar view by session type or All Types (`agentPlus.filterSessions`).
  - Search all v2 Work Sessions by title (`agentPlus.searchSessions`).
  - Manage global session types via native QuickPick (`agentPlus.manageSessionTypes`).
  - Run single and bulk conversation migration (`agentPlus.migrateConversations`).
  - Open or reveal the standalone What's New & Tips panel (`agentPlus.openWhatsNew`).
  - Open grouped Installer (`agentPlus.installer`, status-free via `listInstallableClients` and shared `install-notification.ts`) and Uninstall (`agentPlus.uninstall`, statusful via `listInstallerClients`) checkbox pickers, verify integrations (`AI Artifacts: Verify All Integrations`), with the earlier all-detected/per-client commands and Reinstall aliases removed.
  - Copy the current MCP configuration or production skill.
- Trigger non-blocking `runWhatsNewNotification` alongside `runIntegrationActivation`, sharing one pre-install/upgrade integration receipt snapshot for bootstrap classification. Pass `context.globalState`, runtime `packageJSON.version`, `whatsNewReleases`, and receipt-presence evidence to version tracking. Await the state update before showing an opt-in announcement and route **View what's new** to `whatsNewController.showVersion(version)`. Notification history does not use `globalStorageUri`, custom files, or cross-window claims.
- Trigger non-blocking integration activation (`runIntegrationActivation`) at activation: read `~/.ai-artifacts/managed/integration-version.json` once before any client detection or upgrade; invite missing-receipt users once until clicked with `Run Installer` (persisting `installer.onboardingAccepted` before opening the picker, without triggering upgrades if canceled); route existing `valid` or `invalid` snapshots to `runAutomaticIntegrationUpgrade` -> `upgradeDetectedIntegrations(context, installedVersion)`, refreshing integration support views once on settlement, staying silent on empty/unchanged/healthy-update reports, and showing a single error notification naming the failed client(s), **`AI Artifacts: Installer`**, and `View Installation Guide` on failures or coordinator/version-read rejection.
- Schedule best-effort asynchronous retention cleanup at activation: read `agentPlus.artifactRetentionDays`, enumerate validated schema-v6 candidates, and permanently delete only globally archived artifacts whose `artifact-ui-state.json.archivedAt` has expired, via atomic rename to managed cleanup staging. Re-read Archive state before deletion; missing state preserves the artifact, and invalid or unreadable state is skipped. Pass the same configured retention days to archived Work Session cleanup, which uses `session-ui-state.json.archivedAt` and the shared default/normalization while preserving artifacts. Cleanup does not block activation or commands.
- Own and dispose top-level VS Code subscriptions.

**Does not own**

- Artifact validation or comment persistence.
- Webview rendering.
- MCP waiting or round transitions.
- Review decision semantics.

This is the composition root for the extension host, not the business-logic layer.

## 6. Artifact Review Provider

**Source**

- [`src/extension/artifact-review-provider.ts`](../src/extension/artifact-review-provider.ts)

**Responsibilities**

- Resolve an `artifact.md` document as a custom text editor.
- Create one `ArtifactStore` for the artifact directory.
- Configure the webview's local resources and Content Security Policy.
- Send validated `ReviewState` snapshots to the webview.
- Parse every incoming webview message with the shared discriminated-union schema.
- Route:
  - `addComment` to the store.
  - `removeComment` to the store.
  - `submitReview` to the store.
  - `openArtifactSessions` to reveal or open the artifact's session via VS Code commands.
  - `migrateSelectedConversation` to run single migration and open the newly migrated session.
  - `copyArtifactConnectPrompt` to copy the direct artifact Inspect prompt without a Session-mode dialog.
  - `startWorkSession` to collect a title, create a default-type Session, register the current artifact, then open/copy its Connect prompt.
  - Allowed external links to VS Code.
- Dispatch validated messages to their handlers. There is no provider-wide FIFO mutation queue; the async callback does not promise cross-message serialization.
- Serialize submission attempts within the editor using the local `sending` guard.
- Watch artifact lifecycle files and refresh the webview after external changes.
- Dispose message handlers and filesystem watchers when the editor closes.

**Does not own**

- Filesystem validation rules; it delegates them to the store and shared validators.
- UI rendering or selection interpretation.
- Review-round advancement.
- Arbitrary URL opening; only `http`, `https`, and `mailto` are accepted.

The provider is the orchestration bridge between an untrusted webview and trusted extension services.

## 7. Artifact Store

**Source**

- [`src/extension/artifact-store.ts`](../src/extension/artifact-store.ts)

**Responsibilities**

- Wait briefly for an MCP round-update transaction to complete before reading.
- Load Markdown and manifest data.
- Verify canonical placement beneath the global collection and the match between directory ID and manifest ID; no manifest workspace field exists.
- Calculate the current Markdown hash.
- Parse and bind `comments.json` to schema, artifact ID, round, and Markdown hash.
- Parse and bind a submission to the artifact, session/thread, round, Markdown hash, and comments hash.
- Parse Markdown into selectable review blocks.
- Expose one complete `ReviewState` to the provider.
- Validate that a comment still references an existing block and exact text range.
- Add and remove comments only while the round is writable and unsubmitted.
- Require at least one comment for `revise`.
- Allow `approve` and `save` with or without comments.
- Create a submission exclusively so duplicate submissions cannot overwrite one another.
- Use temporary files and rename/copy fallbacks for robust comment writes on Windows.

**Owns and may write**

- `comments.json` while a round is open.
- `review-submission.json` when the user submits the round.

**Does not own**

- `artifact.md` or `artifact.json` updates.
- Review-round increments, waiter ownership, or round tokens.
- Selection capture or rendering.
- Continued agent behavior after a decision.

Only schema-v6 artifacts at exact validated global handles are loaded. Schemas v3/v4/v5 and workspace-local artifacts are rejected before review state is exposed.

## 8. Review Webview, Session Tab & What's New

**Source**

- Entry & discriminator: [`src/webview/main.tsx`](../src/webview/main.tsx)
- Review Application: [`src/webview/ReviewApp.tsx`](../src/webview/ReviewApp.tsx)
- Session Application: [`src/webview/SessionApp.tsx`](../src/webview/SessionApp.tsx)
- What's New & Tips Application and views: [`src/webview/WhatsNewApp.tsx`](../src/webview/WhatsNewApp.tsx), [`src/webview/WhatsNewReleaseCard.tsx`](../src/webview/WhatsNewReleaseCard.tsx), [`src/webview/WhatsNewDocument.tsx`](../src/webview/WhatsNewDocument.tsx)
- What's New content, media resolver & navigation listener: [`src/webview/whats-new-content.ts`](../src/webview/whats-new-content.ts), [`src/webview/content-media.ts`](../src/webview/content-media.ts), [`src/webview/whats-new-navigation.ts`](../src/webview/whats-new-navigation.ts), [`src/content/whats-new/`](../src/content/whats-new/), [`src/content/tips.md`](../src/content/tips.md), [`media/whats-new/`](../media/whats-new/)
- What's New host panel & upgrade notification modules: [`src/shared/whats-new-releases.ts`](../src/shared/whats-new-releases.ts), [`src/shared/whats-new-protocol.ts`](../src/shared/whats-new-protocol.ts), [`src/extension/whats-new-panel.ts`](../src/extension/whats-new-panel.ts), [`src/extension/whats-new-notification.ts`](../src/extension/whats-new-notification.ts), [`src/extension/whats-new-notification-state.ts`](../src/extension/whats-new-notification-state.ts)
- Comments drawer: [`src/webview/CommentsDrawer.tsx`](../src/webview/CommentsDrawer.tsx)
- Focus management: [`src/webview/focus-trap.ts`](../src/webview/focus-trap.ts)
- Action policy: [`src/webview/review-actions.ts`](../src/webview/review-actions.ts)
- VS Code messaging adapter: [`src/webview/vscode-api.ts`](../src/webview/vscode-api.ts)

**Responsibilities**

- Request initial state from the provider upon ready.
- In `ReviewApp`:
  - Render artifact title, kind, round, Markdown, comments, and lifecycle notices.
  - Provide toolbar buttons for Comments drawer, Sessions toggle (gated on MCP version 12), Start a work session flow (when the artifact has no memberships), and direct Inspect prompt copying.
  - Capture text selections, draft inline comments, and submit review decisions (`revise`, `approve`, `save`).
- In `SessionApp`:
  - Render a two-column Work Session Manager with the `Working` artifact zone in the main column and a collapsible side panel (`Session Type` → `Instructions` → `References` → `Archived`).
  - Provide controls to rename the session, change or quick-create its session type, edit and explicitly **Save** Markdown `instructions`, toggle the per-session side panel (`globalState`), and organize/reorder/remove artifacts across `Working`, `References`, and `Archived`.
  - Preserve unsaved `instructions` draft across unrelated background refreshes while accepting `workSessionInstructionsPatch` when the persisted `instructions.md` file on disk actually changes, and surface action errors inline without tearing down the manager view.
  - Route artifact card clicks to the host for safe opening.
- In **What's New & Tips & Notifications**:
  - `src/shared/whats-new-releases.ts` and `src/shared/whats-new-protocol.ts` own pure release metadata (`notify` opt-in) and the strict What's New messaging schema cleanly separated from Review/Session and filesystem state.
  - `WhatsNewPanelController` owns the single `agentPlus.whatsNew` panel lifecycle, `media/whats-new` media root / CSP scoping via `webview-html.ts`, `show()` / `showVersion(version)` target queuing, ready/visible gating, ACK clearing, and disposal.
  - `whats-new-content.ts` binds shared metadata to `?raw` Markdown (`2.1.0.md` + `2.0.0.md` + `tips.md`); `WhatsNewApp`, `WhatsNewReleaseCard`, and `WhatsNewDocument` own the **What's New** / **Tips** tabs, collapsed accordions, **View more details →** / **← All updates** navigation, post-commit ACK, and `content` Markdown rendering with packaged local PNG/GIF resolution (`content-media.ts`) and external-only links.
  - `whats-new-notification-state.ts` reads/writes `whatsNew.highestObservedVersion` through the standard `globalState.get/update` methods supplied by activation. Stable numeric `X.Y.Z` comparison prevents normal reload/downgrade replay; missing history bootstraps silently for new users and permits an exact opt-in announcement for pre-existing integrations. `whats-new-notification.ts` owns release filtering, Info presentation, diagnostics, and **View what's new** routing. No filesystem operations or cross-window dedupe are used; neither module mutates integration state.
- Reset transient UI upon round or session state change.
- Copy Markdown or Connect prompt to clipboard.

**Owns**

- Ephemeral React state: current draft, comment body, drawer/popover state, active dialogs, sending status, and active selection.

**Does not own**

- Filesystem state.
- Final validation of comments or decisions.
- Submission uniqueness or round transitions.
- MCP communication.

The webview expresses user intent; the trusted extension host decides whether that intent is valid and persistent.

## 9. Markdown review pipeline

**Source**

- Parser: [`src/shared/markdown-blocks.ts`](../src/shared/markdown-blocks.ts)
- Renderer: [`src/webview/MarkdownRenderer.tsx`](../src/webview/MarkdownRenderer.tsx)
- Annotation mapping: [`src/webview/review-annotations.tsx`](../src/webview/review-annotations.tsx)
- Code rendering: [`src/webview/CodeBlock.tsx`](../src/webview/CodeBlock.tsx)
- Mermaid rendering: [`src/webview/MermaidBlock.tsx`](../src/webview/MermaidBlock.tsx)
- Enhancement loader: [`src/webview/enhancement-loader.ts`](../src/webview/enhancement-loader.ts)
- URL policy: [`src/webview/url-policy.ts`](../src/webview/url-policy.ts)

**Responsibilities**

- Parse CommonMark/GFM into stable selectable blocks:
  - Headings.
  - Paragraphs.
  - List items.
  - Quotes.
  - Fenced code.
  - Table cells.
- Preserve source positions while deriving the visible text used for comment offsets.
- Match rendered nodes back to parsed blocks.
- Rebuild inline React children with comment highlight ranges.
- Render overlapping annotations and associate them with comment IDs.
- Render code with optional lazy-loaded Shiki highlighting.
- Render Mermaid diagrams through a separately built enhancement bundle.
- Reject raw HTML, executable/local/malformed links, and remote image loading.
- Route safe external links through the provider instead of opening them directly.

**Does not own**

- Comment validity after the document changes.
- Comment persistence.
- Artifact lifecycle decisions.

The parser, selection capture, renderer, and store must agree on the same visible-text model. Changes to one part require checking all other parts.

## 10. Shared contracts and validation

**Source**

- [`src/shared/contracts.ts`](../src/shared/contracts.ts)
- [`src/shared/artifact-connection.ts`](../src/shared/artifact-connection.ts)
- [`src/shared/artifact-validation.ts`](../src/shared/artifact-validation.ts)
- [`src/shared/artifact-files.ts`](../src/shared/artifact-files.ts)
- [`src/shared/session-waiter-contracts.ts`](../src/shared/session-waiter-contracts.ts)
- [`src/shared/session-waiter-store.ts`](../src/shared/session-waiter-store.ts)

**Responsibilities**

- Define the schema-v6 manifest/comments/submission contracts and the independent schema-v1 artifact-connection contract.
- Define the schema-v1 installed-integration receipt, schema-v1 saved-clients manifest (`installed-clients.json`), and independent numeric `MCP_VERSION` / `SKILL_VERSION` counters plus `WORK_SESSION_SKILL_VERSION`; `SKILL_VERSION` aliases `CREATE_REVIEW_ARTIFACT_SKILL_VERSION` only. These three asset versions are monotonic integers, not SemVer or package versions.
- Define comments, review decisions, submissions, Markdown blocks, review state, and webview messages.
- Validate all untrusted JSON and webview input.
- Bind comments and submissions to the correct artifact lifecycle.
- Verify canonical artifact directory placement.
- Validate, read, and atomically commit exact-handle connection routing with linked-path protection and bounded transient-read retry.
- Define canonical lifecycle filenames.

This layer is the protocol source of truth. A contract change must be propagated to every producer and consumer rather than locally patched in one process.

**Does not own**

- I/O scheduling.
- UI behavior.
- MCP waiting.
- VS Code activation.

## 11. Integration manager

**Source**

- Installer and upgrade coordinator: [`src/extension/workspace-integration.ts`](../src/extension/workspace-integration.ts)
- Activation & onboarding controller: [`src/extension/integration-activation.ts`](../src/extension/integration-activation.ts)
- Installer QuickPick controller: [`src/extension/integration-install-command.ts`](../src/extension/integration-install-command.ts)
- Shared install outcome notifier: [`src/extension/install-notification.ts`](../src/extension/install-notification.ts)
- Uninstall QuickPick controller: [`src/extension/integration-uninstall-command.ts`](../src/extension/integration-uninstall-command.ts)
- Automatic upgrade controller (error-only) and shared stale-asset helpers: [`src/extension/upgrade-notification.ts`](../src/extension/upgrade-notification.ts)
- Saved client selection store: [`src/extension/installed-client-state.ts`](../src/extension/installed-client-state.ts)
- Client drivers: [`src/extension/mcp-clients/`](../src/extension/mcp-clients/)
- MCP configuration: [`src/extension/mcp-config.ts`](../src/extension/mcp-config.ts) (canonical ten-tool Codex definitions including `read_artifact`, `wait_in_session`, and `request_waiter_in_session`, plus strict unexpected-key inspection)
- Status types (`IntegrationStatus`, `IntegrationCheck`): [`src/extension/global-integration-status.ts`](../src/extension/global-integration-status.ts)
- Legacy-hook cleanup: [`src/extension/hook-config.ts`](../src/extension/hook-config.ts)

**Responsibilities**

- Deploy the centralized MCP server runtime into `~/.ai-artifacts/managed/runtime/`.
- Deploy both bundled skills into sibling directories `~/.agents/skills/create-review-artifact/` and `~/.agents/skills/work-session/`.
- Deploy both independently into the corresponding sibling directories under `~/.claude/skills/` when Claude is installed or upgraded and `~/.gemini/config/skills/` when Antigravity is installed or upgraded.
- Provide dedicated, non-destructive configuration and upgrade drivers for Codex (`config.toml`), Cursor (`mcp.json`), Claude Code (`.claude.json`), Windsurf (`mcp_config.json`), GitHub Copilot (`Code/User/mcp.json`), Cline (`cline_mcp_settings.json`), and Antigravity (`~/.gemini/config/mcp_config.json`).
- Track manually installed/uninstalled client IDs in `~/.ai-artifacts/managed/installed-clients.json` only when manual install/uninstall commands run (`recordClientSelection: true`), leaving automatic upgrades, verification, and copy commands non-mutating.
- Gate extension activation in `integration-activation.ts` via a single receipt read (`readInstalledIntegrationVersion`) before any client detection or upgrade: emit one error naming `AI Artifacts: Installer` on read I/O failure; skip detection/upgrade and invite new `missing`-receipt users once with `Run Installer` (persisting `installer.onboardingAccepted` before opening the picker, with accepted state alone never triggering upgrades); hand existing `valid`/`invalid` snapshots directly to `runAutomaticIntegrationUpgrade` -> `upgradeDetectedIntegrations(context, installedVersion)`.
- Coordinate asynchronous activation upgrades (`upgradeDetectedIntegrations(context, installedVersion)`) across merged `saved ∪ detected` clients: exit early when no clients exist (returning empty cleanly without emitting a setup warning), compute staleness from the caller-supplied existing snapshot, deploy stale shared assets once, invoke each selected client driver's `upgrade(context)` without post-upgrade `check()` passes (passing `codexMcpVersion` fallback `manifest?.codexMcpVersion ?? manifest?.mcpVersion ?? 0` to `CodexClientDriver`, replacing outdated Codex `[mcp_servers.ai_artifacts*]` / `[mcp_servers.codex_artifacts*]` blocks detected by TOML table headers regardless of stripped `# >>>` markers into canonical defaults, failing closed with `CODEX_UNEXPECTED_KEY_CONFLICT` if unexpected keys/sub-tables exist, and keeping Codex migration status in `codexMcpVersion` so shared `mcpVersion` still commits `MCP_VERSION` while later startups retry only Codex until resolved or uninstalled), skip auto-installing missing configs or cleaning legacy hooks, isolate per-client `failed` exceptions (propagating deterministic `errorCode`) without emitting `setup-required`, refresh support views once in `finally` (with refresh failures isolated diagnostically), stay silent on empty/unchanged/`updated` reports, and notify once with an Error naming `AI Artifacts: Installer` and `View Installation Guide` (routed to `#codex-toml-unexpected-keys-or-missing-section-header` when `CODEX_UNEXPECTED_KEY_CONFLICT` occurs) on failures or coordinator rejection.
- Expose `AI Artifacts: Installer` (`agentPlus.installer`) and `AI Artifacts: Uninstall` (`agentPlus.uninstall`) as the grouped manual entry points. Installer uses `listInstallableClients` (status-free `Detected`/`Saved` badges and config paths without running `check()`), preselects detected/saved clients, and accepts OK/Run/Enter; Uninstall uses `listInstallerClients` (with status and check details), starts empty, and accepts OK/Enter. Dismissal or empty selection is non-mutating. Earlier all-detected/per-client commands and Reinstall aliases are removed, and the Work Sessions `unsupported` item opens `agentPlus.installer`. Installer routes completion notifications through `install-notification.ts` (`Reload Window` on full/partial success plus external-client restart/new-chat guidance, `View Installation Guide` -> `#codex-toml-unexpected-keys-or-missing-section-header` alongside `Reload Window` or alone when `CODEX_UNEXPECTED_KEY_CONFLICT` occurs, one Error without `Reload Window` on non-conflict full failure, and `onDidInstall`/refresh errors isolated diagnostically). Copy commands (`agentPlus.copyMcpConfig`, `agentPlus.copyCodexMcpConfig`, `agentPlus.copyReviewSkill`) and Verify remain available, with Verify owning `Ready` readiness reporting.
- Prepare shared runtime and skills once for a grouped install (preserving an existing valid legacy `mcpVersion < MCP_VERSION` into `codexMcpVersion` when absent without setting it on fresh `missing` installs), then install selected clients sequentially without a post-install `check()` pass, merge successful selections into saved state, commit `codexMcpVersion = MCP_VERSION` on Codex success or retain pre-install `codexMcpVersion` (`0` on `missing`/`invalid`) if Codex fails below `MCP_VERSION`, and summarize per-client failures without aborting the remaining clients. Shared preparation failure stops before client installs.
- For grouped uninstall, remove selected client integrations independently, remove saved IDs only after successful driver completion (including already-unconfigured results), and clear pending `codexMcpVersion` on valid receipts when Codex is uninstalled without running shared base cleanup. Assess remaining shared-asset consumers across supported clients before removal and reassess selected clients after removal; cleanup shared assets once after the loop only when no client still uses or may use them, saved state is determinate, and no removal failed. Drivers handle only their private portions, never shared setup/cleanup.
- Verify whether installed assets and client configurations match the extension requirements (exclusively under `AI Artifacts: Verify All Integrations` / `Uninstall` checks).
- Report ready, missing, outdated, or configuration-conflict states across environments in `listInstallerClients` / `checkAllIntegrations`; isolate driver check exceptions as configuration-conflict details so one broken client does not prevent listing the others.
- Replace stale installed skill/runtime assets with the packaged source and remove obsolete files during upgrade or reinstall.
- Preserve a valid non-official YAML `description:` and `USER CUSTOM RULES` only for `create-review-artifact`, independently for `.agents`, `.claude`, and Antigravity (`.gemini/config`); fail closed before swapping when those regions cannot be preserved. Replace `work-session` with official assets atomically without customization merging.
- Record verified MCP, `.agents`, `.claude`, and Antigravity (`.gemini/config`) versions independently in `~/.ai-artifacts/managed/integration-version.json`: `mcpVersion`, optional `codexMcpVersion` (`>= 0`, falling back to `mcpVersion` when omitted on legacy receipts), artifact `skills`, and `sessionSkills` maps as each step completes (without implying read-back content verification). Base setup commits runtime and both Agents skill receipts after all three assets succeed (and automatic upgrade commits each completed shared asset incrementally); Claude and Antigravity each commit both after their own installation succeeds, and Codex tracks `codexMcpVersion` independently from shared `mcpVersion`. Partial updates preserve other entries; invalid/absent/mismatched entries remain stale.
- Treat `Ready` (in manual `Verify All Integrations`) as asset synchronization after customization merge, not proof that arbitrary custom rules remain semantically compatible with the official lifecycle.
- Remove only recognized legacy Codex Artifacts hooks, scripts, legacy `.vscode/ai-artifacts/` assets, and skill directories (on manual install/uninstall only, never during automatic upgrade).
- Preserve unrelated user configuration and all global user review data (`~/.ai-artifacts/artifacts/`) during uninstall.

**Does not own**

- The live review session.
- Artifact files.
- General Codex TOML configuration outside `[mcp_servers.ai_artifacts*]` and `[mcp_servers.codex_artifacts*]`.
- Automatic restart or hot-loading into an existing chat.

## 12. Current interaction flow

### Default submission flow

1. The skill prepares complete `markdown` or an existing UTF-8 `sourcePath` (copying content and linking `artifact-source.json`) and calls `create_artifact` with a suitable kind, title, and `wait: false`. Default routing targets the focused or sole live window.
2. If multiple windows exist and none or multiple are focused, `create_artifact` returns `WINDOW_SELECTION_REQUIRED` with candidates and opaque tokens. The skill selects the best candidate or prompts the user, then retries with `connection: { targetMode: "explicit-window", selectionToken }`.
3. The MCP creates the schema-v6 files and connection state under the global artifact directory and returns the exact handle/link and applicable Session/connection metadata.
4. The skill retains that result and sends the artifact link, then calls `wait_for_artifact_review` on the exact handle and returned round unless creation without review was requested. Explicit `create_artifact(wait: true)` instead waits internally and must not be followed by a second wait after its review result. Public wait also supports wait-only/resume.
5. Every extension window observes the connection event, but only the matching `windowInstanceId` validates and opens the custom editor when enabled. The target may be unfocused; non-target windows remain silent. Provider, store, webview, and Markdown pipeline render and persist review comments as before.
6. The user submits Review (`revise`) or Proceed (`approve`) to advance/conclude the review (`review-submission.json` is created once; historical `save` submissions remain readable). Independently, the user can click **Save / Sync** in the Review UI at any time to save (`showSaveDialog`) or sync `artifact.md` directly back to its linked `sourcePath` via the Extension Host without affecting the review round or active waiter.
7. The waiting MCP validates and returns the exact handle/link, submission metadata and full comments document, including each comment's body and anchor. Submitted Review includes a round token and `nextAction.type: "process-review-feedback"`; this response contract is shared by waiting create/inspect/update and public wait, independently of client/model.
8. For Review, the skill reads `comments.comments` directly and classifies feedback exactly as it does for chat escape: answer questions visibly, supply `edits[]` (preferred when replaced `oldText` covers `< ~40%` of existing content), `sourcePath`, or replacement `markdown` (preferred for short files or `>= 40–50%` replacement) only when changes are requested, then call `update_artifact`, which waits by default. Non-waiting mode requires explicit user or workflow direction. Question-only Review omits content fields; feedback needing clarification is answered before consuming the token. Inspect remains available for explicit chat feedback and recovery.
9. Proceed ends the round without automatically advancing. For `plan`/`implementation-plan`, Proceed returns `execute-approved-plan` for immediate in-scope execution. Other kinds return `approved` for acknowledgment and conclusion without automatic implementation. Historical Just save submissions conclude without `nextAction`. The artifact remains persistent and reconnectable.

### Chat escape flow

1. The user saves comments and sends an instruction such as “read the review” while the waiter is active.
2. The prior tool wait is cancelled. To read feedback and continue the review workflow, the skill calls `inspect_artifact` with the exact retained handle, `takeover: true` and `wait: true`. A read-only feedback request instead uses `wait: false`.
3. The MCP aborts and drains any old waiter, validates persistent state, and returns comments plus a state-bound round token even if no submission exists.
4. The skill applies the same classification and response policy used by Review submissions; only the feedback transport/token source differs.
5. The skill calls `update_artifact`; omitting `edits`, `markdown`, and `sourcePath` preserves its bytes/SHA for a question-only round.
6. The MCP advances, resets handled comments/submission, and waits on the new round. If the new wait is cancelled, the committed round remains valid but detached.
7. If inspection finds no feedback, the `wait: true` call waits internally on the same round instead of advancing or starting a separate wait.

### Explicit chat update flow

1. The user explicitly requests a concrete edit to an exact artifact in chat while its current round has no saved comments or submission.
2. The skill calls `inspect_artifact` with `wait: false`, the exact handle/current expected round and `intent: "explicit-chat-update"`. Use takeover only when intentionally replacing a waiter for a waiting update; preserve it for `wait: false` update.
3. The MCP validates the expected round and empty state, revalidating after takeover when requested, and returns a state-bound chat-update token.
4. The skill supplies changed content via `edits[]` (when replaced `oldText` covers `< ~40%` of existing content), `sourcePath`, or complete `markdown` (for short files or `>= 40–50%` replacement) to `update_artifact` with the requested wait mode.
5. The MCP rejects missing or unchanged content, otherwise commits transactionally and waits by default. `wait: false` returns a commit result while preserving an existing waiter.
6. A pure reconnect never uses this intent and remains on the same round.

### Reconnect rules

- Reconnect uses an exact artifact handle from the conversation or a path supplied by the user. No component selects the newest workspace artifact.
- `inspect_artifact` with reconnect intent validates the exact global handle and resolves a live window: sole live window, validated advisory artifact-window affinity, then unique focused window, or an explicit selection token. Artifact identity has no workspace ownership. Ambiguity returns candidates for retrying the same inspect intent with a chosen token.
- A successful reconnect increments `connectionRevision`, creates a new `openRequestId`, and may rebind another live window without changing Markdown, comments, submission, review round, or round tokens.
- Wait and advance preserve connection state and never rebind.
- MCP restart loses waiter/token memory, not artifact state. Inspection can issue a fresh token.
- Explicit reconnect after Proceed/Just save inspects and advances without Markdown; it does not repeat the previous approved or saved action.

### Search and connect flow

1. The user runs **AI Artifacts: Search Artifact** (`agentPlus.searchArtifact`) from the Command Palette.
2. The extension-local search service queries the canonical global collection `~/.ai-artifacts/artifacts/` with bounded concurrency (`16`), filtering valid direct-child schema-v6 manifests in-memory by normalized title (accent-insensitive, case-insensitive).
3. The Search controller sorts a copy with the same `compareArtifactsByRecency` comparator used by Recent Artifacts: pinned first, `updatedAt` descending, then artifact ID ascending. Title filtering preserves this order before the 1,000-item cap. The Quick Pick retains `alwaysShow: true` and count indicators. Search includes archived artifacts; Recent hides them. Discovery continues returning alphabetical order for other callers and exposes `isPinned` from its existing UI-state read.
4. On selection, the artifact is revalidated and opened in the current extension window via `ArtifactReviewOpenCoordinator.open`. Search does not call MCP, invoke window routing, or mutate `artifact-connection.json`.
5. In the opened Artifact Review header, **Inspect artifact** copies the direct Inspect prompt without selecting or creating a Session. An active chat Session still supplies its default ID unless standalone is explicitly requested.
6. The user pastes the prompt into their AI chat to inspect or reconnect the artifact into the active agent session.

### Work Session navigation, entry, and reference reading

1. The review header shows **Start a work session** when no membership exists, or **Sessions** for existing memberships. Support is gated on installed on-disk MCP version 12+; this does not probe the running process.
2. Start collects a title via native input, creates a default-type Session, and registers the current artifact in Working. After commit, opening the manager and copying its Connect prompt are separate actions. A post-commit open/copy failure retains the created Session and ID; it must not cause automatic duplicate creation.
3. Sessions opens the sole v2 Session or lets the user select one. Legacy membership can be explicitly migrated from that flow. The former conversation artifacts drawer is removed.
4. The manager uses `WorkSessionProvider` and `ConversationArtifactService` for metadata, Instructions, zones, and scoped refresh patches. Card navigation opens validated artifacts in the current window without changing connection or review lifecycle state.
5. The manager's Connect prompt targets the exact Session ID. Join-only returns metadata, Instructions/path, and ordered catalogs (omitting `description` snippets from `join_session` catalog items while keeping Session Manager UI card snippets separate via `WorkSessionArtifactRow`). Join with artifact returns shared inspect output under `inspection` alongside `session`.
6. The Session skill follows section 1 freshness rules: read known exact Markdown paths on demand, refresh before latest/unknown/current-overview selection, replace catalog snapshots, and preserve review handles separately. Reference reading requires no takeover or waiter.

## 13. Responsibility matrix

| Operation                      |             Skill |                 MCP |            Registry |               Extension entry |  Provider |              Store |      Webview |
| ------------------------------ | ----------------: | ------------------: | ------------------: | ----------------------------: | --------: | -----------------: | -----------: |
| Decide to create an artifact   |             Owner |                     |                     |                               |           |                    |              |
| Select a live target window    | Chooses candidate | Validates token/routing | Supplies live facts | Publishes facts | | | |
| Generate artifact/review ID    |                   |               Owner |                     |                               |           |                    |              |
| Create initial lifecycle files |                   |               Owner |                     |                               |           |                    |              |
| Auto-open review editor        |                   |                     |                     |                         Owner |           |                    |              |
| Render Markdown                |                   |                     |                     |                               |   Bridges |                    |        Owner |
| Capture text selection         |                   |                     |                     |                               |           |                    |        Owner |
| Validate comment range         |                   |                     |                     |                               |    Routes |              Owner |  Preliminary |
| Write comments                 |                   | Resets on new round |                     |                               |    Routes |              Owner | Sends intent |
| Record decision                |                   |     Reads/validates |                     |                               |    Routes |              Owner | Sends intent |
| Create round token             |                   |               Owner |                     |                               |           |                    |              |
| Attach/detach waiter           | Requests lifecycle|               Owner |                     |                               |           |                    |              |
| Inspect saved feedback         | Classifies/answers| Validates and grants |                     |                               |           |        Persists it | Captures it  |
| Advance review round           | Optional Markdown |               Owner |                     |                               | Refreshes | Waits while locked |    Resets UI |
| Continue after approval        | Executes directive| Decision + nextAction|                    |                               |           |                    |              |
| Install and upgrade MCP and skills |                   |     Installed asset |                     | Owner via integration manager |           |                    |              |

## 14. Active and excluded legacy components

The active implementation is:

- `ArtifactReviewProvider`, not `PlanReviewProvider`.
- `ReviewApp.tsx`, imported by `src/webview/main.tsx`, not the retained `src/webview/App.tsx`.
- `artifact-review-mcp.ts`, built into `codex-artifacts-review-mcp.mjs` (and deployed as `ai-artifacts-review-mcp.mjs` under `~/.ai-artifacts/managed/runtime/`).

Retained legacy sources include:

- `src/extension/plan-review-provider.ts`
- `src/integration/review-wait-mcp.ts`
- `src/integration/stamp-origin.ts`
- `src/webview/App.tsx`

Schemas v3/v4/v5 and workspace-local artifacts are unsupported by the active runtime. Retained legacy source exists only as cleanup, historical, or test-workflow context and must not be treated as a compatibility path.

## 15. Verification ownership

Tests document the expected responsibility boundaries:

| Area                                                                                   | Tests                                                                                           |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Global artifact loading, comments, submissions, schema-v3/v4 rejection, and permissions | `test/artifact-store.test.ts`, `test/global-artifact-path.test.ts`                              |
| MCP creation, waiting, takeover, inspection, reconnect, token use, rollback, and safety | `test/review-wait-mcp.test.ts`                                                                 |
| Session Waiters store, `proper-lockfile` races, and multi-process MCP runtime   | `test/session-waiter-store.test.ts`, `test/session-waiter-mcp.test.ts`                          |
| Session registry persistence, atomic writes, reconciliation, migration, and retention cleanup | `test/conversation-artifact-registry.test.ts` |
| Conversation artifact service discovery, scoped waiter changes (ignoring requests/temp/lock entries), and session mutations | `test/conversation-artifact-service.test.ts` |
| Work Session Manager provider, webview state machine, sidebar filter/search, and Quick Input commands | `test/work-session-provider.test.ts`, `test/session-app.test.tsx`, `test/work-session-sidebar.test.ts`, `test/session-type-command.test.ts`, `test/session-filter-command.test.ts`, `test/session-search-command.test.ts`, `test/session-migration-command.test.ts` |
| Provider message dispatch, submission guard, and Session navigation                    | `test/artifact-review-provider.test.ts`                                                         |
| Workspace evidence, grouped windows, selection grants, and focus-as-hint behavior      | `test/workspace-registry.test.ts`                                                               |
| Connection schema, atomic commits, retries, path safety, and target resolution          | `test/artifact-connection.test.ts`                                                              |
| Review button state and decision constraints                                           | `test/review-actions.test.ts`                                                                   |
| Markdown blocks and rendered annotation behavior                                       | `test/markdown-blocks.test.ts`, `test/markdown-renderer.test.tsx`                               |
| Safe links and protocols                                                               | `test/url-policy.test.ts`                                                                       |
| Managed MCP and legacy-hook configuration                                              | `test/mcp-config.test.ts`, `test/hook-config.test.ts` |
| Installed skill contracts                                                              | `test/skill-contract.test.ts`, `test/work-session-skill.test.ts`, `test/work-session-context.test.ts` |
| Connection watcher, targeted unfocused auto-open, dedupe, exact-handle command, and open coordination | `test/artifact-review-open.test.ts`, `test/artifact-link-contract.test.ts`          |
| Extension-local artifact search core, discovery, limit cap, and Quick Pick controller | `test/artifact-search.test.ts`, `test/artifact-search-command.test.ts`                         |
| Seven-client grouped install/verify/uninstall, version receipts, customization merge, and artifact retention | `test/workspace-integration.test.ts`, `test/mcp-client-drivers.test.ts`, `test/integration-verification.test.ts`, `test/skill-contract.test.ts`, `test/artifact-retention.test.ts` |
| Grouped Installer/Uninstall picker selection, confirmation, cancellation, and unified install/reload notifications | `test/integration-install-command.test.ts`, `test/install-notification.test.ts`, `test/integration-uninstall-command.test.ts` |
| Automatic integration upgrade coordinator, driver upgrades, saved client selections, activation/onboarding controller, error-only upgrade controller, and release-facing documentation contract | `test/integration-upgrade.test.ts`, `test/installed-client-state.test.ts`, `test/integration-activation.test.ts`, `test/extension-command-recording.test.ts`, `test/upgrade-notification.test.ts`, `test/release-contract.test.ts` |
| What's New & Tips metadata, protocol, content/media, panel navigation, UI rendering, upgrade-only controller, and globalState version tracking | `test/whats-new-releases.test.ts`, `test/whats-new-protocol.test.ts`, `test/whats-new-content.test.ts`, `test/whats-new-navigation.test.ts`, `test/whats-new-panel.test.ts`, `test/whats-new-app.test.tsx`, `test/whats-new-notification.test.ts`, `test/whats-new-notification-state.test.ts`, `test/extension-command-recording.test.ts` |

For responsibility or protocol changes, update the shared contract first, trace every producer and consumer, and run:

```powershell
npm run check
npm test
npm run build
```

## Summary

The review system deliberately separates responsibilities:

- The **artifact skill** controls review behavior; the **Work Session skill** controls active shared context and on-demand freshness.
- The **MCP** controls lifecycle transitions.
- The **workspace registry** supplies live window facts; the **Session registry** persists metadata, Instructions, layout, and memberships.
- The **extension entry** composes VS Code services.
- The **provider** bridges the webview and trusted host.
- The **store** validates and persists human review state.
- The **webview** captures human intent.
- The **Markdown pipeline** renders and anchors that intent.
- The **shared layer** defines the protocol.
- The **integration manager** installs and verifies the system.

No component should absorb another component's authority merely for convenience. This separation keeps persistent artifact state, transient waiter ownership, chat responses, and human decisions correctly bound across process and filesystem boundaries.
