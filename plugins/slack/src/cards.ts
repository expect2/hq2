import { redactSecretsInText } from "./secrets.js";
import type { ApprovalCardSummary, SlackPendingInteractionItem } from "./types.js";

export const ACTION_APPROVAL_ALLOW_ONCE = "hq2_approval_allow_once";
export const ACTION_APPROVAL_DENY = "hq2_approval_deny";

export const SLACK_SECTION_TEXT_LIMIT = 3000;
const DETAIL_CODE_BUDGET = 2200;

const FILE_MODIFICATION_TOOL_RE =
  /\b(?:file\s*change|edit|write|patch|apply_patch|multiedit|notebookedit)\b/i;
const FILE_MODIFICATION_TITLE_RE = /approve\s+file\s+changes?/i;
const FILE_WRITE_TOOL_RE = /\b(?:write|write_file|create_file)\b/i;
const MULTI_EDIT_TOOL_RE = /\bmultiedit\b/i;
const INCOMPLETE_FILE_CHANGE_NOTE =
  "File change details are incomplete for phone review — decide in hq2 Activity";

function isFileModificationSummary(summary: Pick<ApprovalCardSummary, "toolName" | "title">): boolean {
  return (
    FILE_MODIFICATION_TOOL_RE.test(summary.toolName ?? "") ||
    FILE_MODIFICATION_TITLE_RE.test(summary.title ?? "")
  );
}

function hasCompleteProposedEditSummary(
  summary: Pick<ApprovalCardSummary, "toolName" | "proposedEdit">,
): boolean {
  const edit = summary.proposedEdit;
  if (!edit || typeof edit.filePath !== "string" || !edit.filePath.trim()) {
    return false;
  }
  if (edit.edits !== undefined) {
    if (!Array.isArray(edit.edits) || edit.edits.length === 0) {
      return false;
    }
    return edit.edits.every(
      (entry) =>
        Boolean(entry) &&
        typeof entry.newText === "string" &&
        typeof entry.oldText === "string",
    );
  }
  if (MULTI_EDIT_TOOL_RE.test(summary.toolName ?? "")) {
    return false;
  }
  if (typeof edit.newText !== "string") {
    return false;
  }
  return FILE_WRITE_TOOL_RE.test(summary.toolName ?? "") || typeof edit.oldText === "string";
}

export interface SlackTextObject {
  type: "plain_text" | "mrkdwn";
  text: string;
  emoji?: boolean;
}

export interface SlackButtonElement {
  type: "button";
  text: SlackTextObject;
  action_id: string;
  value: string;
  style?: "primary" | "danger";
}

export type SlackBlock =
  | {
      type: "header";
      text: SlackTextObject;
    }
  | {
      type: "section";
      text: SlackTextObject;
    }
  | {
      type: "context";
      elements: SlackTextObject[];
    }
  | {
      type: "actions";
      block_id?: string;
      elements: SlackButtonElement[];
    }
  | {
      type: "divider";
    };

export interface SlackCardPayload {
  text: string;
  blocks: SlackBlock[];
}

export function sanitizeSlackMrkdwn(input: string, maxLen = 2800): string {
  const redacted = redactSecretsInText(input).replace(/\r\n/g, "\n").trim();
  if (redacted.length <= maxLen) return redacted;
  return `${redacted.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function sanitizeCodeBlock(input: string, maxLen = DETAIL_CODE_BUDGET): string {
  const cleaned = sanitizeSlackMrkdwn(input, maxLen).replace(/```/g, "`\u200b``");
  return `\`\`\`\n${cleaned}\n\`\`\``;
}

function escapeFenceRaw(input: string): string {
  return redactSecretsInText(input).replace(/\r\n/g, "\n").replace(/```/g, "`\u200b``");
}

function formatFullProposedEdit(edit: NonNullable<ApprovalCardSummary["proposedEdit"]>): string {
  const parts: string[] = [];
  if (Array.isArray(edit.edits) && edit.edits.length > 0) {
    const countLabel = `${edit.edits.length} ${edit.edits.length === 1 ? "edit" : "edits"}`;
    if (edit.filePath?.trim()) {
      parts.push(`*Proposed edit:* \`${sanitizeSlackMrkdwn(edit.filePath.trim(), 200)}\` _(${countLabel})_`);
    } else {
      parts.push(`*Proposed edit:* _(${countLabel})_`);
    }
    for (let i = 0; i < edit.edits.length; i++) {
      const item = edit.edits[i]!;
      const itemScope =
        item.replaceAll === true ? "replaces all occurrences" : "single occurrence";
      parts.push(`*Edit ${i + 1} of ${edit.edits.length}* _(${itemScope})_`);
      if (item.oldText !== undefined) {
        parts.push(`*Before:*\n\`\`\`\n${escapeFenceRaw(item.oldText)}\n\`\`\``);
      }
      parts.push(`*After:*\n\`\`\`\n${escapeFenceRaw(item.newText)}\n\`\`\``);
    }
    return parts.join("\n");
  }

  const scopeNote = edit.replaceAll === true ? " _(replaces all occurrences)_" : "";
  if (edit.filePath?.trim()) {
    parts.push(`*Proposed edit:* \`${sanitizeSlackMrkdwn(edit.filePath.trim(), 200)}\`${scopeNote}`);
  } else {
    parts.push(`*Proposed edit:*${scopeNote}`);
  }
  if (edit.oldText !== undefined && edit.oldText.length > 0) {
    parts.push(`*Before:*\n\`\`\`\n${escapeFenceRaw(edit.oldText)}\n\`\`\``);
  }
  if (edit.newText !== undefined) {
    parts.push(`*After:*\n\`\`\`\n${escapeFenceRaw(edit.newText)}\n\`\`\``);
  }
  return parts.join("\n");
}

export function formatWaitDuration(requestedAt: string | undefined, nowMs = Date.now()): string {
  if (!requestedAt) return "just now";
  const parsed = Date.parse(requestedAt);
  if (!Number.isFinite(parsed)) return "just now";
  const diffMs = Math.max(0, nowMs - parsed);
  const totalMinutes = Math.floor(diffMs / 60_000);
  if (totalMinutes < 1) return "<1m";
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const mins = totalMinutes % 60;
  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (hours > 0) {
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  return `${mins}m`;
}

export function extractApprovalCardSummary(item: SlackPendingInteractionItem): ApprovalCardSummary {
  const edit = item.interaction.proposedEdit;
  return {
    agentName: item.agentName,
    teamName: item.teamName,
    host: item.host,
    toolName: item.interaction.toolName,
    kind: item.interaction.kind,
    title: item.interaction.title,
    detail: item.interaction.detail,
    proposedEdit: edit
      ? {
          ...(edit.filePath !== undefined ? { filePath: edit.filePath } : {}),
          ...(edit.oldText !== undefined ? { oldText: edit.oldText } : {}),
          ...(edit.newText !== undefined ? { newText: edit.newText } : {}),
          ...(edit.replaceAll === true ? { replaceAll: true } : {}),
          ...(Array.isArray(edit.edits)
            ? {
                edits: edit.edits.map((e) => ({
                  ...(e.oldText !== undefined ? { oldText: e.oldText } : {}),
                  newText: e.newText,
                  ...(e.replaceAll === true ? { replaceAll: true } : {}),
                })),
              }
            : {}),
        }
      : undefined,
    proposedEditPath: edit?.filePath,
    singleActionEligible: item.singleActionEligible,
    scopeNote: item.scopeNote,
    requestedAt: item.interaction.requestedAt,
  };
}

function buildSummaryBlocks(summary: ApprovalCardSummary): {
  blocks: SlackBlock[];
  actionTruncated: boolean;
} {
  let actionTruncated = false;

  const metaParts = [
    `*${sanitizeSlackMrkdwn(summary.agentName, 80)}*`,
    summary.teamName ? `#${sanitizeSlackMrkdwn(summary.teamName, 80)}` : undefined,
    `host: \`${sanitizeSlackMrkdwn(summary.host || "local", 64)}\``,
    summary.toolName ? `tool: \`${sanitizeSlackMrkdwn(summary.toolName, 64)}\`` : `kind: \`${summary.kind}\``,
  ].filter(Boolean);

  const headerText = sanitizeSlackMrkdwn(
    summary.toolName
      ? `${summary.agentName} · ${summary.toolName}`
      : `${summary.agentName} · ${summary.kind}`,
    150,
  );

  const rawTitle = redactSecretsInText(summary.title || "Approval requested").replace(/\r\n/g, "\n").trim();
  if (rawTitle.length > 300) {
    actionTruncated = true;
  }
  const titleLine = `*${sanitizeSlackMrkdwn(rawTitle, 300)}*`;
  const detailSource =
    summary.detail?.trim() ||
    (!summary.proposedEdit && summary.proposedEditPath
      ? `File: ${summary.proposedEditPath}`
      : undefined);

  let sectionText = titleLine;
  if (detailSource) {
    const fullDetailEscaped = escapeFenceRaw(detailSource);
    const fullDetailSection = `${titleLine}\n\`\`\`\n${fullDetailEscaped}\n\`\`\``;
    if (fullDetailSection.length <= SLACK_SECTION_TEXT_LIMIT) {
      sectionText = fullDetailSection;
    } else {
      actionTruncated = true;
      const budget = Math.max(
        200,
        Math.min(DETAIL_CODE_BUDGET, SLACK_SECTION_TEXT_LIMIT - titleLine.length - 16),
      );
      sectionText = `${titleLine}\n${sanitizeCodeBlock(detailSource, budget)}`;
    }
  }
  if (sectionText.length > SLACK_SECTION_TEXT_LIMIT) {
    actionTruncated = true;
    sectionText = `${sectionText.slice(0, SLACK_SECTION_TEXT_LIMIT - 1)}…`;
  }

  const blocks: SlackBlock[] = [
    {
      type: "header",
      text: { type: "plain_text", text: headerText, emoji: true },
    },
    {
      type: "context",
      elements: [{ type: "mrkdwn", text: metaParts.join("  ·  ") }],
    },
    {
      type: "section",
      text: { type: "mrkdwn", text: sectionText },
    },
  ];

  if (summary.proposedEdit) {
    const fullEditSection = formatFullProposedEdit(summary.proposedEdit);
    if (fullEditSection.length <= SLACK_SECTION_TEXT_LIMIT) {
      blocks.push({
        type: "section",
        text: { type: "mrkdwn", text: fullEditSection },
      });
    } else {
      actionTruncated = true;
      const hasBatchEdits =
        Array.isArray(summary.proposedEdit.edits) && summary.proposedEdit.edits.length > 0;
      const scopeLabel = hasBatchEdits
        ? `${summary.proposedEdit.edits!.length} edits; too large for full Slack preview`
        : summary.proposedEdit.replaceAll === true
          ? "replaces all occurrences; too large for full Slack preview"
          : "too large for full Slack preview";
      const previewHeader = summary.proposedEdit.filePath?.trim()
        ? `*Proposed edit:* \`${sanitizeSlackMrkdwn(summary.proposedEdit.filePath.trim(), 200)}\` _(${scopeLabel})_`
        : `*Proposed edit:* _(${scopeLabel})_`;
      const previewBudget = Math.max(200, SLACK_SECTION_TEXT_LIMIT - previewHeader.length - 32);
      const rawPreviewBody = hasBatchEdits
        ? summary.proposedEdit.edits!
            .map((e, idx) =>
              [
                `# Edit ${idx + 1} (${e.replaceAll === true ? "replaces all occurrences" : "single occurrence"})`,
                e.oldText !== undefined ? `--- before\n${e.oldText}` : "",
                `+++ after\n${e.newText}`,
              ]
                .filter(Boolean)
                .join("\n"),
            )
            .join("\n\n")
        : [
            summary.proposedEdit.oldText ? `--- before\n${summary.proposedEdit.oldText}` : "",
            summary.proposedEdit.newText !== undefined
              ? `+++ after\n${summary.proposedEdit.newText}`
              : "",
          ]
            .filter(Boolean)
            .join("\n");
      const previewBody = sanitizeCodeBlock(rawPreviewBody, previewBudget);
      blocks.push({
        type: "section",
        text: { type: "mrkdwn", text: `${previewHeader}\n${previewBody}` },
      });
    }
  }

  return { blocks, actionTruncated };
}

/**
 * Builds a Block Kit DM card for a live pending interaction.
 * Strict A35@3 single-action gate: ONLY includes Allow once / Deny buttons when
 * `item.singleActionEligible === true` AND the complete reviewable action (including
 * full `detail` and full `proposedEdit` before/after text) fits without truncation.
 */
export function buildApprovalCard(item: SlackPendingInteractionItem): SlackCardPayload {
  const summary = extractApprovalCardSummary(item);
  const { blocks, actionTruncated } = buildSummaryBlocks(summary);

  const fallback = sanitizeSlackMrkdwn(
    `Approval needed: ${item.agentName}${item.teamName ? ` (#${item.teamName})` : ""} · ${item.interaction.toolName ?? item.interaction.kind} — ${item.interaction.title}`,
    300,
  );

  const incompleteFileChange =
    isFileModificationSummary(summary) && !hasCompleteProposedEditSummary(summary);

  if (item.singleActionEligible === true && !actionTruncated && !incompleteFileChange) {
    const buttonValue = JSON.stringify({
      sessionId: item.sessionId,
      interactionId: item.interaction.id,
      host: item.host,
    });
    blocks.push({
      type: "actions",
      block_id: "hq2_approval_actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "Allow once", emoji: true },
          style: "primary",
          action_id: ACTION_APPROVAL_ALLOW_ONCE,
          value: buttonValue,
        },
        {
          type: "button",
          text: { type: "plain_text", text: "Deny", emoji: true },
          style: "danger",
          action_id: ACTION_APPROVAL_DENY,
          value: buttonValue,
        },
      ],
    });
  } else if (item.singleActionEligible !== true) {
    const note = sanitizeSlackMrkdwn(
      item.scopeNote ?? "Broader scope approval — decide in hq2 Activity",
      500,
    );
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: `:warning: ${note}` }],
    });
  } else if (incompleteFileChange) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: `:warning: ${INCOMPLETE_FILE_CHANGE_NOTE}` }],
    });
  } else {
    blocks.push({
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: ":warning: Full action detail is too large to display completely in Slack — review and decide in hq2 Activity",
        },
      ],
    });
  }

  return { text: fallback, blocks };
}

/**
 * Replaces any action buttons on an approval card with an explicit settled status line,
 * preserving the original request summary.
 */
export function buildSettledApprovalCard(
  card: SlackCardPayload | ApprovalCardSummary,
  statusLine: string,
): SlackCardPayload {
  const cleanStatus = sanitizeSlackMrkdwn(statusLine, 300);

  if ("blocks" in card) {
    const preserved = card.blocks.filter(
      (b) => b.type !== "actions",
    );
    preserved.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: `*Status:* ${cleanStatus}` }],
    });
    return {
      text: sanitizeSlackMrkdwn(`${card.text} — ${cleanStatus}`, 300),
      blocks: preserved,
    };
  }

  const { blocks } = buildSummaryBlocks(card);
  blocks.push({
    type: "context",
    elements: [{ type: "mrkdwn", text: `*Status:* ${cleanStatus}` }],
  });
  const fallback = sanitizeSlackMrkdwn(
    `${card.agentName}${card.teamName ? ` (#${card.teamName})` : ""} · ${card.toolName ?? card.kind} — ${cleanStatus}`,
    300,
  );
  return { text: fallback, blocks };
}

/**
 * Removes buttons from an open approval card when phone approvals are paused,
 * without answering the underlying interaction.
 */
export function buildPausedApprovalCard(
  card: SlackCardPayload | ApprovalCardSummary,
): SlackCardPayload {
  return buildSettledApprovalCard(
    card,
    "Phone approvals paused — still waiting in hq2 Activity",
  );
}

/**
 * Builds a single concise Needs-You digest DM summarizing total waiting count,
 * per-team breakdown, wait durations, and each pending item.
 */
export function buildNeedsYouDigestCard(
  items: readonly SlackPendingInteractionItem[],
  nowMs = Date.now(),
): SlackCardPayload {
  const count = items.length;
  const headerText = `Needs You · ${count} waiting`;

  if (count === 0) {
    return {
      text: "Needs You digest: nothing waiting for you.",
      blocks: [
        {
          type: "header",
          text: { type: "plain_text", text: "Needs You · 0 waiting", emoji: true },
        },
        {
          type: "section",
          text: { type: "mrkdwn", text: "Nothing is currently waiting for your response in hq2." },
        },
      ],
    };
  }

  // Group counts per team (or standalone)
  const teamCounts = new Map<string, number>();
  for (const item of items) {
    const label = item.teamName ? `#${item.teamName}` : "standalone";
    teamCounts.set(label, (teamCounts.get(label) ?? 0) + 1);
  }
  const teamSummary = [...teamCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([label, n]) => `${label}: *${n}*`)
    .join("  ·  ");

  const blocks: SlackBlock[] = [
    {
      type: "header",
      text: { type: "plain_text", text: headerText, emoji: true },
    },
    {
      type: "context",
      elements: [{ type: "mrkdwn", text: `By team: ${teamSummary}` }],
    },
    { type: "divider" },
  ];

  // Format each item cleanly while respecting Slack's 3000-char section and 50-block limits
  const maxItems = 25;
  const lines: string[] = [];
  for (const item of items.slice(0, maxItems)) {
    const wait = formatWaitDuration(item.interaction.requestedAt, nowMs);
    const teamTag = item.teamName ? ` (#${sanitizeSlackMrkdwn(item.teamName, 40)})` : "";
    const tool = item.interaction.toolName ?? item.interaction.kind;
    const mode = item.singleActionEligible ? "single-action" : "Activity only";
    const title = sanitizeSlackMrkdwn(item.interaction.title || "Waiting for input", 120);
    lines.push(
      `• *${sanitizeSlackMrkdwn(item.agentName, 50)}*${teamTag} · \`${sanitizeSlackMrkdwn(tool, 40)}\` · ${wait} · _${mode}_ — ${title}`,
    );
  }
  if (items.length > maxItems) {
    lines.push(`• _…and ${items.length - maxItems} more in hq2 Activity_`);
  }

  // Chunk lines into sections under SLACK_SECTION_TEXT_LIMIT
  let chunk = "";
  for (const line of lines) {
    const candidate = chunk ? `${chunk}\n${line}` : line;
    if (candidate.length > SLACK_SECTION_TEXT_LIMIT - 100 && chunk) {
      blocks.push({
        type: "section",
        text: { type: "mrkdwn", text: chunk },
      });
      chunk = line;
    } else {
      chunk = candidate;
    }
  }
  if (chunk) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: chunk },
    });
  }

  return {
    text: `Needs You: ${count} waiting (${teamSummary.replace(/\*/g, "")})`,
    blocks,
  };
}
