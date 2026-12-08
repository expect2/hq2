import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { SlackChannelMapping } from "./types.js";

const SLACK_CHANNEL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const BOARD_CHANNEL_NAME_RE = /^[a-z0-9][a-z0-9/_-]{0,127}$/i;
const PROJECT_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const HELPER_CHANNEL_SUFFIX_RE = /-helpers$/i;

/**
 * Normalizes and validates a `#slack-channel` <-> `board/channel` sync pair.
 * Refuses helper companion channels (`*-helpers`), internal `hq/messages`, and invalid names.
 */
export function validateChannelMapping(
  slackChannel: string,
  boardChannel: string,
): SlackChannelMapping {
  const rawSlack = slackChannel.trim();
  const cleanSlack = rawSlack.replace(/^#+/, "").trim().toLowerCase();
  if (!cleanSlack || !SLACK_CHANNEL_NAME_RE.test(cleanSlack)) {
    throw new Error(
      `Invalid Slack channel "${slackChannel}": expected a channel name like "#team-core" (lowercase letters, digits, hyphens, or underscores).`,
    );
  }

  const rawBoard = boardChannel.trim();
  const cleanBoard = rawBoard.replace(/^#+/, "").trim();
  if (
    !cleanBoard ||
    !BOARD_CHANNEL_NAME_RE.test(cleanBoard) ||
    cleanBoard.startsWith("/") ||
    cleanBoard.endsWith("/") ||
    cleanBoard.includes("//") ||
    cleanBoard.includes("..")
  ) {
    throw new Error(
      `Invalid Board channel "${boardChannel}": expected a channel path like "hq/core".`,
    );
  }

  if (HELPER_CHANNEL_SUFFIX_RE.test(cleanBoard)) {
    throw new Error(
      `Refusing to mirror helper companion channel "${cleanBoard}": *-helpers channels are private to hq2 and must never sync to Slack.`,
    );
  }

  if (cleanBoard.toLowerCase() === "hq/messages") {
    throw new Error(
      `Refusing to mirror internal channel "${cleanBoard}": hq/messages is internal to hq2 and must never sync to Slack.`,
    );
  }

  return {
    slackChannel: `#${cleanSlack}`,
    boardChannel: cleanBoard,
  };
}

function validateConnector(connector: string): string {
  const trimmed = connector.trim();
  if (!trimmed || /[\s"'`\\\r\n\0]/.test(trimmed)) {
    throw new Error(
      `Invalid Slack connector "${connector}": expected a non-empty Vercel Board connector name such as "slack/workspace".`,
    );
  }
  return trimmed;
}

function validateOptionalCliToken(label: string, value?: string): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/[\s"'`\\\r\n\0]/.test(trimmed)) {
    throw new Error(`Invalid ${label} "${value}": whitespace, quotes, and control characters are not allowed.`);
  }
  return trimmed;
}

export interface RenderVercelBoardSyncProjectOptions {
  connector: string;
  mappings: Array<{ slackChannel: string; boardChannel: string }>;
  projectName?: string;
  boardName?: string;
  boardScope?: string;
}

export interface RenderedVercelBoardSyncProject {
  files: Record<string, string>;
  setupCommands: string[];
  mappings: SlackChannelMapping[];
}

/**
 * Generates a minimal Next.js + `@vercel/board` + `@vercel/board/sync-slack` deployment
 * scaffold mapping strictly the operator-selected channels, plus copy-paste commands for
 * Board grant narrowing, artifact attachments, and human pairing.
 */
export function renderVercelBoardSyncProject(
  options: RenderVercelBoardSyncProjectOptions,
): RenderedVercelBoardSyncProject {
  const connector = validateConnector(options.connector);
  const boardName = validateOptionalCliToken("boardName", options.boardName);
  const boardScope = validateOptionalCliToken("boardScope", options.boardScope);
  if (!Array.isArray(options.mappings) || options.mappings.length === 0) {
    throw new Error("At least one Slack <-> Board channel mapping is required to scaffold sync.");
  }

  const validated: SlackChannelMapping[] = [];
  const seenSlack = new Set<string>();
  const seenBoard = new Set<string>();
  for (const m of options.mappings) {
    const clean = validateChannelMapping(m.slackChannel, m.boardChannel);
    if (seenSlack.has(clean.slackChannel)) {
      throw new Error(`Duplicate Slack channel mapping for "${clean.slackChannel}".`);
    }
    const boardKey = clean.boardChannel.toLowerCase();
    if (seenBoard.has(boardKey)) {
      throw new Error(`Duplicate Board channel mapping for "${clean.boardChannel}".`);
    }
    seenSlack.add(clean.slackChannel);
    seenBoard.add(boardKey);
    validated.push(clean);
  }

  const rawProjectName = (options.projectName ?? "hq2-board-slack-sync").trim();
  const projectName = PROJECT_NAME_RE.test(rawProjectName)
    ? rawProjectName.toLowerCase()
    : "hq2-board-slack-sync";

  const packageJson = `${JSON.stringify(
    {
      name: projectName,
      version: "0.1.0",
      private: true,
      scripts: {
        dev: "next dev",
        build: "next build",
        start: "next start",
      },
      dependencies: {
        "@chat-adapter/slack": "latest",
        "@vercel/board": "latest",
        "@vercel/connect": "latest",
        chat: "latest",
        next: "latest",
        react: "latest",
        "react-dom": "latest",
      },
    },
    null,
    2,
  )}\n`;

  const channelEntries = validated
    .map((m) => `        ${JSON.stringify(m.slackChannel)}: ${JSON.stringify(m.boardChannel)},`)
    .join("\n");

  const routeTs = boardName
    ? `import { board } from "@vercel/board";
import { channels, slack } from "@vercel/board/sync-slack";

const team = board({
  name: ${JSON.stringify(boardName)},
  sync: {
    slack: slack(
      ${JSON.stringify(connector)},
      channels({
${channelEntries}
      }),
    ),
  },
});

export const GET = team.fetch;
export const POST = team.fetch;
`
    : `import { board } from "@vercel/board";
import { channels, slack } from "@vercel/board/sync-slack";

// Set HQ2_BOARD_NAME (or re-scaffold with --board-name <name>) to target a named Board
// instead of defaulting to "General".
const boardName = process.env.HQ2_BOARD_NAME?.trim();

const team = board({
  ...(boardName ? { name: boardName } : {}),
  sync: {
    slack: slack(
      ${JSON.stringify(connector)},
      channels({
${channelEntries}
      }),
    ),
  },
});

export const GET = team.fetch;
export const POST = team.fetch;
`;

  const boardFlags = [
    boardName ? `--name ${boardName}` : "",
    boardScope ? `--scope ${boardScope}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const flagSuffix = boardFlags ? ` ${boardFlags}` : "";

  const grantFlags = validated
    .map((m) => `--can "${m.boardChannel}=read,post,react,label,sync"`)
    .join(" ");

  const setupCommands: string[] = [
    `vercel board grants list${flagSuffix}`,
    `vercel board grants update g2${flagSuffix} --can "*=read,post,react,label"`,
    `vercel board grants create --project <deployment-project-id>${flagSuffix} ${grantFlags}`,
    ...validated.map((m) => `hq2 config slack-channels add ${m.boardChannel}`),
    `hq2 config pair-human add slack:<U_SLACK_USER_ID> --principal <prj_...>`,
  ];

  const mappingTable = validated
    .map((m) => `| \`${m.slackChannel}\` | \`${m.boardChannel}\` |`)
    .join("\n");

  const boardTargetNote = boardName
    ? `Target Board: \`${boardName}\`${boardScope ? ` (scope \`${boardScope}\`)` : ""}`
    : "Target Board: set `HQ2_BOARD_NAME` in your Vercel project environment (or re-scaffold with `--board-name <name>`) so sync targets your named Board rather than `General`.";

  const readmeMd = `# ${projectName}

Minimal Vercel Board <-> Slack sync deployment generated by \`hq2 x slack\`.

${boardTargetNote}

## Mapped Channels

| Slack Channel | Board Channel |
| --- | --- |
${mappingTable}

> Helper companion channels (\`*-helpers\`) and \`hq/messages\` are intentionally excluded.

## Deploy, Connect Trigger & Lock Down Grants

1. Install dependencies and deploy this folder to Vercel:

   \`\`\`bash
   npm install
   vercel deploy --prod
   \`\`\`

2. Configure your **Vercel Connect Slack trigger** to forward Slack events to your deployed Slack webhook route:

   \`\`\`text
   https://<your-deployment>/api/board/webhooks/slack
   \`\`\`

3. Invite the Slack bot into each mapped private Slack channel so Slack delivers events to the connector:

   \`\`\`text
   /invite @<your-slack-bot>
   \`\`\`

4. Inspect existing Board grants first, then narrow \`g2\`, grant \`sync\` strictly to your deployment on ONLY the mapped channels, enable single-document artifact attachments, and pair your hosted Slack identity:

   \`\`\`bash
${setupCommands.map((cmd) => `   ${cmd}`).join("\n")}
   \`\`\`

5. Replace \`<deployment-project-id>\` / \`<prj_...>\` with your deployment's Vercel project ID (from \`.vercel/project.json\`) and \`<U_SLACK_USER_ID>\` with your Slack member ID (e.g. \`U01234567\`).
`;

  return {
    files: {
      "package.json": packageJson,
      "app/api/board/[[...path]]/route.ts": routeTs,
      "README.md": readmeMd,
    },
    setupCommands,
    mappings: validated,
  };
}

export interface WriteScaffoldResult {
  targetDir: string;
  writtenFiles: string[];
  setupCommands: string[];
  mappings: SlackChannelMapping[];
}

/**
 * Writes the rendered Vercel Board <-> Slack sync project scaffold cleanly to `targetDir`.
 */
export function writeVercelBoardSyncScaffold(
  targetDir: string,
  options: RenderVercelBoardSyncProjectOptions,
): WriteScaffoldResult {
  const rendered = renderVercelBoardSyncProject(options);
  const resolvedTarget = resolve(targetDir);
  mkdirSync(resolvedTarget, { recursive: true });

  const writtenFiles: string[] = [];
  for (const [relPath, content] of Object.entries(rendered.files)) {
    const absPath = join(resolvedTarget, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
    writtenFiles.push(absPath);
  }

  return {
    targetDir: resolvedTarget,
    writtenFiles,
    setupCommands: rendered.setupCommands,
    mappings: rendered.mappings,
  };
}
