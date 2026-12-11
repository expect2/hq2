import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { makeAgentIdentityKey } from "../../plugins/slack/src/bridge.js";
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
  SlackApiError,
  type SlackChannelSummary,
} from "../../plugins/slack/src/socket-mode.js";
import type {
  SlackAgentIdentity,
  SlackBackfillResult,
  SlackChannelMapping,
  SlackTeamLink,
} from "../../plugins/slack/src/types.js";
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
  teamReadiness?: "ready" | "partial";
  pendingAgents?: string[];
  testDmSent: boolean;
}

interface SlackPluginRpcState {
  configured?: boolean;
  slackUserId?: string | null;
  workspaceTeamId?: string | null;
  hubAppId?: string | null;
  hubBotUserId?: string | null;
  dmChannelId?: string | null;
  hasBotToken?: boolean;
  hasAppToken?: boolean;
  hasConfigToken?: boolean;
  connector?: string | null;
  channelMappings?: SlackChannelMapping[];
  teamLinks?: SlackTeamLink[];
  agentIdentities?: SlackAgentIdentity[];
}

function isSlackAppNotFoundError(err: unknown): boolean {
  if (err instanceof SlackApiError && err.slackError === "app_not_found") {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /\bapp_not_found\b/i.test(msg);
}

export function classifySlackProvisioningError(
  err: unknown,
): "app_limit_reached" | "admin_approval_required" | null {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (
    /app_limit|too_many_apps|max_apps|limit_exceeded|free_team_app_limit|plan_limit|10.?app/.test(msg)
  ) {
    return "app_limit_reached";
  }
  if (
    /admin_approval|restricted_action|approval_required|app_approval|request_sent|org_admin|not_allowed_token_type/.test(
      msg,
    )
  ) {
    return "admin_approval_required";
  }
  return null;
}

function assertStrictLocalhostRedirectUri(redirectUri: string): void {
  if (!/^http:\/\/localhost:\d+\/slack\/oauth\/callback$/.test(redirectUri)) {
    throw new Error(
      `Invalid OAuth redirect URI "${redirectUri}": must strictly use http://localhost:<port>/slack/oauth/callback.`,
    );
  }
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

class CrossWorkspaceOAuthError extends Error {
  constructor(expectedTeamId: string, actualTeamId: string) {
    super(
      `Slack OAuth workspace mismatch: expected workspace "${expectedTeamId}" but authorization returned workspace "${actualTeamId}". Aborted without modifying existing paired Slack recipient.`,
    );
    this.name = "CrossWorkspaceOAuthError";
  }
}

/**
 * Interactive 1-command `hq2 slack setup` wizard.
 * Provisions Hub `@hq2`, pairs operator (verified OAuth or challenge code — never unauthenticated random DMs),
 * preserves existing paired approval recipient on any failed/cancelled/partial setup,
 * links a team channel (disabling legacy cloud_sync mutual-exclusion conflict),
 * provisions or resumes per-agent Identity Apps (`installed_needs_invite` -> invite-only retry,
 * 10-app limit / admin approval graceful degradation), and reports explicit team readiness.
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

  // Read prior Slack plugin state so re-runs preserve existing paired recipient & resume installed identities
  const priorState = await deps.client
    .call<SlackPluginRpcState>("plugin.rpc", {
      pluginId: "slack",
      method: "slack.getState",
      params: {},
    })
    .catch(() => ({} as SlackPluginRpcState));

  // Start ONE ephemeral localhost OAuth callback server BEFORE calling apps.manifest.create
  let oauthServer: LocalSlackOAuthServer | null = null;
  try {
    oauthServer = await (deps.startOAuthServer ?? startLocalSlackOAuthServer)();
    assertStrictLocalhostRedirectUri(oauthServer.redirectUri);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    out(`Warning: could not bind localhost OAuth callback (${redactSecretsInText(msg)}); manual token setup remains available.`);
  }

  let mode: "oauth" | "manual" = "manual";
  let configAccessToken: string | undefined;
  let configRefreshToken: string | undefined;
  let configTokenExpiresAt: number | undefined;
  let hubAppId: string | undefined = priorState.hubAppId ?? undefined;
  let hubBotToken: string | undefined;
  let hubAppToken: string | undefined;
  let hubBotUserId: string | undefined = priorState.hubBotUserId ?? undefined;
  let hubBotId: string | undefined;
  let workspaceTeamId: string | undefined = priorState.workspaceTeamId ?? undefined;
  let workspaceTeamName: string | undefined;
  let oauthAuthedUserId: string | undefined;

  const provisionedAgents: string[] = [];
  let linkedTeam: SlackTeamLink | undefined;
  let pairedUserId: string | undefined = priorState.slackUserId ?? undefined;
  let teamReadiness: "ready" | "partial" | undefined;
  let pendingAgents: string[] | undefined;
  let testDmSent = false;

  try {
    const snapBefore = await deps.client.snapshot();
    const totalPersistentAgents = (snapBefore.sessions ?? []).filter(
      (s) => Boolean(s.teamId) && s.kind !== "assistant" && s.kind !== "work",
    ).length;
    out("");
    out(
      `Plan: 1 Hub app (@hq2, single OAuth total — teammates post with distinct names & icons). Optional: up to ${totalPersistentAgents} dedicated per-agent Identity App(s) for native @-autocomplete & 1:1 DMs (Slack Free allows up to 10 installed apps).`,
    );

    const alreadyHasHub = Boolean(priorState.hasBotToken && priorState.hasAppToken);
    let skipHubSetup = false;
    if (alreadyHasHub && priorState.slackUserId) {
      const reuseHub = await promptConfirm(
        `Existing @hq2 hub connection found (paired user: ${priorState.slackUserId}). Keep existing Hub & continue to team/teammate setup?`,
        true,
      );
      if (reuseHub) {
        skipHubSetup = true;
        mode = priorState.hasConfigToken ? "oauth" : "manual";
      }
    }

    if (!skipHubSetup) {
      out("");
      out("=== Step 1 of 3: Connect @hq2 Hub App ===");
      out("For 1-click automated setup, open: https://api.slack.com/apps");
      out("Scroll to 'Your App Configuration Tokens' -> 'Generate Token' and copy the Refresh Token (xoxe-...).");
      out("Press Enter with a blank value to use manual token setup instead (e.g. if Admin Approval is required).");

      const rawRefresh = (
        await promptSecret("App Configuration Refresh Token (xoxe-..., or Enter for manual): ")
      ).trim();

      const runManualHubTokenEntry = async (): Promise<void> => {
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
      };

      if (rawRefresh && oauthServer) {
        const validatedRefresh = validateConfigRefreshToken(rawRefresh);
        const rotated = await api.rotateConfigToken(validatedRefresh);
        configAccessToken = rotated.token;
        configRefreshToken = rotated.refreshToken;
        configTokenExpiresAt = rotated.expiresAt;
        const expectedHubTeamId = rotated.teamId || workspaceTeamId;
        if (expectedHubTeamId) workspaceTeamId = expectedHubTeamId;

        // IMMEDIATELY persist rotated config refresh + access tokens BEFORE calling apps.manifest.create
        // so rotated single-use refresh tokens are NEVER lost if manifest creation fails!
        await deps.client.call("plugin.rpc", {
          pluginId: "slack",
          method: "slack.saveHubSetup",
          params: {
            configAccessToken,
            configRefreshToken,
            configTokenExpiresAt,
            ...(!priorState.workspaceTeamId && rotated.teamId
              ? { workspaceTeamId: rotated.teamId }
              : {}),
          },
        });

        const hubManifest = buildSlackAppManifest({
          redirectUrls: [oauthServer.redirectUri],
        });
        let created: { appId: string; credentials: { clientId: string; clientSecret: string } } | null =
          null;
        try {
          created = await api.createAppFromManifest(configAccessToken, hubManifest);
        } catch (manifestErr) {
          const msg = manifestErr instanceof Error ? manifestErr.message : String(manifestErr);
          out(
            `Automated @hq2 app creation was refused (${redactSecretsInText(msg)}). Rotated config token was saved; falling back to manual token entry (existing pairing preserved).`,
          );
          await runManualHubTokenEntry();
        }

        if (created) {
          hubAppId = created.appId;

          const flow = oauthServer.createFlow({
            expectedAppId: created.appId,
            expectedWorkspaceTeamId: expectedHubTeamId,
          });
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
            const { code, metadata } = await flow.waitForCode(oauthTimeoutMs);
            const exchanged = await api.exchangeOAuthCode({
              clientId: created.credentials.clientId,
              clientSecret: created.credentials.clientSecret,
              code,
              redirectUri: oauthServer.redirectUri,
            });
            if (
              metadata.expectedWorkspaceTeamId &&
              exchanged.teamId &&
              exchanged.teamId !== metadata.expectedWorkspaceTeamId
            ) {
              throw new CrossWorkspaceOAuthError(metadata.expectedWorkspaceTeamId, exchanged.teamId);
            }
            hubBotToken = validateBotToken(exchanged.accessToken);
            hubBotUserId = exchanged.botUserId;
            workspaceTeamId = exchanged.teamId || workspaceTeamId;
            workspaceTeamName = exchanged.teamName;
            oauthAuthedUserId = exchanged.authedUserId;
            mode = "oauth";
            out(`Authorized @hq2 in workspace ${workspaceTeamName ?? workspaceTeamId ?? "(unknown)"}.`);
          } catch (oauthErr) {
            // Cross-workspace mismatch MUST abort fail-closed and preserve existing paired recipient!
            if (oauthErr instanceof CrossWorkspaceOAuthError) {
              throw oauthErr;
            }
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
        }
      } else {
        await runManualHubTokenEntry();
      }

      if (!hubBotToken || !hubAppToken) {
        throw new Error("Hub bot token and app token are required.");
      }

      // Verify hub bot token with auth.test (also check cross-workspace if prior workspace pinned)
      const auth = await api.authTest(hubBotToken);
      if (workspaceTeamId && auth.teamId && auth.teamId !== workspaceTeamId) {
        throw new CrossWorkspaceOAuthError(workspaceTeamId, auth.teamId);
      }
      hubBotUserId = hubBotUserId || auth.userId;
      hubBotId = auth.botId;
      workspaceTeamId = workspaceTeamId || auth.teamId;
      workspaceTeamName = workspaceTeamName || auth.teamName;

      // Persist Hub tokens & metadata into plugin secret store WITHOUT touching existing paired slackUserId/dmChannelId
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
      let newlyPairedUserId: string | undefined;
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
          newlyPairedUserId = res.slackUserId;
          out(`Verified operator pairing: ${newlyPairedUserId}.`);
        }
      }

      if (!newlyPairedUserId) {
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
            throw new Error("Operator pairing declined. Existing paired recipient preserved.");
          }
          const res = await deps.client.call<{ slackUserId: string }>("plugin.rpc", {
            pluginId: "slack",
            method: "slack.confirmPairing",
            params: {
              mode: "challenge",
              expectedCode: challenge.code,
              expectedUserId: candidate.userId,
              expectedTeamId: candidate.teamId,
            },
          });
          newlyPairedUserId = res.slackUserId;
          out(`Verified operator pairing via challenge code: ${newlyPairedUserId}.`);
        } else {
          throw new Error(
            "Timed out waiting for operator pairing challenge DM. Existing paired recipient preserved.",
          );
        }
      }
      pairedUserId = newlyPairedUserId;
    }

    // === Step 3: Team <-> Channel Link, Teammate Identity Apps (with resume), Auto-Invite & Readiness ===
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
        const teamSessions = (snap.sessions ?? []).filter(
          (s) => s.teamId === selectedTeam.id && s.kind !== "assistant" && s.kind !== "work",
        );
        out(
          `Team "${selectedTeam.name}" (${teamSessions.length} teammate(s)) will run under 1 Hub app (@hq2) by default (optional: per-agent Identity Apps; Slack Free allows 10 apps).`,
        );

        const freshState = await deps.client
          .call<SlackPluginRpcState>("plugin.rpc", {
            pluginId: "slack",
            method: "slack.getState",
            params: {},
          })
          .catch(() => priorState);
        const existingLink = (freshState.teamLinks ?? []).find((l) => l.teamId === selectedTeam.id);

        let chosenChannel: SlackChannelSummary;
        if (existingLink) {
          chosenChannel = {
            id: existingLink.slackChannelId,
            name: existingLink.slackChannelName ?? selectedTeam.name,
            isPrivate: true,
          };
          out(`Using existing linked Slack channel #${chosenChannel.name} (${chosenChannel.id}).`);
        } else {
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
        }

        // Check legacy deployed cloud-sync conflict: pause local bridge until operator confirms cloud deployment is disabled!
        const legacyCloudMapping = (freshState.channelMappings ?? []).find(
          (m) =>
            m.boardChannel.toLowerCase() === selectedTeam.boardChannel.toLowerCase() &&
            m.transport !== "local_socket",
        );
        const hasDeployedCloud = Boolean(legacyCloudMapping && freshState.connector);
        let confirmCloudDisabled = false;
        if (hasDeployedCloud) {
          out(
            `Detected existing deployed cloud-sync mapping for ${selectedTeam.boardChannel} (connector: ${freshState.connector}).`,
          );
          confirmCloudDisabled = await promptConfirm(
            `Have you already disabled/removed the deployed Vercel cloud sync for ${selectedTeam.boardChannel}?`,
            false,
          );
          if (!confirmCloudDisabled) {
            out(
              `Local Slack delivery will start PAUSED until you disable the Vercel cloud deployment and run: hq2 slack transport ${selectedTeam.boardChannel} local --confirm-cloud-disabled`,
            );
          }
        } else if (legacyCloudMapping) {
          out(
            `Migrating ${selectedTeam.boardChannel} from legacy cloud_sync to local_socket (disabling cloud_sync ownership so only one bridge posts).`,
          );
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
            transport: "local_socket",
            ...(hasDeployedCloud ? { confirmCloudDisabled } : {}),
          },
        });
        out(`Linked team "${selectedTeam.name}" <-> #${chosenChannel.name}.`);

        // Ensure @hq2 Hub bot joins existing public channels before inviting operator or teammates!
        if (!chosenChannel.isPrivate && chosenChannel.isMember === false) {
          await deps.client.call("plugin.rpc", {
            pluginId: "slack",
            method: "slack.joinChannel",
            params: { channelId: chosenChannel.id },
          });
          chosenChannel = { ...chosenChannel, isMember: true };
          out(`Joined public channel #${chosenChannel.name} (${chosenChannel.id}).`);
        }

        // Invite operator into channel first (non-fatal if already member)
        if (pairedUserId) {
          try {
            await deps.client.call("plugin.rpc", {
              pluginId: "slack",
              method: "slack.inviteUsers",
              params: { channelId: chosenChannel.id, userIds: [pairedUserId] },
            });
          } catch {
            // non-fatal
          }
        }

        // Opt-in preview & backfill of recent existing Board threads right after linking
        if (!linkedTeam.pausedAwaitingCloudDisable) {
          const backfillPreview = await deps.client
            .call<SlackBackfillResult>("plugin.rpc", {
              pluginId: "slack",
              method: "slack.backfillTeam",
              params: { teamId: selectedTeam.id, limit: 10, dryRun: true },
            })
            .catch(() => null);
          const eligibleThreads = (backfillPreview?.threads ?? []).filter(
            (t) => !t.alreadyBound && !t.skippedReason,
          );
          if (eligibleThreads.length > 0) {
            out("");
            out(
              `Found ${eligibleThreads.length} recent Board thread(s) in ${selectedTeam.boardChannel} not yet in #${chosenChannel.name}:`,
            );
            eligibleThreads.forEach((t, idx) => {
              out(
                `  ${idx + 1}. [@${t.author}] ${t.snippet} (${t.replyCount} ${t.replyCount === 1 ? "reply" : "replies"})`,
              );
            });
            const wantBackfill = await promptConfirm(
              `Backfill recent Board threads into #${chosenChannel.name}?`,
              true,
            );
            if (wantBackfill) {
              const bfResult = await deps.client.call<SlackBackfillResult>("plugin.rpc", {
                pluginId: "slack",
                method: "slack.backfillTeam",
                params: {
                  teamId: selectedTeam.id,
                  threadIds: eligibleThreads.map((t) => t.threadId),
                  maxRepliesPerThread: 10,
                },
              });
              out(
                `Backfilled ${bfResult.backfilledThreads} thread(s) (${bfResult.postedMessages} message(s)) into #${chosenChannel.name}.`,
              );
            }
          }
        }

        // Re-fetch identities to auto-resume any already-installed Identity Apps and check opt-in per-agent setup
        let stateForAgents = await deps.client
          .call<SlackPluginRpcState>("plugin.rpc", {
            pluginId: "slack",
            method: "slack.getState",
            params: {},
          })
          .catch(() => freshState);
        let existingIdentitiesByKey = new Map<string, SlackAgentIdentity>(
          (stateForAgents.agentIdentities ?? []).map((a) => [a.agentKey, a]),
        );

        let appLimitReached = false;
        const canCreateWithConfigToken = Boolean(
          (configAccessToken || stateForAgents.hasConfigToken) && oauthServer,
        );

        // Determine whether any teammate lacks an already-installed Identity App
        const hasUninstalledTeammates = teamSessions.some((member) => {
          const key = makeAgentIdentityKey(selectedTeam.id, member.name);
          const ex = existingIdentitiesByKey.get(key);
          return !(ex && ex.botUserId && (ex.status === "installed_needs_invite" || ex.status === "active"));
        });

        let provisionPerAgentApps = false;
        if (hasUninstalledTeammates && canCreateWithConfigToken && oauthServer) {
          provisionPerAgentApps = await promptConfirm(
            "Create dedicated per-agent Slack Identity Apps for native @-autocomplete & 1:1 DMs?",
            false,
          );
          if (provisionPerAgentApps) {
            await deps.client.call("plugin.rpc", {
              pluginId: "slack",
              method: "slack.setTeamIdentityMode",
              params: { teamId: selectedTeam.id, identityMode: "per_agent" },
            });
            stateForAgents = await deps.client
              .call<SlackPluginRpcState>("plugin.rpc", {
                pluginId: "slack",
                method: "slack.getState",
                params: {},
              })
              .catch(() => stateForAgents);
            existingIdentitiesByKey = new Map<string, SlackAgentIdentity>(
              (stateForAgents.agentIdentities ?? []).map((a) => [a.agentKey, a]),
            );
          } else {
            out(
              "Skipping per-agent Identity Apps — running in single-app Hub mode (@hq2 posts teammates with distinct names & icons; @agent and @all work natively). Opt in anytime with `hq2 slack personas sync <agent>`.",
            );
          }
        }

        for (const member of teamSessions) {
          const agentKey = makeAgentIdentityKey(selectedTeam.id, member.name);
          const existing = existingIdentitiesByKey.get(agentKey);

          // 1. Already active and joined -> skip cleanly
          if (
            existing &&
            existing.status === "active" &&
            (existing.joinedChannelIds ?? []).includes(chosenChannel.id)
          ) {
            provisionedAgents.push(member.name);
            out(`@${member.name} is already active and joined to #${chosenChannel.name}.`);
            continue;
          }

          // 2. Installed but needs invite (resume path!) -> ALWAYS auto-resume even when declining new Identity Apps!
          if (
            existing &&
            existing.botUserId &&
            (existing.status === "installed_needs_invite" || existing.status === "active")
          ) {
            out(`Resuming @${member.name}: retrying channel invite only (already installed as ${existing.botUserId})...`);
            try {
              await deps.client.call("plugin.rpc", {
                pluginId: "slack",
                method: "slack.inviteUsers",
                params: { channelId: chosenChannel.id, userIds: [existing.botUserId] },
              });
              await deps.client.call("plugin.rpc", {
                pluginId: "slack",
                method: "slack.markAgentJoined",
                params: { agentKey, channelId: chosenChannel.id },
              });
              provisionedAgents.push(member.name);
              out(`Invited @${member.name} into #${chosenChannel.name} (now active).`);
            } catch (inviteErr) {
              const msg = inviteErr instanceof Error ? inviteErr.message : String(inviteErr);
              out(
                `Could not invite @${member.name} yet (${redactSecretsInText(msg)}). Retained status installed_needs_invite; re-run to retry invite only.`,
              );
            }
            continue;
          }

          // In single-app Hub-only mode, skip creating new per-agent Identity Apps cleanly!
          if (!provisionPerAgentApps) {
            continue;
          }

          // 3. Previously hit Slack Free 10-app limit during this run -> mark remaining unfinished rows cleanly
          if (appLimitReached) {
            await deps.client.call("plugin.rpc", {
              pluginId: "slack",
              method: "slack.markAgentBlocked",
              params: {
                agentKey,
                sessionId: member.id,
                teamId: selectedTeam.id,
                teamName: selectedTeam.name,
                agentName: member.name,
                boardProfile: member.boardProfile,
                status: "app_limit_reached",
                error: "Slack workspace app limit reached during setup.",
              },
            });
            continue;
          }

          if (!canCreateWithConfigToken || !oauthServer) {
            continue;
          }

          // 4. Reuse existing pending appId (updating redirect URL) OR create lightweight Identity App
          const idManifest = buildIdentityAppManifest({
            agentName: member.name,
            teamName: selectedTeam.name,
            redirectUrls: [oauthServer.redirectUri],
            enableDmSocketMode: false,
          });
          let createdId: { appId: string; credentials: { clientId: string; clientSecret: string } } | null = null;
          let allowRecreateExisting = false;
          if (existing?.appId) {
            if (!existing.clientId) {
              out(
                `Preserving existing Slack app ${existing.appId} for @${member.name} (missing clientId; refusing to allocate a duplicate Slack app).`,
              );
              continue;
            }
            let clientSecret: string | null = null;
            try {
              const secretRes = await deps.client.call<{ clientSecret: string | null }>("plugin.rpc", {
                pluginId: "slack",
                method: "slack.getPendingAgentClientSecret",
                params: { agentKey },
              });
              clientSecret = secretRes?.clientSecret ?? null;
            } catch (secretErr) {
              const msg = secretErr instanceof Error ? secretErr.message : String(secretErr);
              out(
                `Secret storage temporarily unavailable for @${member.name} (${redactSecretsInText(msg)}). Preserved existing Slack app ${existing.appId} without creating a duplicate.`,
              );
              continue;
            }
            if (!clientSecret) {
              out(
                `Stored client secret unavailable for existing Slack app ${existing.appId} (@${member.name}). Preserved existing app without creating a duplicate.`,
              );
              continue;
            }
            try {
              if (configAccessToken) {
                await api.updateAppManifest(configAccessToken, existing.appId, idManifest);
              } else {
                await deps.client.call("plugin.rpc", {
                  pluginId: "slack",
                  method: "slack.updateIdentityApp",
                  params: { appId: existing.appId, manifest: idManifest },
                });
              }
              createdId = {
                appId: existing.appId,
                credentials: {
                  clientId: existing.clientId,
                  clientSecret,
                },
              };
              out(`Reusing existing Slack app ${existing.appId} for @${member.name} (updated redirect URL).`);
            } catch (updateErr) {
              if (isSlackAppNotFoundError(updateErr)) {
                out(
                  `Existing Slack app ${existing.appId} for @${member.name} was deleted (app_not_found); recreating cleanly.`,
                );
                allowRecreateExisting = true;
              } else {
                const msg = updateErr instanceof Error ? updateErr.message : String(updateErr);
                out(
                  `Could not update existing Slack app ${existing.appId} for @${member.name} (${redactSecretsInText(msg)}). Preserved existing app without creating a duplicate.`,
                );
                continue;
              }
            }
          }

          if (!createdId && (!existing?.appId || allowRecreateExisting)) {
            try {
              if (configAccessToken) {
                createdId = await api.createAppFromManifest(configAccessToken, idManifest);
              } else {
                createdId = await deps.client.call<{
                  appId: string;
                  credentials: { clientId: string; clientSecret: string };
                }>("plugin.rpc", {
                  pluginId: "slack",
                  method: "slack.createIdentityApp",
                  params: { manifest: idManifest },
                });
              }
              // Persist appId + clientId + clientSecret IMMEDIATELY before OAuth so retries reuse this app!
              await deps.client.call("plugin.rpc", {
                pluginId: "slack",
                method: "slack.savePendingAgentApp",
                params: {
                  agentKey,
                  sessionId: member.id,
                  teamId: selectedTeam.id,
                  teamName: selectedTeam.name,
                  agentName: member.name,
                  boardProfile: member.boardProfile,
                  appId: createdId.appId,
                  clientId: createdId.credentials.clientId,
                  clientSecret: createdId.credentials.clientSecret,
                },
              });
            } catch (createErr) {
              const blocked = classifySlackProvisioningError(createErr);
              const msg = createErr instanceof Error ? createErr.message : String(createErr);
              if (blocked) {
                if (blocked === "app_limit_reached") appLimitReached = true;
                await deps.client.call("plugin.rpc", {
                  pluginId: "slack",
                  method: "slack.markAgentBlocked",
                  params: {
                    agentKey,
                    sessionId: member.id,
                    teamId: selectedTeam.id,
                    teamName: selectedTeam.name,
                    agentName: member.name,
                    boardProfile: member.boardProfile,
                    status: blocked,
                    error: msg,
                  },
                });
                out(
                  `@${member.name} blocked (${blocked}: ${redactSecretsInText(msg)}). All prior installs retained.`,
                );
                continue;
              }
              out(`Skipped @${member.name} app creation (${redactSecretsInText(msg)}).`);
              continue;
            }
          }

          if (!createdId) {
            continue;
          }

          // 5. 1-click localhost OAuth with strict workspace binding
          const flow = oauthServer.createFlow({
            expectedAppId: createdId.appId,
            expectedWorkspaceTeamId: workspaceTeamId,
            agentKey,
          });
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
            const { code, metadata } = await flow.waitForCode(oauthTimeoutMs);
            const exchanged = await api.exchangeOAuthCode({
              clientId: createdId.credentials.clientId,
              clientSecret: createdId.credentials.clientSecret,
              code,
              redirectUri: oauthServer.redirectUri,
            });
            if (
              metadata.expectedWorkspaceTeamId &&
              exchanged.teamId &&
              exchanged.teamId !== metadata.expectedWorkspaceTeamId
            ) {
              throw new CrossWorkspaceOAuthError(metadata.expectedWorkspaceTeamId, exchanged.teamId);
            }
            agentBotToken = validateBotToken(exchanged.accessToken);
            agentBotUserId = exchanged.botUserId;
            const memberAuth = await api.authTest(agentBotToken).catch(() => null);
            if (memberAuth) {
              if (workspaceTeamId && memberAuth.teamId && memberAuth.teamId !== workspaceTeamId) {
                throw new CrossWorkspaceOAuthError(workspaceTeamId, memberAuth.teamId);
              }
              agentBotUserId = agentBotUserId || memberAuth.userId;
              agentBotId = memberAuth.botId;
            }
          } catch (idErr) {
            if (idErr instanceof CrossWorkspaceOAuthError) {
              throw idErr;
            }
            const blocked = classifySlackProvisioningError(idErr);
            const msg = idErr instanceof Error ? idErr.message : String(idErr);
            if (blocked) {
              await deps.client.call("plugin.rpc", {
                pluginId: "slack",
                method: "slack.markAgentBlocked",
                params: {
                  agentKey,
                  sessionId: member.id,
                  teamId: selectedTeam.id,
                  teamName: selectedTeam.name,
                  agentName: member.name,
                  boardProfile: member.boardProfile,
                  status: blocked,
                  error: msg,
                },
              });
            }
            out(`Skipped @${member.name} OAuth (${redactSecretsInText(msg)}). You can run \`hq2 slack personas sync\` later.`);
            continue;
          }

          // 6. Persist installed identity BEFORE attempting conversations.invite so connectivity drops resume cleanly!
          await deps.client.call<SlackAgentIdentity>("plugin.rpc", {
            pluginId: "slack",
            method: "slack.registerAgentIdentity",
            params: {
              agentKey,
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
              status: "installed_needs_invite",
              joinedChannelIds: [],
            },
          });

          if (agentBotUserId) {
            try {
              await deps.client.call("plugin.rpc", {
                pluginId: "slack",
                method: "slack.inviteUsers",
                params: {
                  channelId: chosenChannel.id,
                  userIds: [agentBotUserId],
                },
              });
              await deps.client.call("plugin.rpc", {
                pluginId: "slack",
                method: "slack.markAgentJoined",
                params: {
                  agentKey,
                  channelId: chosenChannel.id,
                },
              });
              provisionedAgents.push(member.name);
              out(`Authorized & invited @${member.name} (${agentBotUserId}).`);
            } catch (inviteErr) {
              const msg = inviteErr instanceof Error ? inviteErr.message : String(inviteErr);
              out(
                `Authorized @${member.name} (${agentBotUserId}), but channel invite failed (${redactSecretsInText(msg)}). Saved as installed_needs_invite — re-run setup or \`hq2 slack personas sync\` to retry invite only.`,
              );
            }
          }
        }

        // Compute explicit team readiness
        const readiness = await deps.client.call<{
          readiness: "ready" | "partial";
          readyAgents: string[];
          pendingAgents: string[];
        }>("plugin.rpc", {
          pluginId: "slack",
          method: "slack.getTeamReadiness",
          params: { teamId: selectedTeam.id },
        });
        teamReadiness = readiness.readiness;
        pendingAgents = readiness.pendingAgents;
        if (teamReadiness === "ready") {
          if (teamSessions.length > 0 && readiness.readyAgents.length === 0) {
            out(
              `Team "${selectedTeam.name}" readiness: READY (Hub-only mode; ${teamSessions.length} teammate(s) via @hq2).`,
            );
          } else {
            out(`Team "${selectedTeam.name}" readiness: READY (${readiness.readyAgents.length}/${teamSessions.length} active & joined).`);
          }
        } else {
          out(
            `Team "${selectedTeam.name}" readiness: PARTIAL (remaining: ${readiness.pendingAgents.join(", ") || "none"}). Re-run \`hq2 slack personas sync\` to resume.`,
          );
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
      teamReadiness,
      pendingAgents,
      testDmSent,
    };
  } finally {
    if (oauthServer) {
      await oauthServer.close();
    }
  }
}

/**
 * Resumes / authorizes any unfinished teammate identities (`installed_needs_invite`, `pending_oauth`,
 * `app_limit_reached`, `admin_approval_required`) on linked teams.
 * - For `installed_needs_invite`: retries ONLY `conversations.invite` (zero duplicate app creation / OAuth!).
 * - For remaining unfinished identities: runs 1-click localhost OAuth with strict workspace verification.
 */
export async function runSlackPersonasSyncWizard(
  deps: SlackWizardDeps & { agentRef?: string },
): Promise<string[]> {
  const api = deps.api ?? new SlackApiClient();
  const out = deps.out ?? ((line: string) => console.log(line));
  const openUrl = deps.openUrl ?? (() => false);
  const oauthTimeoutMs = deps.oauthTimeoutMs ?? 180_000;
  const cleanAgentRef = deps.agentRef?.trim().replace(/^@/, "").toLowerCase();

  // If targeting a specific agent (opt-in from hub_only mode!), queue it before reading state
  if (cleanAgentRef) {
    await deps.client
      .call("plugin.rpc", {
        pluginId: "slack",
        method: "slack.queuePersonasSync",
        params: { agentRef: deps.agentRef?.trim() },
      })
      .catch(() => {});
  }

  let state = await deps.client.call<SlackPluginRpcState>("plugin.rpc", {
    pluginId: "slack",
    method: "slack.getState",
    params: {},
  });

  const linksByTeam = new Map<string, SlackTeamLink>(
    (state.teamLinks ?? []).map((l) => [l.teamId, l]),
  );
  const filterUnfinished = (identities: SlackAgentIdentity[]) =>
    identities.filter((a) => {
      if (a.status === "deleting") return false;
      if (cleanAgentRef) {
        const matches =
          a.agentKey.toLowerCase() === cleanAgentRef ||
          a.agentName.trim().toLowerCase() === cleanAgentRef ||
          a.sessionId?.toLowerCase() === cleanAgentRef ||
          a.boardProfile?.trim().toLowerCase() === cleanAgentRef;
        if (!matches) return false;
      }
      const link = linksByTeam.get(a.teamId);
      if (a.status === "active" && (!link || (a.joinedChannelIds ?? []).includes(link.slackChannelId))) {
        return false;
      }
      return true;
    });

  let unfinished = filterUnfinished(state.agentIdentities ?? []);

  // When invoked explicitly with no filter on a hub_only team that has 0 unfinished rows,
  // queue unprovisioned linked-team sessions so `hq2 slack personas sync` opts them in cleanly!
  if (!cleanAgentRef && unfinished.length === 0 && (state.teamLinks?.length ?? 0) > 0) {
    await deps.client
      .call("plugin.rpc", {
        pluginId: "slack",
        method: "slack.queuePersonasSync",
        params: {},
      })
      .catch(() => {});
    state = await deps.client.call<SlackPluginRpcState>("plugin.rpc", {
      pluginId: "slack",
      method: "slack.getState",
      params: {},
    });
    unfinished = filterUnfinished(state.agentIdentities ?? []);
  }

  if (unfinished.length === 0) {
    if (cleanAgentRef) {
      out(`No pending Slack identity found for "${deps.agentRef}".`);
    } else {
      out("All linked teammates already have active, joined Slack identities.");
    }
    return [];
  }

  const needsOAuth = unfinished.some(
    (a) => !(a.botUserId && (a.status === "installed_needs_invite" || a.status === "active")),
  );
  if (needsOAuth && !state.hasConfigToken) {
    throw new Error(
      "App Configuration token is not stored. Run `hq2 slack setup` to store a refresh token first.",
    );
  }

  const oauthServer = needsOAuth
    ? await (deps.startOAuthServer ?? startLocalSlackOAuthServer)()
    : null;
  if (oauthServer) {
    assertStrictLocalhostRedirectUri(oauthServer.redirectUri);
  }
  const authorized: string[] = [];
  const expectedWorkspaceTeamId = state.workspaceTeamId ?? undefined;
  let appLimitReached = false;

  try {
    for (const identity of unfinished) {
      const link = linksByTeam.get(identity.teamId);

      // 1. Resume invite-only path for already-installed identities!
      if (
        identity.botUserId &&
        (identity.status === "installed_needs_invite" || identity.status === "active")
      ) {
        if (link) {
          await deps.client.call("plugin.rpc", {
            pluginId: "slack",
            method: "slack.inviteUsers",
            params: { channelId: link.slackChannelId, userIds: [identity.botUserId] },
          });
          await deps.client.call("plugin.rpc", {
            pluginId: "slack",
            method: "slack.markAgentJoined",
            params: { agentKey: identity.agentKey, channelId: link.slackChannelId },
          });
        }
        authorized.push(identity.agentName);
        out(`Resumed & invited @${identity.agentName} into linked channel.`);
        continue;
      }

      if (appLimitReached || !oauthServer) {
        if (appLimitReached) {
          await deps.client.call("plugin.rpc", {
            pluginId: "slack",
            method: "slack.markAgentBlocked",
            params: {
              agentKey: identity.agentKey,
              sessionId: identity.sessionId,
              teamId: identity.teamId,
              teamName: identity.teamName,
              agentName: identity.agentName,
              boardProfile: identity.boardProfile,
              status: "app_limit_reached",
              error: "Slack workspace app limit reached.",
            },
          });
        }
        continue;
      }

      const idManifest = buildIdentityAppManifest({
        agentName: identity.agentName,
        teamName: identity.teamName,
        redirectUrls: [oauthServer.redirectUri],
        enableDmSocketMode: false,
      });

      let created: { appId: string; credentials: { clientId: string; clientSecret: string } } | null = null;
      let allowRecreateExisting = false;
      if (identity.appId) {
        if (!identity.clientId) {
          out(
            `Preserving existing Slack app ${identity.appId} for @${identity.agentName} (missing clientId; refusing to allocate a duplicate Slack app).`,
          );
          continue;
        }
        let clientSecret: string | null = null;
        try {
          const secretRes = await deps.client.call<{ clientSecret: string | null }>("plugin.rpc", {
            pluginId: "slack",
            method: "slack.getPendingAgentClientSecret",
            params: { agentKey: identity.agentKey },
          });
          clientSecret = secretRes?.clientSecret ?? null;
        } catch (secretErr) {
          const msg = secretErr instanceof Error ? secretErr.message : String(secretErr);
          out(
            `Secret storage temporarily unavailable for @${identity.agentName} (${redactSecretsInText(msg)}). Preserved existing Slack app ${identity.appId} without creating a duplicate.`,
          );
          continue;
        }
        if (!clientSecret) {
          out(
            `Stored client secret unavailable for existing Slack app ${identity.appId} (@${identity.agentName}). Preserved existing app without creating a duplicate.`,
          );
          continue;
        }
        try {
          await deps.client.call("plugin.rpc", {
            pluginId: "slack",
            method: "slack.updateIdentityApp",
            params: { appId: identity.appId, manifest: idManifest },
          });
          created = {
            appId: identity.appId,
            credentials: {
              clientId: identity.clientId,
              clientSecret,
            },
          };
          out(`Reusing existing Slack app ${identity.appId} for @${identity.agentName} (updated redirect URL).`);
        } catch (updateErr) {
          if (isSlackAppNotFoundError(updateErr)) {
            out(
              `Existing Slack app ${identity.appId} for @${identity.agentName} was deleted (app_not_found); recreating cleanly.`,
            );
            allowRecreateExisting = true;
          } else {
            const msg = updateErr instanceof Error ? updateErr.message : String(updateErr);
            out(
              `Could not update existing Slack app ${identity.appId} for @${identity.agentName} (${redactSecretsInText(msg)}). Preserved existing app without creating a duplicate.`,
            );
            continue;
          }
        }
      }

      if (!created && (!identity.appId || allowRecreateExisting)) {
        try {
          created = await deps.client.call<{
            appId: string;
            credentials: { clientId: string; clientSecret: string };
          }>("plugin.rpc", {
            pluginId: "slack",
            method: "slack.createIdentityApp",
            params: { manifest: idManifest },
          });
          await deps.client.call("plugin.rpc", {
            pluginId: "slack",
            method: "slack.savePendingAgentApp",
            params: {
              agentKey: identity.agentKey,
              sessionId: identity.sessionId,
              teamId: identity.teamId,
              teamName: identity.teamName,
              agentName: identity.agentName,
              boardProfile: identity.boardProfile,
              appId: created.appId,
              clientId: created.credentials.clientId,
              clientSecret: created.credentials.clientSecret,
            },
          });
        } catch (createErr) {
          const blocked = classifySlackProvisioningError(createErr);
          const msg = createErr instanceof Error ? createErr.message : String(createErr);
          if (blocked) {
            if (blocked === "app_limit_reached") appLimitReached = true;
            await deps.client.call("plugin.rpc", {
              pluginId: "slack",
              method: "slack.markAgentBlocked",
              params: {
                agentKey: identity.agentKey,
                sessionId: identity.sessionId,
                teamId: identity.teamId,
                teamName: identity.teamName,
                agentName: identity.agentName,
                boardProfile: identity.boardProfile,
                status: blocked,
                error: msg,
              },
            });
            out(`@${identity.agentName} blocked (${blocked}: ${redactSecretsInText(msg)}).`);
            continue;
          }
          throw createErr;
        }
      }

      if (!created) {
        continue;
      }

      const flow = oauthServer.createFlow({
        expectedAppId: created.appId,
        expectedWorkspaceTeamId,
        agentKey: identity.agentKey,
      });
      const authUrl = buildSlackOAuthAuthorizeUrl({
        clientId: created.credentials.clientId,
        scopes: idManifest.oauth_config.scopes.bot,
        redirectUri: oauthServer.redirectUri,
        state: flow.state,
      });
      out(`Authorizing teammate @${identity.agentName}:`);
      out(`  ${authUrl}`);
      await openUrl(authUrl);

      const { code, metadata } = await flow.waitForCode(oauthTimeoutMs);
      const exchanged = await api.exchangeOAuthCode({
        clientId: created.credentials.clientId,
        clientSecret: created.credentials.clientSecret,
        code,
        redirectUri: oauthServer.redirectUri,
      });
      if (
        metadata.expectedWorkspaceTeamId &&
        exchanged.teamId &&
        exchanged.teamId !== metadata.expectedWorkspaceTeamId
      ) {
        throw new CrossWorkspaceOAuthError(metadata.expectedWorkspaceTeamId, exchanged.teamId);
      }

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
          status: link ? "installed_needs_invite" : "active",
          joinedChannelIds: [],
        },
      });

      if (link && botUserId) {
        await deps.client.call("plugin.rpc", {
          pluginId: "slack",
          method: "slack.inviteUsers",
          params: { channelId: link.slackChannelId, userIds: [botUserId] },
        });
        await deps.client.call("plugin.rpc", {
          pluginId: "slack",
          method: "slack.markAgentJoined",
          params: { agentKey: identity.agentKey, channelId: link.slackChannelId },
        });
      }
      authorized.push(identity.agentName);
      out(`Authorized @${identity.agentName} and invited to linked channel.`);
    }
    return authorized;
  } finally {
    if (oauthServer) {
      await oauthServer.close();
    }
  }
}

export interface SlackAgentDmWizardResult {
  agentKey: string;
  agentName: string;
  appId: string;
  reusedExistingApp: true;
  dmEnabled: boolean;
  needsReinstall?: boolean;
  reason?: string;
}

const REQUIRED_DM_BOT_SCOPES = ["im:read", "im:history", "im:write"] as const;

function hasRequiredDmScopes(scopeCsv?: string): boolean {
  if (!scopeCsv?.trim()) return false;
  const granted = new Set(
    scopeCsv
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  return REQUIRED_DM_BOT_SCOPES.every((req) => granted.has(req));
}

/**
 * Interactive wizard for `hq2 slack dm enable <agent>`:
 * - Reuses the agent's ALREADY-INSTALLED Slack Identity App (ZERO duplicate app creation!).
 * - Updates its manifest via `apps.manifest.update` (adding `im:read`, `im:history`, `im:write`,
 *   `message.im`, and `socket_mode_enabled: true` while keeping `interactivity.is_enabled: false`).
 * - Completes reinstall OAuth via the ephemeral localhost callback (with CSRF state + workspace check
 *   and manual token paste fallback), collects the agent's Socket Mode `xapp-` token, and enables the
 *   agent's isolated 1:1 DM Socket Mode client.
 */
export async function runSlackAgentDmEnableWizard(
  deps: SlackWizardDeps & { agentRef: string },
): Promise<SlackAgentDmWizardResult> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const askSecret = deps.promptSecret ?? defaultPromptSecret;
  const openUrl = deps.openUrl ?? (() => false);
  const api = deps.api ?? new SlackApiClient();
  const startOAuth = deps.startOAuthServer ?? startLocalSlackOAuthServer;
  const oauthTimeoutMs = deps.oauthTimeoutMs ?? 180_000;

  const state = await deps.client.call<{
    slackUserId?: string | null;
    workspaceTeamId?: string | null;
    hasConfigToken?: boolean;
    agentIdentities: Array<{
      agentKey: string;
      sessionId?: string;
      teamId: string;
      teamName: string;
      agentName: string;
      boardProfile?: string;
      appId?: string;
      clientId?: string;
      botUserId?: string;
      status: string;
      dmEnabled?: boolean;
    }>;
  }>("plugin.rpc", { pluginId: "slack", method: "slack.getState", params: {} });

  const cleanRef = deps.agentRef.trim().replace(/^@/, "").toLowerCase();
  const identity = (state.agentIdentities ?? []).find(
    (a) =>
      a.status !== "deleting" &&
      (a.agentKey.toLowerCase() === cleanRef ||
        a.agentName.trim().toLowerCase() === cleanRef ||
        a.sessionId?.toLowerCase() === cleanRef ||
        a.boardProfile?.trim().toLowerCase() === cleanRef),
  );
  if (!identity) {
    throw new Error(
      `No installed Slack Identity App found for "${deps.agentRef}". Authorize a per-agent Identity App first with \`hq2 slack personas sync ${deps.agentRef}\` (or opt in during \`hq2 slack setup\`).`,
    );
  }
  if (!identity.appId) {
    throw new Error(
      `Agent "@${identity.agentName}" has no registered Slack Identity App ID yet. Run \`hq2 slack personas sync\` first.`,
    );
  }

  out(`Enabling optional 1:1 DM inbox for @${identity.agentName} (reusing Identity App ${identity.appId})...`);
  out("Note: Phone approvals remain strictly on @hq2 Hub DM.");

  let oauthServer: LocalSlackOAuthServer | null = null;
  try {
    oauthServer = await startOAuth();
    assertStrictLocalhostRedirectUri(oauthServer.redirectUri);

    const dmManifest = buildIdentityAppManifest({
      agentName: identity.agentName,
      teamName: identity.teamName,
      redirectUrls: [oauthServer.redirectUri],
      enableDmSocketMode: true,
    });

    // Update the EXISTING Identity App in place via apps.manifest.update (zero duplicate apps!)
    await deps.client.call("plugin.rpc", {
      pluginId: "slack",
      method: "slack.updateIdentityApp",
      params: { appId: identity.appId, manifest: dmManifest },
    });
    out(
      `Updated manifest for @${identity.agentName} (${identity.appId}) with im:read, im:history, im:write, message.im, and Socket Mode.`,
    );

    // Reinstall OAuth to grant the newly added DM scopes
    let refreshedBotToken: string | undefined;
    let dmGrantsVerified = false;
    let dmGrantReason: string | undefined;
    const secretLookup = await deps.client
      .call<{ clientSecret: string | null }>("plugin.rpc", {
        pluginId: "slack",
        method: "slack.getPendingAgentClientSecret",
        params: { agentKey: identity.agentKey },
      })
      .catch(() => ({ clientSecret: null }));

    if (identity.clientId && secretLookup.clientSecret) {
      const flow = oauthServer.createFlow({
        expectedAppId: identity.appId,
        expectedWorkspaceTeamId: state.workspaceTeamId ?? undefined,
        agentKey: identity.agentKey,
      });
      const authUrl = buildSlackOAuthAuthorizeUrl({
        clientId: identity.clientId,
        scopes: dmManifest.oauth_config.scopes.bot,
        redirectUri: oauthServer.redirectUri,
        state: flow.state,
      });
      out(`Re-authorizing @${identity.agentName} for DM scopes in your browser:`);
      out(`  ${authUrl}`);
      openUrl(authUrl);
      try {
        const { code, metadata } = await flow.waitForCode(oauthTimeoutMs);
        const exchanged = await api.exchangeOAuthCode({
          clientId: identity.clientId,
          clientSecret: secretLookup.clientSecret,
          code,
          redirectUri: oauthServer.redirectUri,
        });
        if (
          metadata.expectedWorkspaceTeamId &&
          exchanged.teamId &&
          exchanged.teamId !== metadata.expectedWorkspaceTeamId
        ) {
          throw new CrossWorkspaceOAuthError(metadata.expectedWorkspaceTeamId, exchanged.teamId);
        }
        refreshedBotToken = validateBotToken(exchanged.accessToken);
        if (hasRequiredDmScopes(exchanged.scope)) {
          dmGrantsVerified = true;
        } else {
          dmGrantReason = `OAuth reinstall did not grant all required DM scopes (${REQUIRED_DM_BOT_SCOPES.join(", ")}).`;
        }
        out(`Reinstalled @${identity.agentName} OAuth scopes cleanly.`);
      } catch (err) {
        if (err instanceof CrossWorkspaceOAuthError) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        out(`Localhost OAuth reinstall fallback (${redactSecretsInText(msg)}).`);
        const pasted = (
          await askSecret(
            `Paste refreshed Bot User OAuth Token (xoxb-...) for @${identity.agentName} (or press Enter to keep existing): `,
          )
        ).trim();
        if (pasted) {
          refreshedBotToken = validateBotToken(pasted);
        }
      }
    } else {
      out(
        `Reinstall @${identity.agentName} at https://api.slack.com/apps/${identity.appId}/oauth to apply DM scopes.`,
      );
      const pasted = (
        await askSecret(
          `Paste refreshed Bot User OAuth Token (xoxb-...) for @${identity.agentName} (or press Enter to keep existing): `,
        )
      ).trim();
      if (pasted) {
        refreshedBotToken = validateBotToken(pasted);
      }
    }

    // Verify live DM grants whenever OAuth reinstall didn't already confirm im:read/im:history/im:write!
    if (!dmGrantsVerified) {
      if (refreshedBotToken) {
        try {
          if (state.slackUserId) {
            const dmCh = await api.openDmChannel(refreshedBotToken, state.slackUserId);
            await api.getChannelHistory(refreshedBotToken, dmCh, { limit: 1 });
          } else {
            await api.listChannels(refreshedBotToken, { types: "im", limit: 1 });
          }
          dmGrantsVerified = true;
        } catch (err) {
          dmGrantReason =
            err instanceof Error
              ? redactSecretsInText(err.message)
              : "DM scope verification failed on refreshed bot token.";
        }
      } else {
        try {
          const check = await deps.client.call<{ verified?: boolean; error?: string }>(
            "plugin.rpc",
            {
              pluginId: "slack",
              method: "slack.verifyAgentDmGrants",
              params: { agentKey: identity.agentKey },
            },
          );
          if (check?.verified === true) {
            dmGrantsVerified = true;
          } else {
            dmGrantReason =
              check?.error ||
              "Existing channel-only identity has not been reinstalled with DM scopes (im:read, im:history, im:write).";
          }
        } catch (err) {
          dmGrantReason =
            err instanceof Error
              ? redactSecretsInText(err.message)
              : "Could not verify DM scopes on existing identity.";
        }
      }
    }

    if (!dmGrantsVerified) {
      const reason =
        dmGrantReason ||
        `Reinstall @${identity.agentName} at https://api.slack.com/apps/${identity.appId}/oauth to grant im:read, im:history, and im:write before enabling 1:1 DMs.`;
      out(`DM inbox for @${identity.agentName} is NOT enabled yet (reinstall required): ${reason}`);
      return {
        agentKey: identity.agentKey,
        agentName: identity.agentName,
        appId: identity.appId,
        reusedExistingApp: true,
        dmEnabled: false,
        needsReinstall: true,
        reason,
      };
    }

    out(
      `Generate an App-Level Token (connections:write) for @${identity.agentName} at https://api.slack.com/apps/${identity.appId}/general`,
    );
    const rawAppToken = (
      await askSecret(`Paste App-Level Socket Mode Token (xapp-...) for @${identity.agentName}: `)
    ).trim();
    const appToken = validateAppToken(rawAppToken);

    await deps.client.call("plugin.rpc", {
      pluginId: "slack",
      method: "slack.enableAgentDm",
      params: {
        agentRef: identity.agentKey,
        appToken,
        ...(refreshedBotToken ? { botToken: refreshedBotToken } : {}),
        skipManifestUpdate: true,
        verifiedDmScopes: true,
      },
    });

    out(`Enabled 1:1 DM inbox for @${identity.agentName} (reused app ${identity.appId}).`);
    return {
      agentKey: identity.agentKey,
      agentName: identity.agentName,
      appId: identity.appId,
      reusedExistingApp: true,
      dmEnabled: true,
    };
  } finally {
    if (oauthServer) {
      await oauthServer.close();
    }
  }
}
