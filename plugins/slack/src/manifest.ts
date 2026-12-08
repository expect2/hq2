export const DEFAULT_SLACK_APP_NAME = "hq2";

export const DEFAULT_SLACK_BOT_SCOPES = [
  "chat:write",
  "chat:write.customize",
  "im:write",
  "im:history",
  "users:read",
  "channels:read",
  "groups:read",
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
    scopes: {
      bot: string[];
    };
  };
  settings: {
    interactivity: {
      is_enabled: boolean;
    };
    org_deploy_enabled: boolean;
    socket_mode_enabled: boolean;
    token_rotation_enabled: boolean;
  };
}

/**
 * Generates a clean, portable Slack App Manifest for 2-click workspace installation.
 * Enables Socket Mode + Interactivity with minimal bot scopes and zero workspace hardcoding.
 */
export function buildSlackAppManifest(options?: { appName?: string }): SlackAppManifest {
  const rawName = (options?.appName ?? DEFAULT_SLACK_APP_NAME).trim();
  const appName = (rawName || DEFAULT_SLACK_APP_NAME).slice(0, 35);

  return {
    display_information: {
      name: appName,
      description: "hq2 single-action phone approvals and daily Needs-You digest",
    },
    features: {
      bot_user: {
        display_name: appName,
        always_online: true,
      },
    },
    oauth_config: {
      scopes: {
        bot: [...DEFAULT_SLACK_BOT_SCOPES],
      },
    },
    settings: {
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
 * Returns a 2-click Slack App creation URL pre-populated with the manifest JSON.
 */
export function buildSlackManifestInstallUrl(manifest: SlackAppManifest): string {
  return `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(manifest))}`;
}
