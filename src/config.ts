export type ProviderId = "github" | "vercel" | "render" | "stripe" | "hostinger" | "appstore" | "play" | "xtool" | "codemagic";

interface ProviderInfo {
  name: string;
  required: string[];
  optional?: string[];
  setup: string;
}

// Each entry says which environment variables connect the provider and how to make the narrowest credential.
export const PROVIDERS: Record<ProviderId, ProviderInfo> = {
  github: {
    name: "GitHub",
    required: ["GITHUB_TOKEN"],
    setup: "Fine-grained token at https://github.com/settings/personal-access-tokens: only the repos you deploy, Contents: read, Metadata: read."
  },
  vercel: {
    name: "Vercel",
    required: ["VERCEL_TOKEN"],
    optional: ["VERCEL_TEAM_ID"],
    setup: "Token at https://vercel.com/account/tokens, scoped to one team. Set VERCEL_TEAM_ID for team projects."
  },
  render: {
    name: "Render",
    required: ["RENDER_API_KEY"],
    optional: ["RENDER_OWNER_ID"],
    setup: "API key at https://dashboard.render.com/u/settings#api-keys. Set RENDER_OWNER_ID to pick a workspace; otherwise the first one is used."
  },
  stripe: {
    name: "Stripe",
    required: ["STRIPE_API_KEY"],
    setup: "Restricted key at https://dashboard.stripe.com/apikeys with only Webhook Endpoints: write. Start with a test-mode key (rk_test_...)."
  },
  hostinger: {
    name: "Hostinger",
    required: ["HOSTINGER_API_TOKEN"],
    setup: "Token at https://hpanel.hostinger.com/profile/api. Used to read your domain list and write DNS records."
  },
  appstore: {
    name: "App Store Connect",
    required: ["ASC_KEY_ID", "ASC_ISSUER_ID", "ASC_PRIVATE_KEY_PATH"],
    setup:
      "Team key in App Store Connect → Users and Access → Integrations → App Store Connect API, role App Manager. Save the .p8 file and point ASC_PRIVATE_KEY_PATH at it. Needs an Apple Developer Program membership."
  },
  play: {
    name: "Google Play",
    required: ["GOOGLE_PLAY_SERVICE_ACCOUNT_PATH"],
    setup:
      "Service account JSON key from a Google Cloud project with the Google Play Android Developer API enabled. Invite its email in Play Console → Users and permissions with release rights for your app only."
  },
  xtool: {
    name: "xtool",
    required: [],
    optional: ["XTOOL_COMMAND", "XTOOL_BUILD_ARGS"],
    setup:
      'Install xtool (https://github.com/xtool-org/xtool; Linux and macOS, Windows through WSL) and run `xtool setup`. On Windows set XTOOL_COMMAND="wsl xtool". XTOOL_BUILD_ARGS defaults to "dev build".'
  },
  codemagic: {
    name: "Codemagic",
    required: ["CODEMAGIC_API_TOKEN"],
    setup:
      "Token at Codemagic → Account settings → API token. It has no scopes: it can do whatever your role in the Codemagic team allows, so prefer an account with the narrowest role that can start builds."
  }
};

export function isConfigured(id: ProviderId): boolean {
  return PROVIDERS[id].required.every(key => process.env[key]);
}

// Returns the provider's variables, or throws a message telling the model how to connect it.
export function credentials(id: ProviderId): Record<string, string> {
  const info = PROVIDERS[id];
  const missing = info.required.filter(key => !process.env[key]);
  if (missing.length) {
    throw new Error(`${info.name} is not connected: set ${missing.join(", ")} in the server's environment. ${info.setup}`);
  }
  const keys = [...info.required, ...(info.optional ?? [])].filter(key => process.env[key]);
  return Object.fromEntries(keys.map(key => [key, process.env[key] as string]));
}
