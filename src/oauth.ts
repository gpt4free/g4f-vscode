import * as vscode from 'vscode';
import type { DiagnosticsLogger } from './diagnostics.js';
import { getSetting } from './settings.js';

/** OAuth provider identifier */
export type AuthProviderId = 'g4f-space' | 'pollinations' | 'airforce' | 'github' | 'google' | string;

/**
 * OAuth provider configuration.
 * Each OAuth provider defines its authorization endpoint, token endpoint,
 * client ID, scopes, and a redirect URI handler.
 */
export interface OAuthProviderConfig {
  /** Provider identifier (e.g. "g4f-space") */
  id: string;
  /** Display name shown to users */
  label: string;
  /** Authorization endpoint URL */
  authUrl: string;
  /** Token exchange endpoint URL */
  tokenUrl: string;
  /** OAuth client ID */
  clientId: string;
  /** OAuth client secret (optional for PKCE flows) */
  clientSecret?: string;
  /** Space-delimited scopes */
  scope: string;
  /** Whether to use PKCE (Proof Key for Code Exchange) */
  usePKCE?: boolean;
  /** Description for quick pick */
  description?: string;
  /** Redirect URI registered with the OAuth provider */
  redirectUri?: string;
}

/**
 * Token response from the OAuth token endpoint.
 */
export interface TokenResponse {
  access_token: string;
  token_type?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
}

/**
 * Stored authentication state for a provider.
 */
export interface AuthState {
  provider: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  scope?: string;
}

/** Key used in SecretStorage */
const SECRET_KEY = 'g4f.oauth.tokens';

/** Session storage for the PKCE code verifier */
let pendingAuth: {
  provider: string;
  state: string;
  codeVerifier?: string;
  redirectUri?: string;
} | undefined;

/**
 * Generate a cryptographically random string for OAuth state / code verifier.
 */
function generateRandomString(length: number): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
  const bytes = new Uint8Array(length);
  (globalThis as { crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array } }).crypto?.getRandomValues?.(bytes) ??
    Array.from({ length }, () => Math.floor(Math.random() * chars.length));
  return Array.from(bytes, (b: number) => chars[b % chars.length]).join('');
}

/**
 * Generate a PKCE code challenge from a code verifier using SHA-256.
 */
async function generateCodeChallenge(verifier: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(verifier);
  const hashBuffer = await (globalThis as { crypto?: { subtle?: { digest?: (alg: string, data: ArrayBuffer) => Promise<ArrayBuffer> } } }).crypto?.subtle?.digest?.('SHA-256', data.buffer as ArrayBuffer);
  if (!hashBuffer) {
    // Fallback: use plain verifier if SubtleCrypto is unavailable
    return verifier;
  }
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  const hashBase64 = btoa(String.fromCharCode(...hashArray));
  // Base64URL encode
  return hashBase64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Built-in OAuth provider configurations.
 * These can be overridden via VS Code settings.
 */
/**
 * Built-in OAuth provider configurations.
 * These can be overridden via VS Code settings.
 *
 * The g4f-space VS Code client is registered on the server with:
 *   SELF_OAUTH_CLIENTS = {
 *     "4c2afd37-4406-4bef-b8ba-85efca5441f0": {
 *       secret: "5594a516-0da6-4167-bcaa-132e715c54a3",
 *       redirect_uris: [
 *         "vscode://g4f.vscode-g4f/callback"
 *       ],
 *       name: "VS Code Extension"
 *     }
 *   }
 *
 * The redirect URI uses the vscode:// scheme so the browser hands control
 * back to VS Code after the server-side callback completes.
 */
export function getDefaultProviders(): OAuthProviderConfig[] {
  return [
    {
      id: 'g4f-space',
      label: 'g4f.space',
      description: 'gpt4free community cloud',
      authUrl: 'https://auth.g4f.space/members/oauth/authorize',
      tokenUrl: 'https://auth.g4f.space/members/oauth/token',
      clientId: '4c2afd37-4406-4bef-b8ba-85efca5441f0',
      clientSecret: '5594a516-0da6-4167-bcaa-132e715c54a3',
      scope: 'models chat',
      usePKCE: true,
      redirectUri: 'vscode://g4f.vscode-g4f/callback',
    },
    {
      id: 'pollinations',
      label: 'Pollinations',
      description: 'Pollinations AI',
      authUrl: 'https://auth.g4f.space/members/oauth/authorize',
      tokenUrl: 'https://auth.g4f.space/members/oauth/token',
      clientId: 'vscode-pollinations',
      clientSecret: '5594a516-0da6-4167-bcaa-132e715c54a3',
      scope: 'models chat',
      usePKCE: true,
      redirectUri: 'vscode://g4f.vscode-g4f/callback',
    },
    {
      id: 'airforce',
      label: 'Airforce',
      description: 'Airforce AI',
      authUrl: 'https://auth.g4f.space/members/oauth/authorize',
      tokenUrl: 'https://auth.g4f.space/members/oauth/token',
      clientId: 'vscode-airforce',
      clientSecret: '5594a516-0da6-4167-bcaa-132e715c54a3',
      scope: 'models chat',
      usePKCE: true,
      redirectUri: 'vscode://g4f.vscode-g4f/callback',
    },
  ];
}

/**
 * Get all OAuth providers (defaults + user-configured).
 */
export function getOAuthProviders(): OAuthProviderConfig[] {
  const defaults = getDefaultProviders();
  const custom = getSetting<unknown[]>('oauthProviders', []);
  if (!Array.isArray(custom) || custom.length === 0) {
    return defaults;
  }
  // Merge: custom providers override defaults with same id
  const map = new Map<string, OAuthProviderConfig>();
  for (const p of defaults) map.set(p.id, p);
  for (const p of custom) {
    if (typeof p === 'object' && p !== null && typeof (p as OAuthProviderConfig).id === 'string') {
      map.set((p as OAuthProviderConfig).id, p as OAuthProviderConfig);
    }
  }
  return Array.from(map.values());
}

/**
 * Lookup table of provider id → config (built-in defaults).
 */
export const OAUTH_PROVIDERS: Record<string, OAuthProviderConfig> = Object.fromEntries(
  getDefaultProviders().map(p => [p.id, p])
);

/**
 * Get an auth provider config by id.
 */
export function getAuthProvider(
  _context: vscode.ExtensionContext,
  providerId: AuthProviderId
): OAuthProviderConfig {
  const providers = getOAuthProviders();
  return providers.find(p => p.id === providerId) ?? OAUTH_PROVIDERS[providerId] ?? providers[0];
}

/**
 * Get the redirect URI for the OAuth flow.
 *
 * Uses the vscode:// scheme directly — the server at auth.g4f.space
 * redirects the browser here after authorization, and VS Code intercepts
 * it and passes it to our registered URI handler.
 */
export function getRedirectUri(): string {
  const extId = vscode.extensions.getExtension('g4f.vscode-g4f')?.id ?? 'g4f.vscode-g4f';
  return `${vscode.env.uriScheme}://${extId}/callback`;
}

// ---------------------------------------------------------------------------
// URI handler — receives the OAuth callback via vscode:// scheme
// ---------------------------------------------------------------------------

/** Pending callback resolver (set by waitForAuthCode, resolved by URI handler) */
let callbackResolver:
  | { resolve: (value: { code: string; state: string }) => void; reject: (error: Error) => void }
  | undefined;

/**
 * Register the vscode:// URI handler that receives the OAuth callback.
 * Must be called once during extension activation.
 */
export function registerUriHandler(context: vscode.ExtensionContext, diagnostics: DiagnosticsLogger): vscode.Disposable {
  const handler: vscode.UriHandler = {
    handleUri(uri: vscode.Uri): void {
      diagnostics.info(`[oauth] URI handler received: ${uri.path}`);
      const params = new URLSearchParams(uri.query);
      const code = params.get('code');
      const state = params.get('state');
      const error = params.get('error');

      if (!callbackResolver) {
        diagnostics.warn('[oauth] URI handler received callback but no pending auth');
        return;
      }

      if (error) {
        callbackResolver.reject(new Error(`OAuth error: ${error}`));
        callbackResolver = undefined;
        return;
      }

      if (code && state) {
        callbackResolver.resolve({ code, state });
        callbackResolver = undefined;
        return;
      }

      callbackResolver.reject(new Error('OAuth callback missing code or state'));
      callbackResolver = undefined;
    },
  };

  return vscode.window.registerUriHandler(handler);
}

/**
 * Wait for the OAuth callback via the VS Code URI handler.
 * The server-side callback redirects the browser to vscode://g4f.vscode-g4f/callback?code=...&state=...
 */
async function waitForAuthCode(
  diagnostics: DiagnosticsLogger,
  timeoutMs = 120_000
): Promise<{ code: string; state: string }> {
  return new Promise((resolve, reject) => {
    callbackResolver = { resolve, reject };

    // Timeout
    const timer = setTimeout(() => {
      callbackResolver = undefined;
      reject(new Error('OAuth callback timed out'));
    }, timeoutMs);

    // Clear timer when resolved/rejected
    const origResolve = resolve;
    const origReject = reject;
    callbackResolver.resolve = (v) => { clearTimeout(timer); origResolve(v); };
    callbackResolver.reject = (e) => { clearTimeout(timer); origReject(e); };

    diagnostics.info('[oauth] Waiting for OAuth callback via URI handler');
  });
}

/**
 * Exchange an authorization code for an access token.
 */
async function exchangeCodeForToken(
  config: OAuthProviderConfig,
  code: string,
  redirectUri: string,
  codeVerifier?: string
): Promise<TokenResponse> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: config.clientId,
  });

  if (config.clientSecret) {
    body.set('client_secret', config.clientSecret);
  }

  if (codeVerifier) {
    body.set('code_verifier', codeVerifier);
  }

  const response = await fetch(config.tokenUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: body.toString(),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Token exchange failed (${response.status}): ${text}`);
  }

  return response.json() as Promise<TokenResponse>;
}

/**
 * Refresh an access token using a refresh token.
 */
export async function refreshAccessToken(
  config: OAuthProviderConfig,
  refreshToken: string
): Promise<TokenResponse> {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: config.clientId,
  });

  if (config.clientSecret) {
    body.set('client_secret', config.clientSecret);
  }

  const response = await fetch(config.tokenUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: body.toString(),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Token refresh failed (${response.status}): ${text}`);
  }

  return response.json() as Promise<TokenResponse>;
}

/**
 * Initiate the OAuth flow for a given provider.
 * Opens the browser for authorization and waits for the callback.
 */
export async function startOAuthFlow(
  context: vscode.ExtensionContext,
  config: OAuthProviderConfig,
  diagnostics: DiagnosticsLogger
): Promise<AuthState> {
  const redirectUri = getRedirectUri();
  const state = generateRandomString(32);

  let codeVerifier: string | undefined;
  let codeChallenge: string | undefined;

  if (config.usePKCE) {
    codeVerifier = generateRandomString(128);
    codeChallenge = await generateCodeChallenge(codeVerifier);
  }

  pendingAuth = {
    provider: config.id,
    state,
    codeVerifier,
    redirectUri,
  };

  // Build authorization URL
  const authParams = new URLSearchParams({
    response_type: 'code',
    client_id: config.clientId,
    redirect_uri: redirectUri,
    state,
    scope: config.scope,
  });

  if (codeChallenge) {
    authParams.set('code_challenge', codeChallenge);
    authParams.set('code_challenge_method', 'S256');
  }

  const fullAuthUrl = `${config.authUrl}?${authParams.toString()}`;
  diagnostics.info(`[oauth] Starting OAuth flow for provider "${config.id}"`);

  // Open browser
  const uri = vscode.Uri.parse(fullAuthUrl);
  await vscode.env.openExternal(uri);

  // Wait for callback
  const { code, state: returnedState } = await waitForAuthCode(diagnostics);

  if (returnedState !== state) {
    throw new Error('OAuth state mismatch — possible CSRF attack');
  }

  // Exchange code for token
  const tokenResponse = await exchangeCodeForToken(config, code, redirectUri, codeVerifier);

  const authState: AuthState = {
    provider: config.id,
    accessToken: tokenResponse.access_token,
    refreshToken: tokenResponse.refresh_token,
    expiresAt: tokenResponse.expires_in
      ? Date.now() + tokenResponse.expires_in * 1000
      : undefined,
    scope: tokenResponse.scope ?? config.scope,
  };

  // Store tokens
  await storeAuthState(context, authState);
  diagnostics.info(`[oauth] Authentication successful for provider "${config.id}"`);

  pendingAuth = undefined;
  return authState;
}

/**
 * Store authentication state in VS Code SecretStorage.
 */
export async function storeAuthState(
  context: vscode.ExtensionContext,
  state: AuthState
): Promise<void> {
  const allTokens = await getAllAuthStates(context);
  allTokens[state.provider] = state;
  await context.secrets.store(SECRET_KEY, JSON.stringify(allTokens));
}

/**
 * Get all stored authentication states.
 */
export async function getAllAuthStates(
  context: vscode.ExtensionContext
): Promise<Record<string, AuthState>> {
  const raw = await context.secrets.get(SECRET_KEY);
  if (!raw) {
    return {};
  }
  try {
    return JSON.parse(raw) as Record<string, AuthState>;
  } catch {
    return {};
  }
}

/**
 * Get the authentication state for a specific provider.
 */
export async function getAuthState(
  context: vscode.ExtensionContext,
  providerId: string
): Promise<AuthState | undefined> {
  const all = await getAllAuthStates(context);
  return all[providerId];
}

/**
 * Get a valid access token for a provider, refreshing if necessary.
 */
export async function getValidAccessToken(
  context: vscode.ExtensionContext,
  config: OAuthProviderConfig,
  diagnostics: DiagnosticsLogger
): Promise<string | undefined> {
  const state = await getAuthState(context, config.id);
  if (!state) {
    return undefined;
  }

  // Check if token is expired (with 60s buffer)
  if (state.expiresAt && Date.now() > state.expiresAt - 60_000) {
    if (state.refreshToken) {
      diagnostics.info(`[oauth] Refreshing token for provider "${config.id}"`);
      try {
        const newToken = await refreshAccessToken(config, state.refreshToken);
        const newAuthState: AuthState = {
          provider: config.id,
          accessToken: newToken.access_token,
          refreshToken: newToken.refresh_token ?? state.refreshToken,
          expiresAt: newToken.expires_in
            ? Date.now() + newToken.expires_in * 1000
            : undefined,
          scope: newToken.scope ?? state.scope,
        };
        await storeAuthState(context, newAuthState);
        return newAuthState.accessToken;
      } catch (err) {
        diagnostics.warn(`[oauth] Token refresh failed for "${config.id}": ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      }
    }
    diagnostics.warn(`[oauth] Token expired for "${config.id}" and no refresh token available`);
    return undefined;
  }

  return state.accessToken;
}

/**
 * Remove authentication state for a provider (logout).
 */
export async function clearAuthState(
  context: vscode.ExtensionContext,
  providerId: string
): Promise<void> {
  const all = await getAllAuthStates(context);
  delete all[providerId];
  await context.secrets.store(SECRET_KEY, JSON.stringify(all));
}

/**
 * Get the Authorization header value for a provider, or undefined if not authenticated.
 */
export async function getAuthHeader(
  context: vscode.ExtensionContext,
  config: OAuthProviderConfig,
  diagnostics: DiagnosticsLogger
): Promise<string | undefined> {
  const token = await getValidAccessToken(context, config, diagnostics);
  if (!token) {
    return undefined;
  }
  return `Bearer ${token}`;
}

/**
 * Show a quick pick to select an OAuth provider.
 */
export async function pickOAuthProvider(
  providers: OAuthProviderConfig[]
): Promise<OAuthProviderConfig | undefined> {
  const items = providers.map(p => ({
    label: p.label,
    description: p.id,
    picked: false,
    config: p,
  }));

  const selected = await vscode.window.showQuickPick(
    items.map(({ label, description, picked }) => ({ label, description, picked })),
    {
      title: 'Select OAuth Provider',
      placeHolder: 'Choose a provider to authenticate with',
    }
  );

  if (!selected) {
    return undefined;
  }

  return providers.find(p => p.label === selected.label);
}

// ---------------------------------------------------------------------------
// Convenience wrappers for sidebar.ts dynamic imports
// ---------------------------------------------------------------------------

/**
 * Initiate the OAuth flow for a given provider id.
 * Convenience wrapper around startOAuthFlow.
 */
export async function initiateOAuthFlow(
  context: vscode.ExtensionContext,
  providerId: string,
  diagnostics?: DiagnosticsLogger
): Promise<AuthState | undefined> {
  const config = getAuthProvider(context, providerId);
  if (!config) {
    throw new Error(`Unknown OAuth provider: ${providerId}`);
  }
  const diag = diagnostics ?? noopDiag;
  return startOAuthFlow(context, config, diag);
}

/**
 * Clear stored token for a provider (logout).
 * Convenience wrapper around clearAuthState.
 */
export async function clearStoredToken(
  context: vscode.ExtensionContext,
  providerId: string
): Promise<void> {
  await clearAuthState(context, providerId);
}

/**
 * Get stored token for a provider.
 * Convenience wrapper around getAuthState.
 */
export async function getStoredToken(
  context: vscode.ExtensionContext,
  providerId: string
): Promise<AuthState | undefined> {
  return getAuthState(context, providerId);
}

// ---------------------------------------------------------------------------
// OAuthService class — high-level API used by extension.ts
// ---------------------------------------------------------------------------

/**
 * High-level OAuth service that manages authentication across providers.
 */
export class OAuthService {
  /** Diagnostics logger (public for client.ts access) */
  diagnostics: DiagnosticsLogger;

  constructor(
    private context: vscode.ExtensionContext,
    diagnostics: DiagnosticsLogger
  ) {
    this.diagnostics = diagnostics;
  }

  /** Get all configured providers */
  getProviders(): OAuthProviderConfig[] {
    return getOAuthProviders();
  }

  /** Initiate login flow for a provider */
  async login(providerId: string): Promise<boolean> {
    try {
      const config = getAuthProvider(this.context, providerId);
      await startOAuthFlow(this.context, config, this.diagnostics);
      return true;
    } catch (err) {
      this.diagnostics.error(`[oauth] login failed for ${providerId}: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /** Logout from a provider */
  async logout(providerId: string): Promise<void> {
    await clearAuthState(this.context, providerId);
    this.diagnostics.info(`[oauth] logged out from ${providerId}`);
  }

  /** Get all stored tokens */
  async getAllTokens(): Promise<Record<string, AuthState>> {
    return getAllAuthStates(this.context);
  }

  /** Get a valid access token for a provider */
  async getAccessToken(providerId: string): Promise<string | undefined> {
    const config = getAuthProvider(this.context, providerId);
    return getValidAccessToken(this.context, config, this.diagnostics);
  }

  /** Get the Authorization header value for a provider */
  async getAuthHeader(providerId: string): Promise<string | undefined> {
    const config = getAuthProvider(this.context, providerId);
    return getAuthHeader(this.context, config, this.diagnostics);
  }
}

/** No-op diagnostics for when none is provided */
const noopDiag: DiagnosticsLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  exception: () => {},
};