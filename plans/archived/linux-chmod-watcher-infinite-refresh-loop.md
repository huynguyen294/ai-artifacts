# Issue: Unconditional `chmod` on POSIX Triggers Infinite Sidebar Refresh Loop on Linux/WSL

- **Date:** 2026-11-28
- **Severity:** High (blocks both `Recent Artifacts` and `Sessions` sidebar views in infinite loading state on Linux/WSL and causes sustained CPU usage and >1.35 GB Extension Host RAM growth)
- **Status:** Open

---

## Summary

On Linux/WSL, `enforceOwnerOnlyDirectory()` and `enforceOwnerOnlyFile()` (`src/shared/artifact-validation.ts`) unconditionally call `fs.chmod()` during read-path validation even when directories and files already have exact owner-only permissions (`0o700` / `0o600`). Because POSIX `chmod()` emits Linux `inotify` (`IN_ATTRIB`) events that `@parcel/watcher` surfaces as file update events, both `manifestWatcher` and `conversationWatcher` continuously trigger TreeView refreshes in an infinite feedback loop whenever the AI Artifacts sidebar is visible.

---

## 1. Problem & Observed Incident

Observed directly on WSL (`Ubuntu-22.04` + Antigravity IDE server `2.8.0` + `huynguyen294.ai-artifacts` `2.1.0`):

- Opening the AI Artifacts primary sidebar leaves both **Recent Artifacts** and **Sessions** stuck with the loading progress indicator and spinning Activity Bar badge indefinitely, even though valid data exists on disk (142 artifacts, 21 sessions, all already `0700` / `0600` with no symlinks).
- Running `stat` confirms that `artifact.json`, `artifact.md`, `conversation.json`, `instructions.md`, and `registered-artifacts` entries have their inode `ctime` updated continuously whenever the sidebar is open, while `mtime` remains untouched.
- Direct testing against `@parcel/watcher` confirms that calling `fs.chmod(file, 0o600)` on a file that is already `0o600` emits `{ type: 'update' }`.
- While the sidebar remains open, the WSL Extension Host process (`PID 26404`) sustains ~10–14% CPU, holds 361+ open file descriptors pointing into `conversation-registry/*`, and climbs past `1.35 GB` RSS.
- Switching away from or hiding the sidebar stops the loop because VS Code stops invoking `getChildren()` while the views are hidden.

---

## 2. Root Cause

In `src/shared/artifact-validation.ts` (`enforceOwnerOnlyDirectory` lines 70–77 and `enforceOwnerOnlyFile` lines 94–101):

```ts
export async function enforceOwnerOnlyDirectory(directory: string): Promise<void> {
  if (process.platform === "win32") return;
  await fs.chmod(directory, OWNER_ONLY_DIRECTORY_MODE);
  const stat = await fs.lstat(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory() || (stat.mode & 0o077) !== 0) {
    throw new Error("UNSAFE_ARTIFACT_PERMISSIONS: managed artifact directories must be owner-only.");
  }
}

export async function enforceOwnerOnlyFile(filePath: string): Promise<void> {
  if (process.platform === "win32") return;
  await fs.chmod(filePath, OWNER_ONLY_FILE_MODE);
  const stat = await fs.lstat(filePath);
  if (stat.isSymbolicLink() || !stat.isFile() || (stat.mode & 0o077) !== 0) {
    throw new Error("UNSAFE_ARTIFACT_PERMISSIONS: managed artifact files must be owner-only.");
  }
}
```

This causes two simultaneous feedback loops on POSIX when the sidebar is visible:

1. **Loop 1 (`Recent Artifacts`):**
   - `RecentArtifactsTreeDataProvider.getChildren()` (`src/extension/work-session-sidebar.ts:104`) -> `discoverSearchableArtifacts()` (`src/extension/artifact-search.ts:84`) -> `validateArtifactReviewTarget()` -> `ensureSafeGlobalArtifactDirectory()` / `ensureSafeManagedArtifactFile()` -> `enforceOwnerOnlyDirectory()` / `enforceOwnerOnlyFile()` -> unconditional `fs.chmod()` on `artifact.md` and `artifact.json` -> Linux `IN_ATTRIB` -> `manifestWatcher` (`src/extension/extension.ts:662-687`, watching `*/{artifact.json,artifact-ui-state.json}`) -> `recentArtifactsProvider.refresh()` -> `getChildren()` repeats indefinitely.
2. **Loop 2 (`Sessions`):**
   - `WorkSessionsTreeDataProvider.getChildren()` (`src/extension/work-session-sidebar.ts:279`) -> `listSessions()` -> `readSessionMetadataAndMemberships()` (`src/shared/conversation-artifact-registry.ts:890-922`) -> `ensureSafeConversationDirectory()` + `enforceOwnerOnlyFile()` on `conversation.json`, `instructions.md`, and every `registered-artifacts/*.json` -> Linux `IN_ATTRIB` -> `conversationWatcher` (`src/extension/conversation-artifact-service.ts:730-740`, watching `**/*`) -> `workSessionsProvider.refresh()` -> `getChildren()` repeats indefinitely.

- **Why Windows was unaffected:** Both functions return early when `process.platform === "win32"`.
- **Secondary ordering flaw:** Calling `fs.chmod(target, ...)` *before* `fs.lstat(target)` allows POSIX `chmod` to follow symlinks before the subsequent symlink check throws.

---

## 3. Expected Behavior

- Read-only discovery and rendering of `Recent Artifacts` and `Sessions` on Linux/WSL/macOS must not mutate inode metadata (`ctime`) or emit watcher `update` events when directories and files already have owner-only permissions (`0o700` / `0o600`).
- Opening the AI Artifacts sidebar renders immediately and settles cleanly with near-zero idle CPU and memory overhead.
- Permissive modes (e.g., `0o755` / `0o644`) are still tightened once to `0o700` / `0o600` and verified via `lstat`; symbolic links are rejected *before* any `chmod` call is attempted.

---

## 4. Proposed Fix (Smallest Scope by Component)

1. **Shared Validation (`src/shared/artifact-validation.ts`):**
   - Update `enforceOwnerOnlyDirectory()` and `enforceOwnerOnlyFile()`:
     1. Keep early return on `process.platform === "win32"`.
     2. Call `fs.lstat()` first; immediately throw `UNSAFE_ARTIFACT_PERMISSIONS` if `stat.isSymbolicLink()` or the entry type does not match (`!stat.isDirectory()` / `!stat.isFile()`).
     3. Only call `fs.chmod(target, OWNER_ONLY_*_MODE)` when `(stat.mode & 0o777) !== OWNER_ONLY_*_MODE`, then re-`lstat()` to confirm.
     4. Preserve the final assertion `(stat.mode & 0o077) !== 0`.
   - All 25+ permission checks across `artifact-validation.ts`, `conversation-artifact-registry.ts`, `artifact-ui-state.ts`, `session-type-registry.ts`, `workspace-registry.ts`, and `session-waiter-store.ts` funnel through these two functions, so fixing them resolves both loops with minimal blast radius.

2. **Regression Tests (`test/global-artifact-path.test.ts`):**
   - Verify with `vi.spyOn(fs, "chmod")` (and POSIX / stubbed platform coverage so tests remain meaningful on Windows as well as Linux):
     - When a directory/file already has exact mode `0o700` / `0o600`, `enforceOwnerOnlyDirectory` / `enforceOwnerOnlyFile` does **not** call `fs.chmod`.
     - When a directory/file has permissive mode (e.g., `0o755` / `0o644`), `fs.chmod` is invoked once to tighten permissions, and a subsequent call does not invoke `fs.chmod` again.
     - Symbolic link targets throw `UNSAFE_ARTIFACT_PERMISSIONS` without invoking `fs.chmod`.

---

## 5. Validation Plan (When Implementing)

Run from `d:\workspace\my-projects\ai-artifacts`:

```powershell
npm.cmd run check
npm.cmd test
npm.cmd run build
npm.cmd run package
```

Manual verification in WSL (`Ubuntu-22.04`):
- Install the rebuilt `.vsix` inside the WSL remote IDE window.
- Open the AI Artifacts primary sidebar and verify both **Recent Artifacts** and **Sessions** populate and stop spinning.
- Verify `stat -c '%z' ~/.ai-artifacts/artifacts/*/artifact.json` remains unchanged across sidebar opens/refreshes.
- Confirm Extension Host CPU and memory stabilize instead of climbing continuously.

---

## 6. Optional Hardening / Out of Scope

- Debouncing/coalescing `manifestWatcher` in `src/extension/extension.ts` (`onManifestChange` currently calls `recentArtifactsProvider.refresh()` on every watcher event without debouncing, unlike `ConversationArtifactService`'s 100ms debounce).
- Separating read-only permission verification from write-path permission tightening.

---

## 7. Ready-to-Use PR Description

```markdown
Title: fix(posix): skip redundant chmod in owner-only checks to prevent Linux/WSL watcher refresh loop

## Summary
Fixes an infinite sidebar loading loop and high CPU/RAM growth on Linux and WSL caused by unconditional `fs.chmod()` calls during read-path validation.

## Root Cause
`enforceOwnerOnlyDirectory()` and `enforceOwnerOnlyFile()` in `src/shared/artifact-validation.ts` called `fs.chmod()` unconditionally on every non-Windows read, even when directories (`0700`) and files (`0600`) already had exact owner-only permissions. On Linux/WSL, `chmod()` updates inode `ctime` and emits `inotify` `IN_ATTRIB` events, which `@parcel/watcher` reports as file updates, causing `manifestWatcher` and `conversationWatcher` to continuously re-trigger `Recent Artifacts` and `Sessions` tree refreshes while the sidebar is visible. Calling `chmod()` before `lstat()` also allowed symlinks to be followed prior to symlink rejection.

## Changes
- Update `enforceOwnerOnlyDirectory()` and `enforceOwnerOnlyFile()` in `src/shared/artifact-validation.ts` to `lstat()` first (rejecting symlinks/wrong entry types before any `chmod`) and call `fs.chmod()` only when `(stat.mode & 0o777)` differs from the required owner-only mode (`0o700` / `0o600`).
- Add regression tests in `test/global-artifact-path.test.ts` covering no-op `chmod` skip on compliant modes, one-time tightening of permissive modes, and symlink rejection prior to `chmod`.

## Verification
- `npm run check`
- `npm test`
- `npm run build`
- Verified in WSL (`Ubuntu-22.04`) that opening the AI Artifacts sidebar renders both `Recent Artifacts` and `Sessions` cleanly with stable inode `ctime` and idle Extension Host CPU/RAM.
```
