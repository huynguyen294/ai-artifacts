import path from "node:path";
import { describe, expect, it } from "vitest";
import * as contracts from "../src/shared/contracts";
import {
  ARTIFACT_CONNECTION_SCHEMA_VERSION,
  ARTIFACT_ROOT_BLOCK_ID,
  ARTIFACT_ROOT_BLOCK_TYPE,
  ARTIFACT_ROOT_TEXT,
  ARTIFACT_SCHEMA_VERSION,
  CREATE_REVIEW_ARTIFACT_SKILL_VERSION,
  INTEGRATION_VERSION_SCHEMA_VERSION,
  MCP_VERSION,
  SKILL_VERSION,
  WORK_SESSION_SKILL_VERSION,
  artifactConnectionSchema,
  artifactManifestSchema,
  commentsDocumentSchema,
  integrationVersionManifestSchema,
  reviewCommentSchema,
  reviewSubmissionSchema,
  type ArtifactConnection,
  type ReviewState,
} from "../src/shared/contracts";
import {
  ARTIFACT_CONNECTION_FILE,
  ARTIFACT_MANIFEST_FILE,
  ARTIFACT_SOURCE_FILE,
  MANAGED_INTEGRATION_VERSION_FILE,
  managedIntegrationVersionPath,
} from "../src/shared/artifact-files";
import {
  artifactPaths,
  parseArtifactConnection,
  parseArtifactManifest,
  parseBoundCommentsDocument,
  parseBoundReviewSubmission,
} from "../src/shared/artifact-validation";

const artifactSha256 = "a".repeat(64);
const commentsSha256 = "b".repeat(64);
const reviewSessionId = "11111111-1111-4111-8111-111111111111";
const timestamp = "2026-09-15T08:00:00.000Z";

function manifest(schemaVersion: number = ARTIFACT_SCHEMA_VERSION): Record<string, unknown> {
  return {
    schemaVersion,
    kind: "implementation-plan",
    artifactId: "artifact-001",
    title: "Global artifact storage",
    createdAt: timestamp,
    updatedAt: timestamp,
    reviewRound: 1,
    reviewSessionId,
  };
}

function comments(schemaVersion: number = ARTIFACT_SCHEMA_VERSION): Record<string, unknown> {
  return {
    schemaVersion,
    artifactId: "artifact-001",
    reviewRound: 1,
    artifactSha256,
    comments: [],
  };
}

function submission(schemaVersion: number = ARTIFACT_SCHEMA_VERSION): Record<string, unknown> {
  return {
    schemaVersion,
    artifactId: "artifact-001",
    reviewRound: 1,
    reviewSessionId,
    submittedAt: timestamp,
    decision: "approve",
    artifactSha256,
    commentsSha256,
  };
}

describe("artifact schema v6 contract", () => {
  it("locks the writable artifact schema to version 6", () => {
    expect(ARTIFACT_SCHEMA_VERSION).toBe(6);
    expect(artifactManifestSchema.parse(manifest())).toMatchObject({
      schemaVersion: 6,
      artifactId: "artifact-001",
      reviewSessionId,
    });
  });

  it.each([3, 4, 5])("rejects schema-v%s manifests", (schemaVersion) => {
    expect(() => parseArtifactManifest(manifest(schemaVersion)))
      .toThrow("Unsupported artifact schema version. AI Artifacts supports version 6.");
  });

  it("rejects location in declared-v6 manifest because schema is strict", () => {
    expect(() =>
      parseArtifactManifest({
        ...manifest(),
        location: { workspaceRoot: "D:\\workspace\\target-project" },
      }),
    ).toThrow();
  });

  it("exposes no legacy runtime schemas or union parsers", () => {
    expect(contracts).not.toHaveProperty("LEGACY_ARTIFACT_SCHEMA_VERSION");
    expect(contracts).not.toHaveProperty("legacyArtifactManifestSchema");
    expect(contracts).not.toHaveProperty("legacyCommentsDocumentSchema");
    expect(contracts).not.toHaveProperty("legacyReviewSubmissionSchema");
    expect(contracts).not.toHaveProperty("anyArtifactManifestSchema");
    expect(contracts).not.toHaveProperty("anyCommentsDocumentSchema");
    expect(contracts).not.toHaveProperty("anyReviewSubmissionSchema");
  });

  it("parses comments only when their v6 artifact binding matches", () => {
    expect(parseBoundCommentsDocument(comments(), {
      schemaVersion: ARTIFACT_SCHEMA_VERSION,
      artifactId: "artifact-001",
      reviewRound: 1,
      artifactSha256,
    })).toEqual(comments());

    expect(() => parseBoundCommentsDocument({ ...comments(), artifactId: "artifact-002" }, {
      schemaVersion: ARTIFACT_SCHEMA_VERSION,
      artifactId: "artifact-001",
      reviewRound: 1,
      artifactSha256,
    })).toThrow("comments.json does not belong to this artifact");
    expect(() => commentsDocumentSchema.parse(comments(5))).toThrow();
  });

  it("accepts only the canonical virtual target for artifact-wide comments", () => {
    const generalFeedback = {
      id: "22222222-2222-4222-8222-222222222222",
      createdAt: timestamp,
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
      body: "Apply the inline comments consistently across the artifact.",
    };

    expect(reviewCommentSchema.parse(generalFeedback)).toEqual(generalFeedback);
    expect(commentsDocumentSchema.parse({
      ...comments(),
      comments: [generalFeedback],
    }).comments).toEqual([generalFeedback]);
    expect(() => reviewCommentSchema.parse({
      ...generalFeedback,
      block: { ...generalFeedback.block, id: "another-block" },
    })).toThrow();
    expect(() => reviewCommentSchema.parse({
      ...generalFeedback,
      block: { id: ARTIFACT_ROOT_BLOCK_ID, type: "paragraph", heading: null },
    })).toThrow();
    expect(() => reviewCommentSchema.parse({
      ...generalFeedback,
      selection: { ...generalFeedback.selection, end: 0 },
    })).toThrow();
  });

  it("binds submissions to the v6 review session, round, artifact, and hashes", () => {
    const binding = {
      schemaVersion: ARTIFACT_SCHEMA_VERSION,
      artifactId: "artifact-001",
      reviewRound: 1,
      reviewSessionId,
      artifactSha256,
      commentsSha256,
    } as const;
    expect(parseBoundReviewSubmission(submission(), binding)).toEqual(submission());
    expect(() => parseBoundReviewSubmission({
      ...submission(),
      reviewSessionId: "22222222-2222-4222-8222-222222222222",
    }, binding)).toThrow("does not belong to this artifact lifecycle");
    expect(() => reviewSubmissionSchema.parse(submission(5))).toThrow();
  });

  it("defines ReviewState with v6-only artifact, comments, and submission data", () => {
    const state: ReviewState = {
      artifact: artifactManifestSchema.parse(manifest()),
      comments: commentsDocumentSchema.parse(comments()),
      blocks: [],
      markdown: "# Global artifact storage\n",
      lifecycle: { readOnly: false },
      submission: reviewSubmissionSchema.parse(submission()),
    };
    expect(state.artifact.schemaVersion).toBe(6);
    expect(state.comments.schemaVersion).toBe(6);
    expect(state.submission?.reviewSessionId).toBe(reviewSessionId);
  });
});

describe("integration version receipt schema v1 contract", () => {
  it("locks numeric bundled versions and accepts complete or partial receipts", () => {
    expect(MCP_VERSION).toBe(14);
    expect(CREATE_REVIEW_ARTIFACT_SKILL_VERSION).toBe(6);
    expect(WORK_SESSION_SKILL_VERSION).toBe(3);
    expect(SKILL_VERSION).toBe(6);
    expect(INTEGRATION_VERSION_SCHEMA_VERSION).toBe(1);

    const completeReceiptWithSession = {
      schemaVersion: INTEGRATION_VERSION_SCHEMA_VERSION,
      mcpVersion: MCP_VERSION,
      codexMcpVersion: MCP_VERSION,
      skills: {
        agents: CREATE_REVIEW_ARTIFACT_SKILL_VERSION,
        claude: CREATE_REVIEW_ARTIFACT_SKILL_VERSION,
      },
      sessionSkills: {
        agents: WORK_SESSION_SKILL_VERSION,
        claude: WORK_SESSION_SKILL_VERSION,
      },
      updatedAt: timestamp,
    };
    expect(integrationVersionManifestSchema.parse(completeReceiptWithSession)).toEqual(completeReceiptWithSession);

    const zeroCodexPendingReceipt = {
      schemaVersion: INTEGRATION_VERSION_SCHEMA_VERSION,
      mcpVersion: MCP_VERSION,
      codexMcpVersion: 0,
      skills: {
        agents: CREATE_REVIEW_ARTIFACT_SKILL_VERSION,
      },
      updatedAt: timestamp,
    };
    expect(integrationVersionManifestSchema.parse(zeroCodexPendingReceipt)).toEqual(zeroCodexPendingReceipt);

    const legacyReceiptWithoutSession = {
      schemaVersion: INTEGRATION_VERSION_SCHEMA_VERSION,
      mcpVersion: MCP_VERSION,
      skills: {
        agents: SKILL_VERSION,
        claude: SKILL_VERSION,
      },
      updatedAt: timestamp,
    };
    expect(integrationVersionManifestSchema.parse(legacyReceiptWithoutSession)).toEqual(legacyReceiptWithoutSession);

    const partialReceipt = {
      schemaVersion: INTEGRATION_VERSION_SCHEMA_VERSION,
      skills: { agents: SKILL_VERSION },
      sessionSkills: { agents: WORK_SESSION_SKILL_VERSION },
      updatedAt: timestamp,
    };
    expect(integrationVersionManifestSchema.parse(partialReceipt)).toEqual(partialReceipt);
    expect(integrationVersionManifestSchema.parse({
      schemaVersion: INTEGRATION_VERSION_SCHEMA_VERSION,
      skills: {},
      updatedAt: timestamp,
    })).toEqual({
      schemaVersion: INTEGRATION_VERSION_SCHEMA_VERSION,
      skills: {},
      updatedAt: timestamp,
    });
  });

  it.each([
    { field: "mcpVersion", value: 0 },
    { field: "mcpVersion", value: -1 },
    { field: "mcpVersion", value: 1.5 },
    { field: "mcpVersion", value: "10" },
    { field: "codexMcpVersion", value: -1 },
    { field: "codexMcpVersion", value: 1.5 },
    { field: "codexMcpVersion", value: "12" },
    { field: "agents", value: 0 },
    { field: "agents", value: -1 },
    { field: "agents", value: 1.5 },
    { field: "agents", value: "2" },
    { field: "claude", value: 0 },
    { field: "claude", value: -1 },
    { field: "claude", value: 1.5 },
    { field: "claude", value: "2" },
  ])("rejects invalid $field receipt value $value", ({ field, value }) => {
    const receipt = {
      schemaVersion: INTEGRATION_VERSION_SCHEMA_VERSION,
      mcpVersion: MCP_VERSION,
      skills: {
        agents: SKILL_VERSION,
        claude: SKILL_VERSION,
      },
      updatedAt: timestamp,
    } as Record<string, unknown>;
    if (field === "mcpVersion") {
      receipt.mcpVersion = value;
    } else if (field === "codexMcpVersion") {
      receipt.codexMcpVersion = value;
    } else {
      receipt.skills = {
        ...(receipt.skills as Record<string, unknown>),
        [field]: value,
      };
    }
    expect(() => integrationVersionManifestSchema.parse(receipt)).toThrow();
  });

  it("rejects unsupported schema versions and unknown fields", () => {
    const receipt = {
      schemaVersion: INTEGRATION_VERSION_SCHEMA_VERSION,
      mcpVersion: MCP_VERSION,
      skills: { agents: SKILL_VERSION },
      updatedAt: timestamp,
    };
    expect(() => integrationVersionManifestSchema.parse({
      ...receipt,
      schemaVersion: 2,
    })).toThrow();
    expect(() => integrationVersionManifestSchema.parse({
      ...receipt,
      extra: true,
    })).toThrow();
    expect(() => integrationVersionManifestSchema.parse({
      ...receipt,
      skills: { ...receipt.skills, cursor: SKILL_VERSION },
    })).toThrow();
  });

  it("resolves the managed integration version path under the product root", () => {
    const userHome = path.resolve("isolated-integration-version-home");
    expect(managedIntegrationVersionPath({ userHome })).toBe(path.join(
      userHome,
      ".ai-artifacts",
      "managed",
      MANAGED_INTEGRATION_VERSION_FILE,
    ));
  });
});

describe("artifact connection schema v1 contract", () => {
  const windowInstanceId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const openRequestId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  function validConnection(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      schemaVersion: ARTIFACT_CONNECTION_SCHEMA_VERSION,
      windowInstanceId,
      connectionRevision: 1,
      openRequestId,
      source: "create",
      updatedAt: timestamp,
      ...overrides,
    };
  }

  it("locks connection schema version to 1 and parses valid connection payload", () => {
    expect(ARTIFACT_CONNECTION_SCHEMA_VERSION).toBe(1);
    const parsed = parseArtifactConnection(validConnection());
    expect(parsed).toEqual({
      schemaVersion: 1,
      windowInstanceId,
      connectionRevision: 1,
      openRequestId,
      source: "create",
      updatedAt: timestamp,
    });
  });

  it("parses inspect source as valid connection", () => {
    const parsed = artifactConnectionSchema.parse(validConnection({ source: "inspect", connectionRevision: 2 }));
    expect(parsed.source).toBe("inspect");
    expect(parsed.connectionRevision).toBe(2);
  });

  it("rejects extra fields including artifactId and workspaceRoot (identity/context must derive from directory & manifest)", () => {
    expect(() => artifactConnectionSchema.parse(validConnection({ artifactId: "artifact-001" }))).toThrow();
    expect(() => artifactConnectionSchema.parse(validConnection({ workspaceRoot: "D:\\workspace" }))).toThrow();
    expect(() => artifactConnectionSchema.parse(validConnection({ extraField: true }))).toThrow();
  });

  it("rejects invalid windowInstanceId and openRequestId", () => {
    expect(() => artifactConnectionSchema.parse(validConnection({ windowInstanceId: "not-a-uuid" }))).toThrow();
    expect(() => artifactConnectionSchema.parse(validConnection({ openRequestId: "not-a-uuid" }))).toThrow();
  });

  it("rejects non-positive, non-integer, and unsafe connection revisions", () => {
    expect(() => artifactConnectionSchema.parse(validConnection({ connectionRevision: 0 }))).toThrow();
    expect(() => artifactConnectionSchema.parse(validConnection({ connectionRevision: -1 }))).toThrow();
    expect(() => artifactConnectionSchema.parse(validConnection({ connectionRevision: 1.5 }))).toThrow();
    expect(() => artifactConnectionSchema.parse(validConnection({ connectionRevision: Number.MAX_SAFE_INTEGER + 1 }))).toThrow();
  });

  it("rejects invalid source and invalid timestamp", () => {
    expect(() => artifactConnectionSchema.parse(validConnection({ source: "invalid" }))).toThrow();
    expect(() => artifactConnectionSchema.parse(validConnection({ updatedAt: "not-a-date" }))).toThrow();
  });

  it("rejects unsupported connection schema versions via parseArtifactConnection", () => {
    expect(() => parseArtifactConnection(validConnection({ schemaVersion: 2 })))
      .toThrow("Unsupported artifact connection schema version. AI Artifacts supports version 1.");
    expect(() => parseArtifactConnection({ ...validConnection(), schemaVersion: undefined }))
      .toThrow("Unsupported artifact connection schema version");
  });

  it("keeps artifact paths helper containing connectionPath", () => {
    const baseDir = path.join("artifacts", "artifact-001");
    const paths = artifactPaths(baseDir);
    expect(paths.connectionPath).toBe(path.join(baseDir, ARTIFACT_CONNECTION_FILE));
    expect(paths.manifestPath).toBe(path.join(baseDir, ARTIFACT_MANIFEST_FILE));
    expect(paths.sourceLinkPath).toBe(path.join(baseDir, ARTIFACT_SOURCE_FILE));
  });

  it("ensures existing schema-v6 fixtures without artifact-connection.json remain valid and loadable", () => {
    const parsedManifest = parseArtifactManifest(manifest());
    const parsedComments = parseBoundCommentsDocument(comments(), {
      schemaVersion: ARTIFACT_SCHEMA_VERSION,
      artifactId: "artifact-001",
      reviewRound: 1,
      artifactSha256,
    });
    expect(parsedManifest.schemaVersion).toBe(6);
    expect(parsedComments.schemaVersion).toBe(6);
  });
});

describe("artifact conversation schema v1 contract", () => {
  const artifactConversationId = "33333333-3333-4333-8333-333333333333";

  it("locks conversation schema version to 1 and validates conversation metadata", () => {
    expect(contracts.ARTIFACT_CONVERSATION_SCHEMA_VERSION).toBe(1);
    const validMeta = {
      schemaVersion: 1,
      artifactConversationId,
      conversationName: "Improve Artifact Viewer",
      createdAt: timestamp,
    };
    expect(contracts.artifactConversationMetadataSchema.parse(validMeta)).toEqual(validMeta);

    // Rejects wrong schemaVersion, malformed UUID, blank/overlong name, extra fields
    expect(() => contracts.artifactConversationMetadataSchema.parse({ ...validMeta, schemaVersion: 2 })).toThrow();
    expect(() => contracts.artifactConversationMetadataSchema.parse({ ...validMeta, artifactConversationId: "not-a-uuid" })).toThrow();
    expect(() => contracts.artifactConversationMetadataSchema.parse({ ...validMeta, conversationName: "" })).toThrow();
    expect(() => contracts.artifactConversationMetadataSchema.parse({ ...validMeta, conversationName: "   " })).toThrow();
    expect(() => contracts.artifactConversationMetadataSchema.parse({ ...validMeta, conversationName: "a".repeat(201) })).toThrow();
    expect(() => contracts.artifactConversationMetadataSchema.parse({ ...validMeta, extraField: true })).toThrow();
  });

  it("validates conversation membership and rejects extra or malformed fields", () => {
    const validMembership = {
      schemaVersion: 1,
      artifactConversationId,
      artifactId: "artifact-001",
      registeredAt: timestamp,
    };
    expect(contracts.artifactConversationMembershipSchema.parse(validMembership)).toEqual(validMembership);

    expect(() => contracts.artifactConversationMembershipSchema.parse({ ...validMembership, schemaVersion: 2 })).toThrow();
    expect(() => contracts.artifactConversationMembershipSchema.parse({ ...validMembership, artifactConversationId: "../escape" })).toThrow();
    expect(() => contracts.artifactConversationMembershipSchema.parse({ ...validMembership, artifactId: "../escape" })).toThrow();
    expect(() => contracts.artifactConversationMembershipSchema.parse({ ...validMembership, title: "copied-title" })).toThrow();
  });

  it("locks work session schema version to 2 and validates session metadata", () => {
    expect(contracts.WORK_SESSION_SCHEMA_VERSION).toBe(2);
    const validMeta = {
      schemaVersion: 2,
      sessionId: artifactConversationId,
      title: "Improve Artifact Viewer",
      typeId: "conversation",
      createdAt: timestamp,
    };
    expect(contracts.workSessionMetadataSchema.parse(validMeta)).toEqual(validMeta);
    expect(() => contracts.workSessionMetadataSchema.parse({ ...validMeta, schemaVersion: 1 })).toThrow();
    expect(() => contracts.workSessionMetadataSchema.parse({ ...validMeta, title: "   " })).toThrow();
    expect(() => contracts.workSessionMetadataSchema.parse({ ...validMeta, typeId: "" })).toThrow();
    for (const instructions of ["", "Existing inline instructions"]) {
      expect(contracts.workSessionMetadataSchema.parse({ ...validMeta, instructions })).toEqual({
        ...validMeta,
        instructions,
      });
    }
    expect(() => contracts.workSessionMetadataSchema.parse({ ...validMeta, instructions: null })).toThrow();
    expect(() => contracts.workSessionMetadataSchema.parse({ ...validMeta, unknownField: true })).toThrow();
  });

  it("validates SessionHandle without instructions or catalog and extends it for SessionContext", () => {
    const validHandle = {
      sessionId: artifactConversationId,
      title: "Session Handle Title",
      typeId: "conversation",
      typeLabel: "Conversation",
      sessionDirectory: "/tmp/sessions/" + artifactConversationId,
      instructionsPath: `/tmp/sessions/${artifactConversationId}/instructions.md`,
      layoutPath: `/tmp/sessions/${artifactConversationId}/layout.json`,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    expect(contracts.sessionHandleSchema.parse(validHandle)).toEqual(validHandle);
    expect(() =>
      contracts.sessionHandleSchema.parse({
        ...validHandle,
        instructions: "# Rules",
      }),
    ).toThrow();
    expect(() =>
      contracts.sessionHandleSchema.parse({
        ...validHandle,
        catalog: { working: [], references: [], archived: [] },
      }),
    ).toThrow();

    const validContext = {
      ...validHandle,
      instructions: "# Rules",
      catalog: { working: [], references: [], archived: [] },
    };
    expect(contracts.sessionContextSchema.parse(validContext)).toEqual(validContext);
  });

  it("locks work session layout schema version to 1 and validates zones", () => {
    expect(contracts.WORK_SESSION_LAYOUT_SCHEMA_VERSION).toBe(1);
    const validLayout = {
      schemaVersion: 1,
      working: ["artifact-1", "artifact-2"],
      references: ["artifact-ref"],
      archived: [],
    };
    expect(contracts.workSessionLayoutSchema.parse(validLayout)).toEqual(validLayout);
    expect(() => contracts.workSessionLayoutSchema.parse({ ...validLayout, schemaVersion: 2 })).toThrow();
    expect(() => contracts.workSessionLayoutSchema.parse({ ...validLayout, working: ["../invalid"] })).toThrow();
  });

  it("locks session types schema version to 1 and validates session types document", () => {
    expect(contracts.SESSION_TYPES_SCHEMA_VERSION).toBe(1);
    const validDoc = {
      schemaVersion: 1,
      types: [
        { id: "conversation", label: "Conversation" },
        { id: "project", label: "Project" },
      ],
    };
    expect(contracts.sessionTypesDocumentSchema.parse(validDoc)).toEqual(validDoc);
    expect(() => contracts.sessionTypesDocumentSchema.parse({ ...validDoc, types: [{ id: "c", label: "  " }] })).toThrow();
  });

  it("validates optional conversation input and view state schemas", () => {
    expect(contracts.artifactConversationInputSchema.parse({})).toEqual({});
    expect(contracts.artifactConversationInputSchema.parse({
      artifactConversationId,
      conversationName: "New Conversation",
    })).toEqual({
      artifactConversationId,
      conversationName: "New Conversation",
    });
    expect(() => contracts.artifactConversationInputSchema.parse({ extra: 1 })).toThrow();

    const readyState = {
      status: "ready" as const,
      groups: [
        {
          artifactConversationId,
          conversationName: "Improve Artifact Viewer",
          currentArtifactRegisteredAt: timestamp,
          artifacts: [
            {
              artifactId: "artifact-001",
              title: "Global artifact storage",
              kind: "implementation-plan",
              registeredAt: timestamp,
              isCurrent: true,
            },
          ],
        },
      ],
      skippedCount: 0,
    };
    expect(contracts.conversationArtifactsViewStateSchema.parse({ status: "loading" })).toEqual({ status: "loading" });
    expect(contracts.conversationArtifactsViewStateSchema.parse(readyState)).toEqual(readyState);
    expect(contracts.conversationArtifactsViewStateSchema.parse({ status: "error", message: "Failed to read" })).toEqual({
      status: "error",
      message: "Failed to read",
    });
  });

  it("validates local file opening without allowing other URI schemes or extra actions", () => {
    for (const url of ["file:///D:/workspace/plan.md", "D:/workspace/plan.md", "/workspace/plan.md"]) {
      expect(contracts.webviewToExtensionMessageSchema.parse({ type: "openLocalFile", url }))
        .toEqual({ type: "openLocalFile", url });
    }
    for (const url of ["https://example.com", "command:run", "javascript:alert(1)", "./plan.md", ""]) {
      expect(contracts.webviewToExtensionMessageSchema.safeParse({ type: "openLocalFile", url }).success).toBe(false);
    }
    expect(contracts.webviewToExtensionMessageSchema.safeParse({
      type: "openLocalFile", url: "/workspace/plan.md", command: "run",
    }).success).toBe(false);
  });

  it("validates openConversationArtifact webview message and rejects arbitrary file paths", () => {
    expect(contracts.webviewToExtensionMessageSchema.parse({
      type: "openConversationArtifact",
      artifactId: "artifact-001",
    })).toEqual({
      type: "openConversationArtifact",
      artifactId: "artifact-001",
    });

    expect(() => contracts.webviewToExtensionMessageSchema.parse({
      type: "openConversationArtifact",
      artifactId: "../outside",
    })).toThrow();

    expect(() => contracts.webviewToExtensionMessageSchema.parse({
      type: "openConversationArtifact",
      artifactId: "artifact-001",
      artifactPath: "C:\\arbitrary\\path.md",
    })).toThrow();
  });

  it("keeps artifactManifestSchema strictly unchanged without conversation fields", () => {
    expect(() =>
      artifactManifestSchema.parse({
        ...manifest(),
        artifactConversationId,
      }),
    ).toThrow();
  });

  it("validates sessionWebviewToExtensionMessageSchema actions and rejects malformed payloads", () => {
    const validActions = [
      { type: "ready" },
      { type: "openArtifact", artifactId: "artifact-001" },
      { type: "openExternal", url: "https://example.com" },
      { type: "renameSession" },
      { type: "saveSessionInstructions", instructions: "## Updated guidelines" },
      { type: "selectSessionType" },
      { type: "moveArtifact", artifactId: "artifact-001", zone: "references" },
      { type: "reorderArtifact", artifactId: "artifact-001", direction: "up" },
      { type: "removeArtifact", artifactId: "artifact-001" },
      { type: "setSessionPanelExpanded", expanded: false },
      { type: "setArtifactAutoOpen", enabled: false },
    ];

    for (const action of validActions) {
      expect(contracts.sessionWebviewToExtensionMessageSchema.parse(action)).toEqual(action);
    }

    // Rejects invalid actions or malformed payloads
    expect(() => contracts.sessionWebviewToExtensionMessageSchema.parse({ type: "setArtifactAutoOpen", enabled: "false" })).toThrow();
    expect(() =>
      contracts.sessionWebviewToExtensionMessageSchema.parse({
        type: "moveArtifact",
        artifactId: "artifact-001",
        zone: "invalid-zone",
      }),
    ).toThrow();

    expect(() =>
      contracts.sessionWebviewToExtensionMessageSchema.parse({
        type: "reorderArtifact",
        artifactId: "artifact-001",
        direction: "sideways",
      }),
    ).toThrow();

    expect(() =>
      contracts.sessionWebviewToExtensionMessageSchema.parse({
        type: "unknownAction",
      }),
    ).toThrow();
  });

  it("enforces standalone vs session-linked discrimination on CreateArtifactReviewResult and InspectArtifactReviewResult", () => {
    const standaloneResult: contracts.CreateArtifactReviewResult = {
      artifactDirectory: "d:/workspace/artifacts/test",
      artifactId: "test-001",
      artifactPath: "d:/workspace/artifacts/test/artifact.md",
      artifactUrl: "file:///d:/workspace/artifacts/test/artifact.md",
      artifactLink: "[Test](file:///d:/workspace/artifacts/test/artifact.md)",
      reviewSessionId: "11111111-1111-4111-8111-111111111111",
      reviewRound: 1,
      artifactSha256: "a".repeat(64),
      lineCount: 1,
      byteSize: 7,
      kind: "plan",
      session: null,
    };

    expect(standaloneResult.session).toBeNull();
    if (standaloneResult.session === null) {
      expect("artifactConversationId" in standaloneResult).toBe(false);
    }

    const inspectionResult: contracts.InspectArtifactReviewResult = {
      artifactDirectory: "d:/workspace/artifacts/test",
      artifactId: "test-001",
      artifactPath: "d:/workspace/artifacts/test/artifact.md",
      artifactUrl: "file:///d:/workspace/artifacts/test/artifact.md",
      artifactLink: "[Test](file:///d:/workspace/artifacts/test/artifact.md)",
      reviewSessionId: "11111111-1111-4111-8111-111111111111",
      reviewRound: 1,
      artifactSha256: "a".repeat(64),
      lineCount: 1,
      byteSize: 7,
      kind: "plan",
      manifest: manifest() as any,
      comments: comments() as any,
      commentsSha256: "b".repeat(64),
      roundToken: "token-123",
      roundTokenSource: "chat-inspection",
      session: null,
    };

    expect(inspectionResult.roundTokenSource).toBe("chat-inspection");
    expect(inspectionResult.session).toBeNull();
    expect("markdown" in inspectionResult).toBe(false);

    const createWaitResult: contracts.CreateArtifactReviewResult = {
      ...standaloneResult,
      schemaVersion: contracts.ARTIFACT_SCHEMA_VERSION,
      title: "Test",
      commentsSha256: "b".repeat(64),
      comments: comments() as any,
      decision: "approve",
      submittedAt: "2026-04-12T00:00:00.000Z",
      commentsPath: "d:/workspace/artifacts/test/comments.json",
      submissionSha256: "c".repeat(64),
      roundToken: "token-wait",
      roundTokenSource: "submitted-review",
      nextAction: {
        type: "execute-approved-plan",
        instruction: "Execute the approved plan.",
      },
    };
    expect(createWaitResult.session).toBeNull();
    if ("roundTokenSource" in createWaitResult) {
      expect(createWaitResult.roundTokenSource).toBe("submitted-review");
    }

    const inspectWaitResult: contracts.InspectArtifactReviewResult = {
      ...inspectionResult,
      schemaVersion: contracts.ARTIFACT_SCHEMA_VERSION,
      title: "Test",
      commentsPath: "d:/workspace/artifacts/test/comments.json",
      decision: "revise",
      submittedAt: "2026-04-12T00:00:00.000Z",
      submissionSha256: "c".repeat(64),
      roundTokenSource: "submitted-review",
    };
    expect(inspectWaitResult.roundTokenSource).toBe("submitted-review");
    expect(inspectWaitResult.session).toBeNull();
  });

  it("validates schema-v1 artifact-source records and saveArtifactToSource webview message", () => {
    expect(contracts.ARTIFACT_SOURCE_SCHEMA_VERSION).toBe(1);
    const parsedSource = contracts.artifactSourceSchema.parse({
      schemaVersion: 1,
      sourcePath: "/workspace/docs/spec.md",
      lastSyncedSha256: "a".repeat(64),
      updatedAt: "2026-12-09T00:00:00.000Z",
    });
    expect(parsedSource.sourcePath).toBe("/workspace/docs/spec.md");
    expect(() =>
      contracts.artifactSourceSchema.parse({
        schemaVersion: 1,
        sourcePath: "/workspace/docs/spec.md",
        lastSyncedSha256: "a".repeat(64),
        updatedAt: "2026-12-09T00:00:00.000Z",
        extra: true,
      }),
    ).toThrow();
    expect(contracts.webviewToExtensionMessageSchema.parse({ type: "saveArtifactToSource" })).toEqual({
      type: "saveArtifactToSource",
    });
  });
});
