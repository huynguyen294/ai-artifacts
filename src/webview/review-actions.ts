import type { ArtifactSourceLinkState } from "../shared/contracts";

export type SubmitReviewDecision = "revise" | "approve";

export type ReviewActionState = {
  disabled: boolean;
  primary: boolean;
  label: string;
};

type ReviewActionsInput = {
  commentCount: number;
  isSubmitting: boolean;
  isSubmitted: boolean;
  hasUnsavedComment: boolean;
  lifecycleReadOnly?: boolean;
  submittingDecision?: SubmitReviewDecision;
};

export function deriveReviewActions(input: ReviewActionsInput): Record<SubmitReviewDecision, ReviewActionState> {
  const lifecycleLocked = Boolean(input.lifecycleReadOnly)
    || input.isSubmitting
    || input.isSubmitted
    || input.hasUnsavedComment;
  const hasComments = input.commentCount > 0;
  const sending = (decision: SubmitReviewDecision, fallback: string): string =>
    input.isSubmitting && input.submittingDecision === decision ? "Sending…" : fallback;

  return {
    revise: {
      disabled: lifecycleLocked || !hasComments,
      primary: hasComments,
      label: sending("revise", `Review (${input.commentCount})`),
    },
    approve: {
      disabled: lifecycleLocked,
      primary: true,
      label: sending("approve", "Proceed"),
    },
  };
}

export type SaveSourceVisualState = "unlinked" | "synced" | "dirty" | "missing" | "saved";

export type SaveSourceActionState = {
  disabled: boolean;
  linked: boolean;
  visualState: SaveSourceVisualState;
  label: string;
  tooltip: string;
};

type SaveSourceActionInput = {
  sourceLink?: ArtifactSourceLinkState;
  isSaving: boolean;
  savedFeedback: boolean;
  lifecycleReadOnly?: boolean;
};

export function deriveSaveSourceAction(input: SaveSourceActionInput): SaveSourceActionState {
  const { sourceLink, isSaving, savedFeedback, lifecycleReadOnly } = input;
  const disabled = Boolean(lifecycleReadOnly) || isSaving;
  const linked = Boolean(sourceLink);

  let visualState: SaveSourceVisualState;
  if (savedFeedback) {
    visualState = "saved";
  } else if (!sourceLink) {
    visualState = "unlinked";
  } else if (sourceLink.status === "synced") {
    visualState = "synced";
  } else if (sourceLink.status === "dirty") {
    visualState = "dirty";
  } else {
    visualState = "missing";
  }

  let label: string;
  let tooltip: string;

  if (isSaving) {
    label = "Saving…";
    tooltip = "Saving…";
  } else if (savedFeedback) {
    label = sourceLink ? `Synced to ${sourceLink.displayPath}` : "Saved!";
    tooltip = label;
  } else if (!sourceLink) {
    label = "Save Markdown to file…";
    tooltip = "Save Markdown to file…";
  } else if (sourceLink.status === "synced") {
    label = `Synced with ${sourceLink.displayPath}`;
    tooltip = `Synced with ${sourceLink.displayPath} — Click to sync again`;
  } else if (sourceLink.status === "dirty") {
    if (sourceLink.hasExternalConflict) {
      label = `Linked file changed on disk (${sourceLink.displayPath})`;
      tooltip = `Linked file changed on disk — Click to sync or compare diff (${sourceLink.displayPath})`;
    } else {
      label = `Unsynced changes (${sourceLink.displayPath})`;
      tooltip = `Unsynced changes — Click to sync to ${sourceLink.displayPath}`;
    }
  } else if (sourceLink.status === "missing") {
    label = `Linked file missing (${sourceLink.displayPath})`;
    tooltip = `Linked file missing — Click to recreate or Save As… (${sourceLink.displayPath})`;
  } else {
    label = `Linked file unreadable (${sourceLink.displayPath})`;
    tooltip = `Linked file is unreadable or unsafe — Click to Save As… (${sourceLink.displayPath})`;
  }

  return {
    disabled,
    linked,
    visualState,
    label,
    tooltip,
  };
}
