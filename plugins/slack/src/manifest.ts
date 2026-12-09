export const DEFAULT_SLACK_APP_NAME = "hq2";

export const DEFAULT_SLACK_BOT_SCOPES = [
  "chat:write",
  "chat:write.customize",
  "im:read",
  "im:write",
  "im:history",
  "users:read",
  "channels:read",
  "channels:history",
  "channels:manage",
  "channels:write.invites",
  "channels:join",
  "groups:read",
  "groups:history",
  "groups:write",
  "groups:write.invites",
  "app_mentions:read",
  "reactions:write",
] as const;

export const DEFAULT_SLACK_BOT_EVENTS = [
  "app_mention",
  "message.channels",
  "message.groups",
  "message.im",
  "channel_left",
  "group_left",
  "member_left_channel",
] as const;

export interface SlackAppManifest {
  display_information: {
    name: string;
    description: string;
  };
  features: {
    bot_user: {
      display_name: string;
      always_online: boolean;
    };
  };
  oauth_config: {
    redirect_urls?: string[];
    scopes: {
      bot: string[];
    };
  };
  settings: {
    event_subscriptions?: {
      bot_events: string[];
    };
    interactivity: {
      is_enabled: boolean;
    };
    org_deploy_enabled: boolean;
    socket_mode_enabled: boolean;
    token_rotation_enabled: boolean;
  };
}

/**
 * Generates a clean, portable Slack App Manifest for the Hub `@hq2` app.
 * Enables Socket Mode + Interactivity + linked channel/thread/DM events with zero workspace hardcoding.
 */
export function buildSlackAppManifest(options?: {
  appName?: string;
  redirectUrls?: string[];
}): SlackAppManifest {
  const rawName = (options?.appName ?? DEFAULT_SLACK_APP_NAME).trim();
  const appName = (rawName || DEFAULT_SLACK_APP_NAME).slice(0, 35);
  const redirectUrls = (options?.redirectUrls ?? [])
    .map((u) => u.trim())
    .filter((u) => u.length > 0);

  return {
    display_information: {
      name: appName,
      description: "hq2 team channel bridge, single-action phone approvals, and daily Needs-You digest",
    },
    features: {
      bot_user: {
        display_name: appName,
        always_online: true,
      },
    },
    oauth_config: {
      ...(redirectUrls.length > 0 ? { redirect_urls: redirectUrls } : {}),
      scopes: {
        bot: [...DEFAULT_SLACK_BOT_SCOPES],
      },
    },
    settings: {
      event_subscriptions: {
        bot_events: [...DEFAULT_SLACK_BOT_EVENTS],
      },
      interactivity: {
        is_enabled: true,
      },
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false,
    },
  };
}

/**
 * Generates a lightweight per-agent Slack Identity App Manifest so teammates
 * appear with real native `@agent` autocomplete and avatars in linked channels.
 * Defaults to `socket_mode_enabled: false` (zero `xapp-` tokens required!).
 */
export function buildIdentityAppManifest(options: {
  agentName: string;
  teamName?: string;
  redirectUrls?: string[];
  enableDmSocketMode?: boolean;
}): SlackAppManifest {
  const rawName = options.agentName.trim();
  const displayName = (rawName || "hq2-agent").slice(0, 35);
  const enableDmSocketMode = Boolean(options.enableDmSocketMode);
  const redirectUrls = (options.redirectUrls ?? [])
    .map((u) => u.trim())
    .filter((u) => u.length > 0);
  const teamSuffix = options.teamName?.trim() ? ` (${options.teamName.trim()})` : "";
  const description = `hq2 teammate ${displayName}${teamSuffix}`.slice(0, 175);

  const botScopes = enableDmSocketMode
    ? ["chat:write", "im:read", "im:write", "im:history"]
    : ["chat:write"];

  return {
    display_information: {
      name: displayName,
      description,
    },
    features: {
      bot_user: {
        display_name: displayName,
        always_online: true,
      },
    },
    oauth_config: {
      ...(redirectUrls.length > 0 ? { redirect_urls: redirectUrls } : {}),
      scopes: {
        bot: botScopes,
      },
    },
    settings: {
      ...(enableDmSocketMode
        ? {
            event_subscriptions: {
              bot_events: ["message.im"],
            },
          }
        : {}),
      interactivity: {
        is_enabled: false,
      },
      org_deploy_enabled: false,
      socket_mode_enabled: enableDmSocketMode,
      token_rotation_enabled: false,
    },
  };
}

/**
 * Returns a 2-click Slack App creation URL pre-populated with the manifest JSON.
 */
export function buildSlackManifestInstallUrl(manifest: SlackAppManifest): string {
  return `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(manifest))}`;
}

/**
 * Builds the Slack OAuth v2 authorization URL for installing a manifest-created app.
 */
export function buildSlackOAuthAuthorizeUrl(params: {
  clientId: string;
  scopes: readonly string[];
  redirectUri?: string;
  state?: string;
}): string {
  const url = new URL("https://slack.com/oauth/v2/authorize");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("scope", params.scopes.join(","));
  if (params.redirectUri) {
    url.searchParams.set("redirect_uri", params.redirectUri);
  }
  if (params.state) {
    url.searchParams.set("state", params.state);
  }
  return url.toString();
}
