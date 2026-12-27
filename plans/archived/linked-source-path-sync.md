# Linked `sourcePath` & Save-to-Repo Sync (Target v2.2.0, Unreleased)

- **Ngày ghi nhận:** 2026-12-09
- **Trạng thái:** Đã chốt thiết kế & triển khai trên nhánh `feat/source-path-sync` (Target version `2.2.0` — unreleased)
- **Bối cảnh phát sinh:** Khi dùng AI Artifacts để review và tối ưu các tệp Markdown sống trong repo (như `docs/`, `skills/`, `plans/`), bản review nằm ở `~/.ai-artifacts/artifacts/<id>/artifact.md` còn tệp gốc nằm trong repo. Trước đây `sourcePath` chỉ copy một chiều và nút `Just save` gửi quyết định về AI agent để hỏi lại đường dẫn đích.

---

## 1. Kiến trúc & Nguyên tắc đã chốt

1. **Link = 2 tệp giống nhau:** Tại thời điểm tạo/cập nhật liên kết `sourcePath`, nội dung `artifact.md` và tệp repo luôn giống hệt nhau (`sha256` chuẩn UTF-8, không chuẩn hóa BOM/CRLF riêng). Không hỗ trợ gắn link giữa 2 tệp đang khác nội dung và không thêm MCP tool mới (`link_artifact_source`) hay sửa input của `inspect_artifact`.
2. **Sidecar riêng `artifact-source.json` (schema v1):**
   - Lưu `{ schemaVersion: 1, sourcePath, lastSyncedSha256, updatedAt }` bên trong `~/.ai-artifacts/artifacts/<artifactId>/artifact-source.json`.
   - Giữ `artifact.json` (`artifactManifestSchema.strict()`) và `artifact-ui-state.json` (`uiStateSchema.strict()`) nguyên vẹn.
   - Kiểm tra fail-closed: từ chối đường dẫn không tuyệt đối, symbolic link, hoặc trỏ vào bên trong `~/.ai-artifacts/`.
3. **Đúng 3 con đường gắn `sourcePath`:**
   - `create_artifact(sourcePath)` (Repo → Artifact): copy nội dung + tự động ghi `artifact-source.json`.
   - `update_artifact(sourcePath)` (Repo → Artifact): ghi đè `artifact.md`, tăng `reviewRound` + tự động ghi/cập nhật `artifact-source.json` (`edits[]`, `markdown` và question-only giữ nguyên `artifact-source.json` hiện có).
   - Nút **Save** trên Review UI (`showSaveDialog` lần đầu, hoặc `Save As…` khi conflict/missing): ghi `artifact.md` ra tệp đích + ghi `artifact-source.json`.
4. **Nút Save/Sync độc lập vòng đời (Breaking change cho v2.2.0):**
   - Thay thế hành vi `Just save` gửi `decision: "save"` về agent; không tạo `review-submission.json`, không tăng `reviewRound`, không ngắt waiter và bấm được mọi lúc kể cả sau `Proceed`.
   - Hiển thị icon Save thường khi chưa link (`Save Markdown to file…`) và icon Save+Sync kèm trạng thái `synced` / `dirty` (màu cảnh báo/modified) / `missing` cùng tooltip chi tiết theo đường dẫn.
   - Khi tệp trên đĩa bị sửa ngoài luồng (`diskSha256 !== lastSyncedSha256 && diskSha256 !== artifactSha256`), hiện lựa chọn **`Open Diff`** (`vscode.diff`) | **`Overwrite`** | **`Save As…`** | **`Cancel`**.
   - Khi tệp đích bị xóa trên đĩa, hiện **`Recreate file`** (nếu thư mục cha còn) | **`Save As…`** | **`Cancel`**.
5. **Tương thích ngược & giới hạn:**
   - Giữ `"save"` trong `reviewDecisionSchema` để các artifact cũ có `review-submission.json` lịch sử vẫn mở đọc bình thường.
   - AI trong chat không tự sync ngược artifact về repo kèm gắn `sourcePath` trong phiên bản `2.2.0`; người dùng thực hiện trực tiếp qua nút **Save / Sync** trên Review UI.

---

## 2. Thành phần đã triển khai

- **`src/shared/`:** `artifact-files.ts`, `artifact-validation.ts`, `artifact-source.ts`, `contracts.ts`
- **`src/integration/`:** `artifact-review-mcp.ts`
- **`src/extension/`:** `artifact-store.ts`, `artifact-review-provider.ts`
- **`src/webview/`:** `review-actions.ts`, `ReviewApp.tsx`, `styles.css`
- **`skills/` & `docs/`:** `skills/create-review-artifact/SKILL.md`, `skills/create-review-artifact/references/storage-protocol.md`, `docs/INSTRUCTION.md`, `docs/ARCHITECTURE.md`, `docs/PHILOSOPHY.md`, `docs/COMPONENTS.md`, `docs/CHANGE_LOGS.md`, `CHANGELOG.md`
- **`test/`:** `artifact-source.test.ts`, `artifact-contracts.test.ts`, `review-wait-mcp.test.ts`, `artifact-store.test.ts`, `artifact-review-provider.test.ts`, `review-actions.test.ts`, `review-app.test.tsx`, `skill-contract.test.ts`

## 3. Known limitation

- Tệp nguồn có UTF-8 BOM: khi import, BOM bị loại khỏi `artifact.md` nên lần Save đầu tiên sẽ báo conflict giả; chọn Overwrite sẽ ghi tệp không còn BOM. Chưa xử lý trong `2.2.0` (hiếm gặp, không mất nội dung).
