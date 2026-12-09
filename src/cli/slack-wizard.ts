import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  buildIdentityAppManifest,
  buildSlackAppManifest,
  buildSlackManifestInstallUrl,
  buildSlackOAuthAuthorizeUrl,
} from "../../plugins/slack/src/manifest.js";
import {
  startLocalSlackOAuthServer,
  type LocalSlackOAuthServer,
} from "../../plugins/slack/src/oauth-server.js";
import {
  redactSecretsInText,
  validateAppToken,
  validateBotToken,
  validateConfigRefreshToken,
} from "../../plugins/slack/src/secrets.js";
import {
  SlackApiClient,
  type SlackChannelSummary,
} from "../../plugins/slack/src/socket-mode.js";
import type { SlackAgentIdentity, SlackTeamLink } from "../../plugins/slack/src/types.js";
import type { DaemonSnapshot, Team } from "../shared/protocol.js";

export interface SlackWizardDaemonClient {
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  snapshot(): Promise<DaemonSnapshot>;
}

export interface SlackWizardDeps {
  client: SlackWizardDaemonClient;
  api?: SlackApiClient;
  promptLine?: (question: string) => Promise<string>;
  promptSecret?: (question: string) => Promise<string>;
  promptConfirm?: (question: string, defaultYes?: boolean) => Promise<boolean>;
  openUrl?: (url: string) => Promise<boolean> | boolean;
  startOAuthServer?: () => Promise<LocalSlackOAuthServer>;
  out?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  oauthTimeoutMs?: number;
  pairingTimeoutMs?: number;
  autoApproveInstall?: boolean;
  bundledPluginDir?: string;
}

export interface SlackWizardResult {
  installedPlugin: boolean;
  mode: "oauth" | "manual";
  hubAppId?: string;
  workspaceTeamId?: string;
  pairedUserId?: string;
  linkedTeam?: SlackTeamLink;
  provisionedAgents: string[];
  testDmSent: boolean;
}

export function resolveBundledSlackPluginDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "..", "..", "plugins", "slack"),
    resolve(here, "..", "plugins", "slack"),
    resolve(process.cwd(), "plugins", "slack"),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, "hq2-plugin.json"))) {
      return dir;
    }
  }
  return candidates[0]!;
}

async function defaultPromptLine(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return await new Promise<string>((resolveAnswer) => {
    rl.question(question, (answer) => {
      rl.close();
      resolveAnswer(answer.trim());
    });
  });
}

async function defaultPromptSecret(question: string): Promise<string> {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== "function") {
    return await defaultPromptLine(question);
  }
  return await new Promise<string>((resolveSecret, rejectSecret) => {
    process.stdout.write(question);
    let value = "";
    const wasRaw = process.stdin.isRaw;
    process.stdin.setRawMode(true);
    process.stdin.resume();

    const cleanup = () => {
      process.stdin.off("data", onData);
      try {
        process.stdin.setRawMode(Boolean(wasRaw));
      } catch {
        // ignore
      }
      process.stdin.pause();
    };

    const onData = (chunk: Buffer | string) => {
      const str = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const ch of str) {
        if (ch === "\u0003") {
          cleanup();
          process.stdout.write("\n");
          rejectSecret(new Error("Setup cancelled by user."));
          return;
        }
        if (ch === "\r" || ch === "\n") {
          cleanup();
          process.stdout.write("\n");
          resolveSecret(value.trim());
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          if (value.length > 0) {
            value = value.slice(0, -1);
          }
          continue;
        }
        value += ch;
      }
    };

    process.stdin.on("data", onData);
  });
}

async function defaultPromptConfirm(
  question: string,
  defaultYes = true,
  promptLineFn: (q: string) => Promise<string> = defaultPromptLine,
): Promise<boolean> {
  const suffix = defaultYes ? " [Y/n] " : " [y/N] ";
  const raw = (await promptLineFn(`${question}${suffix}`)).trim().toLowerCase();
  if (!raw) return defaultYes;
  return raw === "y" || raw === "yes";
}

async function defaultSleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

const REQUIRED_SLACK_PERMISSIONS = [
  "network",
  "approval-control",
  "exec",
  "board",
  "session-control",
] as const;

export async function ensureBundledSlackPluginInstalled(deps: {
  client: SlackWizardDaemonClient;
  promptConfirm: (question: string, defaultYes?: boolean) => Promise<boolean>;
  out: (line: string) => void;
  autoApproveInstall?: boolean;
  bundledPluginDir?: string;
}): Promise<boolean> {
  const snap = await deps.client.snapshot();
  const existing = snap.plugins.find((p) => p.id === "slack");
  const hasAllPerms =
    existing &&
    REQUIRED_SLACK_PERMISSIONS.every((perm) => existing.permissions.includes(perm));

  if (existing && existing.enabled && existing.state === "active" && hasAllPerms) {
    return false;
  }

  const pluginDir = deps.bundledPluginDir ?? resolveBundledSlackPluginDir();
  if (!existsSync(join(pluginDir, "hq2-plugin.json"))) {
    throw new Error(
      `Bundled Slack plugin not found at ${pluginDir}. Install manually with \`hq2 plugin install ./plugins/slack\`.`,
    );
  }

  if (!deps.autoApproveInstall) {
    deps.out("");
    deps.out("The first-party hq2 Slack plugin needs to be installed/updated on hq2d.");
    deps.out(`  Permissions: ${REQUIRED_SLACK_PERMISSIONS.join(", ")}`);
    deps.out("  Note: approval-control lets this plugin approve single-action agent permissions on your behalf.");
    const ok = await deps.promptConfirm("Install and enable the bundled hq2 Slack plugin?", true);
    if (!ok) {
      throw new Error("Slack setup cancelled: bundled Slack plugin was not approved.");
    }
  }

  await deps.client.call("plugin.install", {
    spec: pluginDir,
    link: false,
    approvePermissions: true,
  });
  await deps.client.call("plugin.setEnabled", { id: "slack", enabled: true });
  deps.out("Installed and enabled bundled hq2 Slack plugin.");
  return true;
}

/**
 * Interactive 1-command `hq2 slack setup` wizard.
 * Provisions Hub `@hq2`, pairs operator (verified OAuth or challenge code — never unauthenticated random DMs),
 * links a team channel, provisions per-agent Identity Apps (1 click each, `socket_mode_enabled: false`),
 * auto-invites teammates, enables phone approvals, and sends a live test DM.
 */
export async function runSlackSetupWizard(deps: SlackWizardDeps): Promise<SlackWizardResult> {
  const api = deps.api ?? new SlackApiClient();
  const out = deps.out ?? ((line: string) => console.log(line));
  const promptLine = deps.promptLine ?? defaultPromptLine;
  const promptSecret = deps.promptSecret ?? defaultPromptSecret;
  const promptConfirm =
    deps.promptConfirm ?? ((q: string, d = true) => defaultPromptConfirm(q, d, promptLine));
  const openUrl = deps.openUrl ?? (() => false);
  const sleep = deps.sleep ?? defaultSleep;
  const oauthTimeoutMs = deps.oauthTimeoutMs ?? 180_000;
  const pairingTimeoutMs = deps.pairingTimeoutMs ?? 120_000;

  const installedPlugin = await ensureBundledSlackPluginInstalled({
    client: deps.client,
    promptConfirm,
    out,
    autoApproveInstall: deps.autoApproveInstall,
    bundledPluginDir: deps.bundledPluginDir,
  });

  // Start ONE ephemeral localhost OAuth callback server BEFORE calling apps.manifest.create
  let oauthServer: LocalSlackOAuthServer | null = null;
  try {
    oauthServer = await (deps.startOAuthServer ?? startLocalSlackOAuthServer)();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    out(`Warning: could not bind localhost OAuth callback (${redactSecretsInText(msg)}); manual token setup remains available.`);
  }

  let mode: "oauth" | "manual" = "manual";
  let configAccessToken: string | undefined;
  let configRefreshToken: string | undefined;
  let configTokenExpiresAt: number | undefined;
  let hubAppId: string | undefined;
  let hubBotToken: string | undefined;
  let hubAppToken: string | undefined;
  let hubBotUserId: string | undefined;
  let hubBotId: string | undefined;
  let workspaceTeamId: string | undefined;
  let workspaceTeamName: string | undefined;
  let oauthAuthedUserId: string | undefined;

  const provisionedAgents: string[] = [];
  let linkedTeam: SlackTeamLink | undefined;
  let pairedUserId: string | undefined;
  let testDmSent = false;

  try {
    out("");
    out("=== Step 1 of 3: Connect @hq2 Hub App ===");
    out("For 1-click automated setup, open: https://api.slack.com/apps");
    out("Scroll to 'Your App Configuration Tokens' -> 'Generate Token' and copy the Refresh Token (xoxe-...).");
    out("Press Enter with a blank value to use manual token setup instead (e.g. if Admin Approval is required).");

    const rawRefresh = (await promptSecret("App Configuration Refresh Token (xoxe-..., or Enter for manual): ")).trim();

    if (rawRefresh && oauthServer) {
      const validatedRefresh = validateConfigRefreshToken(rawRefresh);
      const rotated = await api.rotateConfigToken(validatedRefresh);
      configAccessToken = rotated.token;
      configRefreshToken = rotated.refreshToken;
      configTokenExpiresAt = rotated.expiresAt;
      if (rotated.teamId) workspaceTeamId = rotated.teamId;

      const hubManifest = buildSlackAppManifest({
        redirectUrls: [oauthServer.redirectUri],
      });
      const created = await api.createAppFromManifest(configAccessToken, hubManifest);
      hubAppId = created.appId;

      const flow = oauthServer.createFlow();
      const authorizeUrl = buildSlackOAuthAuthorizeUrl({
        clientId: created.credentials.clientId,
        scopes: hubManifest.oauth_config.scopes.bot,
        redirectUri: oauthServer.redirectUri,
        state: flow.state,
      });

      out("");
      out(`Created @hq2 app (${hubAppId}). Click Allow in your browser to install it:`);
      out(`  ${authorizeUrl}`);
      await openUrl(authorizeUrl);

      try {
        const { code } = await flow.waitForCode(oauthTimeoutMs);
        const exchanged = await api.exchangeOAuthCode({
          clientId: created.credentials.clientId,
          clientSecret: created.credentials.clientSecret,
          code,
          redirectUri: oauthServer.redirectUri,
        });
        hubBotToken = validateBotToken(exchanged.accessToken);
        hubBotUserId = exchanged.botUserId;
        workspaceTeamId = exchanged.teamId || workspaceTeamId;
        workspaceTeamName = exchanged.teamName;
        oauthAuthedUserId = exchanged.authedUserId;
        mode = "oauth";
        out(`Authorized @hq2 in workspace ${workspaceTeamName ?? workspaceTeamId ?? "(unknown)"}.`);
      } catch (oauthErr) {
        const msg = oauthErr instanceof Error ? oauthErr.message : String(oauthErr);
        out(`Localhost OAuth did not complete (${redactSecretsInText(msg)}). Falling back to manual bot token paste.`);
        const manualBot = await promptSecret("Paste @hq2 Bot User OAuth Token (xoxb-...): ");
        hubBotToken = validateBotToken(manualBot);
        mode = "manual";
      }

      out("");
      out(`Now create @hq2's single Socket Mode App-Level Token (scope: connections:write):`);
      out(`  https://api.slack.com/apps/${hubAppId}/general`);
      out("  Basic Information -> App-Level Tokens -> Generate Token and Scopes -> connections:write");
      const rawAppToken = await promptSecret("App-Level Token (xapp-...): ");
      hubAppToken = validateAppToken(rawAppToken);
    } else {
      mode = "manual";
      const manifest = buildSlackAppManifest(
        oauthServer ? { redirectUrls: [oauthServer.redirectUri] } : undefined,
      );
      const installUrl = buildSlackManifestInstallUrl(manifest);
      out("");
      out("Manual Setup: Create & install @hq2 in 2 clicks:");
      out(`  ${installUrl}`);
      out("  1. Click Create -> Install to Workspace -> copy Bot User OAuth Token (xoxb-...).");
      out("  2. Basic Information -> App-Level Tokens -> add scope `connections:write` -> copy xapp-....");

      const rawBot = await promptSecret("Bot User OAuth Token (xoxb-...): ");
      hubBotToken = validateBotToken(rawBot);
      const rawApp = await promptSecret("App-Level Token (xapp-...): ");
      hubAppToken = validateAppToken(rawApp);
    }

    // Verify hub bot token with auth.test
    const auth = await api.authTest(hubBotToken);
    hubBotUserId = hubBotUserId || auth.userId;
    hubBotId = auth.botId;
    workspaceTeamId = workspaceTeamId || auth.teamId;
    workspaceTeamName = workspaceTeamName || auth.teamName;

    // Persist Hub tokens & metadata into plugin secret store
    await deps.client.call("plugin.rpc", {
      pluginId: "slack",
      method: "slack.saveHubSetup",
      params: {
        botToken: hubBotToken,
        appToken: hubAppToken,
        ...(configAccessToken ? { configAccessToken } : {}),
        ...(configRefreshToken ? { configRefreshToken } : {}),
        ...(configTokenExpiresAt ? { configTokenExpiresAt } : {}),
        workspaceTeamId,
        hubAppId,
        hubBotUserId,
        hubBotId,
      },
    });

    // === Step 2: Verified Operator Pairing ===
    out("");
    out("=== Step 2 of 3: Verify Operator Pairing ===");
    if (oauthAuthedUserId) {
      const confirmed = await promptConfirm(
        `Pair Slack user ${oauthAuthedUserId} in workspace ${workspaceTeamName ?? workspaceTeamId ?? "current"} as operator?`,
        true,
      );
      if (confirmed) {
        const res = await deps.client.call<{ slackUserId: string }>("plugin.rpc", {
          pluginId: "slack",
          method: "slack.confirmPairing",
          params: {
            mode: "oauth",
            userId: oauthAuthedUserId,
            teamId: workspaceTeamId,
          },
        });
        pairedUserId = res.slackUserId;
        out(`Verified operator pairing: ${pairedUserId}.`);
      }
    }

    if (!pairedUserId) {
      const challenge = await deps.client.call<{ code: string; expiresAt: number }>("plugin.rpc", {
        pluginId: "slack",
        method: "slack.startPairingChallenge",
        params: {},
      });
      out(`To verify your Slack identity, DM this exact single-use code to @hq2 (expires in 5 minutes):`);
      out(`  ${challenge.code}`);
      out("Waiting for your DM...");

      const deadline = Date.now() + pairingTimeoutMs;
      let candidate: { userId: string; teamId: string; userName?: string } | null = null;
      while (Date.now() < deadline) {
        const status = await deps.client.call<{
          code: string;
          expiresAt: number;
          expired: boolean;
          candidate: { userId: string; teamId: string; userName?: string } | null;
        } | null>("plugin.rpc", {
          pluginId: "slack",
          method: "slack.getPairingChallenge",
          params: {},
        });
        if (!status || status.expired) break;
        if (status.candidate?.userId) {
          candidate = status.candidate;
          break;
        }
        await sleep(250);
      }

      if (candidate) {
        const confirmed = await promptConfirm(
          `Received pairing code from Slack user ${candidate.userId} (workspace ${candidate.teamId || workspaceTeamId || "unknown"}). Confirm pairing?`,
          true,
        );
        if (!confirmed) {
          throw new Error("Operator pairing declined.");
        }
        const res = await deps.client.call<{ slackUserId: string }>("plugin.rpc", {
          pluginId: "slack",
          method: "slack.confirmPairing",
          params: { mode: "challenge" },
        });
        pairedUserId = res.slackUserId;
        out(`Verified operator pairing via challenge code: ${pairedUserId}.`);
      } else {
        throw new Error("Timed out waiting for operator pairing challenge DM.");
      }
    }

    // === Step 3: Team <-> Channel Link, Teammate Identity Apps, Auto-Invite, Approvals & Test DM ===
    out("");
    out("=== Step 3 of 3: Link Team Channel & Teammate Identities ===");
    const snap = await deps.client.snapshot();
    const teams: Team[] = snap.teams ?? [];

    if (teams.length > 0) {
      out("Available hq2 teams:");
      teams.forEach((t, idx) => {
        out(`  ${idx + 1}. ${t.name} (${t.boardChannel})`);
      });
      out("  0. Skip team channel linking for now");

      const teamChoiceRaw = await promptLine(`Select team to link [1]: `);
      const teamIdx = teamChoiceRaw === "" ? 1 : Number.parseInt(teamChoiceRaw, 10);
      if (Number.isFinite(teamIdx) && teamIdx >= 1 && teamIdx <= teams.length) {
        const selectedTeam = teams[teamIdx - 1]!;
        let slackChannels: SlackChannelSummary[] = [];
        try {
          slackChannels = await deps.client.call<SlackChannelSummary[]>("plugin.rpc", {
            pluginId: "slack",
            method: "slack.listChannels",
            params: {},
          });
        } catch {
          slackChannels = [];
        }

        const suggestedName = selectedTeam.name
          .toLowerCase()
          .replace(/[^a-z0-9-_]+/g, "-")
          .replace(/^-+|-+$/g, "");
        out("");
        out(`Choose a Slack channel for team "${selectedTeam.name}":`);
        out(`  0. Create private #${suggestedName} channel`);
        slackChannels.slice(0, 20).forEach((ch, idx) => {
          out(`  ${idx + 1}. #${ch.name} (${ch.id}${ch.isPrivate ? ", private" : ""})`);
        });

        const chChoiceRaw = await promptLine(`Select Slack channel [0]: `);
        const chIdx = chChoiceRaw === "" ? 0 : Number.parseInt(chChoiceRaw, 10);

        let chosenChannel: SlackChannelSummary;
        if (!Number.isFinite(chIdx) || chIdx <= 0 || chIdx > slackChannels.length) {
          chosenChannel = await deps.client.call<SlackChannelSummary>("plugin.rpc", {
            pluginId: "slack",
            method: "slack.createChannel",
            params: { name: suggestedName, isPrivate: true },
          });
          out(`Created private channel #${chosenChannel.name} (${chosenChannel.id}).`);
        } else {
          chosenChannel = slackChannels[chIdx - 1]!;
        }

        linkedTeam = await deps.client.call<SlackTeamLink>("plugin.rpc", {
          pluginId: "slack",
          method: "slack.linkTeam",
          params: {
            teamId: selectedTeam.id,
            teamName: selectedTeam.name,
            boardChannel: selectedTeam.boardChannel,
            slackChannelId: chosenChannel.id,
            slackChannelName: chosenChannel.name,
          },
        });
        out(`Linked team "${selectedTeam.name}" <-> #${chosenChannel.name}.`);

        // Provision lightweight Identity Apps for each persistent teammate in this team
        const teamSessions = (snap.sessions ?? []).filter(
          (s) => s.teamId === selectedTeam.id && s.kind !== "assistant" && s.kind !== "work",
        );
        const usersToInvite: string[] = [];
        if (pairedUserId) usersToInvite.push(pairedUserId);

        for (const member of teamSessions) {
          if (configAccessToken && oauthServer) {
            const idManifest = buildIdentityAppManifest({
              agentName: member.name,
              teamName: selectedTeam.name,
              redirectUrls: [oauthServer.redirectUri],
              enableDmSocketMode: false,
            });
            const createdId = await api.createAppFromManifest(configAccessToken, idManifest);
            const flow = oauthServer.createFlow();
            const authUrl = buildSlackOAuthAuthorizeUrl({
              clientId: createdId.credentials.clientId,
              scopes: idManifest.oauth_config.scopes.bot,
              redirectUri: oauthServer.redirectUri,
              state: flow.state,
            });
            out("");
            out(`Authorizing teammate @${member.name} (1 click Allow — no xapp- needed):`);
            out(`  ${authUrl}`);
            await openUrl(authUrl);

            let agentBotToken: string | undefined;
            let agentBotUserId: string | undefined;
            let agentBotId: string | undefined;
            try {
              const { code } = await flow.waitForCode(oauthTimeoutMs);
              const exchanged = await api.exchangeOAuthCode({
                clientId: createdId.credentials.clientId,
                clientSecret: createdId.credentials.clientSecret,
                code,
                redirectUri: oauthServer.redirectUri,
              });
              agentBotToken = validateBotToken(exchanged.accessToken);
              agentBotUserId = exchanged.botUserId;
              const memberAuth = await api.authTest(agentBotToken).catch(() => null);
              if (memberAuth) {
                agentBotUserId = agentBotUserId || memberAuth.userId;
                agentBotId = memberAuth.botId;
              }
            } catch (idErr) {
              const msg = idErr instanceof Error ? idErr.message : String(idErr);
              out(`Skipped @${member.name} OAuth (${redactSecretsInText(msg)}). You can run \`hq2 slack personas sync\` later.`);
            }

            if (agentBotToken) {
              await deps.client.call<SlackAgentIdentity>("plugin.rpc", {
                pluginId: "slack",
                method: "slack.registerAgentIdentity",
                params: {
                  sessionId: member.id,
                  teamId: selectedTeam.id,
                  teamName: selectedTeam.name,
                  agentName: member.name,
                  boardProfile: member.boardProfile,
                  appId: createdId.appId,
                  clientId: createdId.credentials.clientId,
                  botUserId: agentBotUserId,
                  botId: agentBotId,
                  botToken: agentBotToken,
                },
              });
              provisionedAgents.push(member.name);
              if (agentBotUserId) usersToInvite.push(agentBotUserId);
              out(`Authorized @${member.name} (${agentBotUserId ?? createdId.appId}).`);
            }
          }
        }

        if (usersToInvite.length > 0) {
          await deps.client.call("plugin.rpc", {
            pluginId: "slack",
            method: "slack.inviteUsers",
            params: {
              channelId: chosenChannel.id,
              userIds: usersToInvite,
            },
          });
          out(`Invited ${usersToInvite.length} member(s) into #${chosenChannel.name}.`);
        }
      }
    } else {
      out("No hq2 teams found yet. Link a team anytime with `hq2 slack link <team> <channelId>`.");
    }

    // Enable phone approvals live & send test DM card
    await deps.client.call("config.setPluginApprovals", { enabled: true });
    const testRes = await deps.client.call<{ exitCode?: number; stdout?: string; stderr?: string }>(
      "plugin.rpc",
      {
        pluginId: "slack",
        method: "slack.sendTestDm",
        params: {},
      },
    );
    if ((testRes?.exitCode ?? 0) === 0) {
      testDmSent = true;
      if (testRes?.stdout) out(testRes.stdout.trim());
    }

    out("");
    out("hq2 Slack setup complete!");
    return {
      installedPlugin,
      mode,
      hubAppId,
      workspaceTeamId,
      pairedUserId,
      linkedTeam,
      provisionedAgents,
      testDmSent,
    };
  } finally {
    if (oauthServer) {
      await oauthServer.close();
    }
  }
}

/**
 * Authorizes any `pending_oauth` teammate identities on linked teams using 1-click localhost OAuth.
 */
export async function runSlackPersonasSyncWizard(deps: SlackWizardDeps): Promise<string[]> {
  const api = deps.api ?? new SlackApiClient();
  const out = deps.out ?? ((line: string) => console.log(line));
  const openUrl = deps.openUrl ?? (() => false);
  const oauthTimeoutMs = deps.oauthTimeoutMs ?? 180_000;

  const state = await deps.client.call<{
    hasConfigToken: boolean;
    teamLinks: SlackTeamLink[];
    agentIdentities: SlackAgentIdentity[];
  }>("plugin.rpc", {
    pluginId: "slack",
    method: "slack.getState",
    params: {},
  });

  const pending = (state.agentIdentities ?? []).filter((a) => a.status === "pending_oauth");
  if (pending.length === 0) {
    out("All linked teammates already have active Slack identities.");
    return [];
  }
  if (!state.hasConfigToken) {
    throw new Error(
      "App Configuration token is not stored. Run `hq2 slack setup` to store a refresh token first.",
    );
  }

  const oauthServer = await (deps.startOAuthServer ?? startLocalSlackOAuthServer)();
  const authorized: string[] = [];
  try {
    for (const identity of pending) {
      const idManifest = buildIdentityAppManifest({
        agentName: identity.agentName,
        teamName: identity.teamName,
        redirectUrls: [oauthServer.redirectUri],
        enableDmSocketMode: false,
      });
      const created = await deps.client.call<{
        appId: string;
        credentials: { clientId: string; clientSecret: string };
      }>("plugin.rpc", {
        pluginId: "slack",
        method: "slack.createIdentityApp",
        params: { manifest: idManifest },
      });
      const flow = oauthServer.createFlow();
      const authUrl = buildSlackOAuthAuthorizeUrl({
        clientId: created.credentials.clientId,
        scopes: idManifest.oauth_config.scopes.bot,
        redirectUri: oauthServer.redirectUri,
        state: flow.state,
      });
      out(`Authorizing teammate @${identity.agentName}:`);
      out(`  ${authUrl}`);
      await openUrl(authUrl);

      const { code } = await flow.waitForCode(oauthTimeoutMs);
      const exchanged = await api.exchangeOAuthCode({
        clientId: created.credentials.clientId,
        clientSecret: created.credentials.clientSecret,
        code,
        redirectUri: oauthServer.redirectUri,
      });
      const botToken = validateBotToken(exchanged.accessToken);
      const auth = await api.authTest(botToken).catch(() => null);
      const botUserId = exchanged.botUserId || auth?.userId;

      await deps.client.call("plugin.rpc", {
        pluginId: "slack",
        method: "slack.registerAgentIdentity",
        params: {
          agentKey: identity.agentKey,
          sessionId: identity.sessionId,
          teamId: identity.teamId,
          teamName: identity.teamName,
          agentName: identity.agentName,
          boardProfile: identity.boardProfile,
          appId: created.appId,
          clientId: created.credentials.clientId,
          botUserId,
          botId: auth?.botId,
          botToken,
        },
      });

      const link = state.teamLinks.find((l) => l.teamId === identity.teamId);
      if (link && botUserId) {
        await deps.client.call("plugin.rpc", {
          pluginId: "slack",
          method: "slack.inviteUsers",
          params: { channelId: link.slackChannelId, userIds: [botUserId] },
        });
      }
      authorized.push(identity.agentName);
      out(`Authorized @${identity.agentName} and invited to linked channel.`);
    }
    return authorized;
  } finally {
    await oauthServer.close();
  }
}
