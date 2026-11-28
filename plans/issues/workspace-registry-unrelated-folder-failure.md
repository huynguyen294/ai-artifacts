# Issue: Unrelated Workspace Folder Error Breaks Entire Workspace Registry Heartbeat (`WINDOW_NOT_FOUND`)

- **Date:** 2026-11-25
- **Severity:** High (blocks `create_artifact` and `resolve_artifact_window` across the entire IDE window)
- **Status:** Open

---

## 1. Problem & Observed Incident

In a multi-root workspace (e.g. `personal.code-workspace` containing `script-runner`, `script-runner-env`, `ai-artifacts`, `ai-artifacts-animated`, plus one stale/deleted folder `d:\workspace\my-projects\ai-artifacts-demo`), the AI Artifacts extension stops publishing its window heartbeat to `~/.ai-artifacts/managed/workspaces/` completely.

- Every 15 seconds, `renderer.log` records:
  ```text
  [error] [Extension Host] Publishing the AI Artifacts workspace registry failed:
  Error: ENOENT: no such file or directory, realpath 'd:\workspace\my-projects\ai-artifacts-demo'
  ```
- Because no `<instanceId>.json` snapshot is written for the window, MCP calls (`create_artifact`, `resolve_artifact_window`) fail with:
  ```text
  WINDOW_NOT_FOUND: no active VS Code window was found.
  ```
- Errors from one unrelated/stale workspace folder break artifact creation even when working in completely healthy folders in the same IDE window.
- Because the failure is only emitted via `console.error(...)`, nothing appears in the VS Code `Output` panel, making it hard to diagnose.

---

## 2. Root Cause

In `src/extension/workspace-registry-publisher.ts` (`refresh()`):

```ts
const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
const folders = await Promise.all(
  workspaceFolders.map((folder) => canonicalWorkspaceFolder(folder.uri.fsPath)),
);
```

- `canonicalWorkspaceFolder()` (`src/shared/workspace-registry.ts`) calls `fs.realpath(resolved)` on each folder path.
- `Promise.all(...)` is **fail-fast**: if **any single folder** in `vscode.workspace.workspaceFolders` does not exist on disk (`ENOENT`), is inaccessible (`EACCES`/`EPERM`), is not a local filesystem path, or otherwise fails canonicalization, the entire `Promise.all` rejects.
- Execution jumps directly to `.catch(...)`, skipping `publishWorkspaceSnapshot(...)` completely for the whole window.

---

## 3. Expected Behavior

- Failure to resolve one workspace folder (or an unrelated folder/editor URI error) **must not** fail the window's workspace registry heartbeat.
- Path/workspace safety remains **fail-closed**: unresolvable folders are **omitted** from the published `folders` array (never guessed or published without a verified canonical `realPath`), while all remaining valid folders are still published normally.
- Even if all folders fail resolution, the live window still publishes a valid schema-v2 snapshot (`folders: []`, `activeFile: null`) so window-level routing continues working.
- `activeFile` must match the resolved folder by folder identity (e.g., URI string), not by raw index in `vscode.workspace.workspaceFolders`, so skipping an earlier broken folder does not misalign `activeFile.workspaceRoot`.

---

## 4. Proposed Fix (Smallest Scope by Component)

1. **Extension — `WorkspaceRegistryPublisher`** (`src/extension/workspace-registry-publisher.ts`):
   - Resolve each entry in `vscode.workspace.workspaceFolders` independently (e.g., `Promise.allSettled` or per-folder `try/catch`, skipping non-`file` URI schemes and any folder where `canonicalWorkspaceFolder` throws).
   - Keep a map/association from `folder.uri.toString()` to its resolved `{ path, realPath }` so `activeRoot` is looked up safely without index drift when an earlier folder is skipped.
   - Log a concise diagnostic warning for skipped folders without aborting `publishWorkspaceSnapshot(...)`.
   - Always proceed to `publishWorkspaceSnapshot(...)` with the valid `folders` list (and `activeFile: null` if the active editor's folder could not be resolved).

2. **Tests** (`test/`):
   - Add regression tests for `WorkspaceRegistryPublisher` / folder-resolution helper covering:
     - Multi-root workspace containing 1 missing (`ENOENT`) folder before 1+ valid folders → snapshot is still published with only the valid folders.
     - Active editor inside a valid folder located *after* a missing folder → `activeFile.workspaceRoot` still matches the correct valid folder's `realPath` (no index shift bug).
     - Active editor inside an unresolvable folder → snapshot still publishes with `activeFile: null`.
     - Workspace where all folders fail resolution → snapshot still publishes cleanly with `folders: []`, `activeFile: null`.

---

## 5. Validation Plan (When Implementing)

Run from `d:\workspace\my-projects\ai-artifacts`:

```powershell
npm.cmd run check
npm.cmd test
npm.cmd run build
```

---

## 6. Optional Hardening / Out of Scope

- Pruning stale 0-byte `*.tmp` files left in `~/.ai-artifacts/managed/workspaces/` inside `pruneExpiredWorkspaceSnapshots`.
- Routing publisher warnings to a dedicated VS Code Output channel in addition to `console.error`/`console.warn`.

---

## 7. Additional Audit — Other Potential Workspace Registry Blockers (Notes Only)

Rà soát toàn bộ chuỗi publish → persist → read của Workspace Registry (`src/extension/workspace-registry-publisher.ts`, `src/shared/workspace-registry.ts`, `src/shared/artifact-validation.ts`, `src/integration/artifact-review-mcp.ts`, `package.json`) ghi nhận thêm các nguyên nhân khác có thể làm registry bị block / gây `WINDOW_NOT_FOUND`:

1. **Virtual / Remote / Non-`file` workspace folders (`workspace-registry-publisher.ts:43-45`, `workspace-registry.ts:216-220`):**
   - `workspaceFolders.map((f) => canonicalWorkspaceFolder(f.uri.fsPath))` không lọc `f.uri.scheme === "file"`. Nếu multi-root workspace có folder ảo/remote (`vscode-vfs://`, `ssh-remote://`, `wsl://`...), `fs.realpath(f.uri.fsPath)` sẽ throw và làm fail toàn bộ snapshot (cùng cơ chế với folder `ENOENT`).
2. **Hung I/O & hàng đợi `this.publishing` không coalesce (`workspace-registry-publisher.ts:39-71`):**
   - Mọi sự kiện (`onDidChangeWorkspaceFolders`, `onDidChangeActiveTextEditor`, `onDidChangeWindowState`, heartbeat `15s`) đều nối tuần tự vào `this.publishing = this.publishing.then(...)`.
   - Nếu `fs.realpath()` bị treo lâu (vd ổ mạng SMB/UNC mất kết nối hoặc ổ đĩa ngoài đang sleep > `45s` TTL), toàn bộ heartbeat phía sau bị nghẽn theo → snapshot quá hạn `45s` và MCP báo `WINDOW_NOT_FOUND`. Ngoài ra không có cơ chế gộp (coalesce) các lần `refresh()` dồn dập khi chuyển tab/focus liên tục.
3. **Va chạm tên `.tmp` & Windows file-lock race trong `atomicWrite()` (`workspace-registry.ts:182-199`, `238-245`):**
   - Tên file tạm dùng `${filePath}.${process.pid}.${Date.now()}.tmp` với `flag: "wx"` — nếu 2 lần ghi rơi vào cùng `1ms` (hoặc trùng file `.tmp` cũ), `writeFile` có thể ném `EEXIST` (nên dùng suffix ngẫu nhiên thay vì chỉ `Date.now()`).
   - Khi `fs.rename` gặp `EPERM`/`EBUSY` trên Windows (AV/indexer hoặc MCP đang đọc), nhánh fallback dùng `fs.copyFile(temporaryPath, filePath)` **không atomic** và không retry: nếu `copyFile` cũng gặp `EBUSY` sẽ fail hẳn heartbeat; nếu MCP `readFreshWorkspaceSnapshots` đọc đúng lúc `copyFile` đang ghi dở thì `JSON.parse` lỗi và âm thầm bỏ qua cửa sổ đó (`return undefined`) → `WINDOW_NOT_FOUND` thoáng qua.
   - File `*.tmp` bị bỏ lại khi crash không bao giờ được `pruneExpiredWorkspaceSnapshots` dọn (vì hàm prune chỉ duyệt `*.json`).
4. **VS Code Restricted Mode / Untrusted Workspace (`package.json:52-54`):**
   - `package.json` khai báo `"extensionKind": ["workspace"]` và không khai báo `capabilities.untrustedWorkspaces`. Khi người dùng mở thư mục mới trong **Restricted Mode**, VS Code không kích hoạt extension → `WorkspaceRegistryPublisher` không chạy → `WINDOW_NOT_FOUND` kể cả khi artifact lưu global ở `~/.ai-artifacts`.
5. **Lệch đường dẫn registry hoặc lệch đồng hồ giữa IDE và MCP (`workspace-registry.ts:169-172`, `242`):**
   - Nếu Extension Host và tiến trình MCP chạy ở môi trường có `USERPROFILE`/`HOME` hoặc `CODEX_ARTIFACTS_REGISTRY_DIRECTORY` khác nhau (vd IDE chạy trên Windows nhưng MCP chạy trong WSL/container), hai bên đọc/ghi 2 thư mục khác nhau → luôn `WINDOW_NOT_FOUND`.
   - Ngưỡng freshness `Date.parse(parsed.expiresAt) > now` (`TTL = 45s`) nhạy với trường hợp đồng hồ hệ thống nhảy nhanh hoặc máy vừa resume từ sleep (chưa kịp chạy nhịp heartbeat `15s` tiếp theo).
6. **POSIX permissions / symlink trên macOS & Linux (`artifact-validation.ts:70-101`):**
   - Trên non-Windows, nếu `~/.ai-artifacts/managed/workspaces` (hoặc file snapshot) là symlink hoặc có permission rộng hơn owner-only (`mode & 0o077 !== 0`), `enforceOwnerOnlyDirectory`/`enforceOwnerOnlyFile` sẽ throw `UNSAFE_ARTIFACT_PERMISSIONS` ở mọi chu kỳ heartbeat.
7. **Lỗi publish bị ẩn khỏi người dùng (`workspace-registry-publisher.ts:71`):**
   - Mọi lỗi trong `refresh()` chỉ `console.error(...)` ra DevTools / `renderer.log`, không đẩy ra Output channel hay trạng thái chẩn đoán — khi registry chết ngầm, người dùng chỉ thấy `WINDOW_NOT_FOUND` ở phía MCP mà không biết lý do.

