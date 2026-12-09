import { describe, expect, it } from "vitest";
import { deriveReviewActions, deriveSaveSourceAction } from "../src/webview/review-actions";

describe("deriveReviewActions", () => {
  it("makes Proceed primary when there are no comments", () => {
    const actions = deriveReviewActions({
      commentCount: 0,
      isSubmitting: false,
      isSubmitted: false,
      hasUnsavedComment: false,
    });
    expect(actions.approve.primary).toBe(true);
    expect(actions.revise).toMatchObject({ disabled: true, primary: false, label: "Review (0)" });
  });

  it("makes Review primary when active while keeping Proceed primary", () => {
    const actions = deriveReviewActions({
      commentCount: 3,
      isSubmitting: false,
      isSubmitted: false,
      hasUnsavedComment: false,
    });
    expect(actions.revise).toMatchObject({ disabled: false, primary: true, label: "Review (3)" });
    expect(actions.approve.primary).toBe(true);
  });

  it("labels only the submitted decision as sending", () => {
    const actions = deriveReviewActions({
      commentCount: 1,
      isSubmitting: true,
      isSubmitted: false,
      hasUnsavedComment: false,
      submittingDecision: "revise",
    });
    expect(actions.revise.label).toBe("Sending…");
    expect(actions.approve.label).toBe("Proceed");
    expect(Object.values(actions).every((action) => action.disabled)).toBe(true);
  });

  it("locks all review actions for a legacy read-only artifact", () => {
    const actions = deriveReviewActions({
      commentCount: 2,
      isSubmitting: false,
      isSubmitted: false,
      hasUnsavedComment: false,
      lifecycleReadOnly: true,
    });
    expect(Object.values(actions).every((action) => action.disabled)).toBe(true);
  });
});

describe("deriveSaveSourceAction", () => {
  const now = "2026-12-09T00:00:00.000Z";

  it("describes unlinked save action", () => {
    expect(
      deriveSaveSourceAction({
        isSaving: false,
        savedFeedback: false,
      }),
    ).toEqual({
      disabled: false,
      linked: false,
      visualState: "unlinked",
      label: "Save Markdown to file…",
      tooltip: "Save Markdown to file…",
    });
  });

  it("describes synced, dirty, external conflict, missing, and unreadable linked states", () => {
    const synced = deriveSaveSourceAction({
      sourceLink: {
        sourcePath: "/repo/docs/SPEC.md",
        displayPath: "docs/SPEC.md",
        status: "synced",
        updatedAt: now,
      },
      isSaving: false,
      savedFeedback: false,
    });
    expect(synced).toMatchObject({
      disabled: false,
      linked: true,
      visualState: "synced",
      tooltip: "Synced with docs/SPEC.md — Click to sync again",
    });

    const dirtyLocal = deriveSaveSourceAction({
      sourceLink: {
        sourcePath: "/repo/docs/SPEC.md",
        displayPath: "docs/SPEC.md",
        status: "dirty",
        hasExternalConflict: false,
        updatedAt: now,
      },
      isSaving: false,
      savedFeedback: false,
    });
    expect(dirtyLocal).toMatchObject({
      visualState: "dirty",
      tooltip: "Unsynced changes — Click to sync to docs/SPEC.md",
    });

    const dirtyConflict = deriveSaveSourceAction({
      sourceLink: {
        sourcePath: "/repo/docs/SPEC.md",
        displayPath: "docs/SPEC.md",
        status: "dirty",
        hasExternalConflict: true,
        updatedAt: now,
      },
      isSaving: false,
      savedFeedback: false,
    });
    expect(dirtyConflict).toMatchObject({
      visualState: "dirty",
      tooltip: "Linked file changed on disk — Click to sync or compare diff (docs/SPEC.md)",
    });

    const missing = deriveSaveSourceAction({
      sourceLink: {
        sourcePath: "/repo/docs/SPEC.md",
        displayPath: "docs/SPEC.md",
        status: "missing",
        updatedAt: now,
      },
      isSaving: false,
      savedFeedback: false,
    });
    expect(missing).toMatchObject({
      visualState: "missing",
      tooltip: "Linked file missing — Click to recreate or Save As… (docs/SPEC.md)",
    });

    const unreadable = deriveSaveSourceAction({
      sourceLink: {
        sourcePath: "/repo/docs/SPEC.md",
        displayPath: "docs/SPEC.md",
        status: "unreadable",
        updatedAt: now,
      },
      isSaving: false,
      savedFeedback: false,
    });
    expect(unreadable).toMatchObject({
      visualState: "missing",
      tooltip: "Linked file is unreadable or unsafe — Click to Save As… (docs/SPEC.md)",
    });
  });

  it("handles saving, saved feedback, and lifecycleReadOnly states", () => {
    expect(
      deriveSaveSourceAction({
        isSaving: true,
        savedFeedback: false,
      }),
    ).toMatchObject({ disabled: true, label: "Saving…" });

    expect(
      deriveSaveSourceAction({
        sourceLink: {
          sourcePath: "/repo/docs/SPEC.md",
          displayPath: "docs/SPEC.md",
          status: "synced",
          updatedAt: now,
        },
        isSaving: false,
        savedFeedback: true,
      }),
    ).toMatchObject({ visualState: "saved", label: "Synced to docs/SPEC.md" });

    expect(
      deriveSaveSourceAction({
        isSaving: false,
        savedFeedback: false,
        lifecycleReadOnly: true,
      }),
    ).toMatchObject({ disabled: true });
  });
});
