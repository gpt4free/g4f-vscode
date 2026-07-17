import * as vscode from 'vscode';
import type { DiagnosticsLogger } from './diagnostics.js';
import { getSetting } from './settings.js';
import { getAuthProvider, getValidAccessToken, type AuthProviderId, type AuthState, type OAuthService } from './oauth.js';

// ---------------------------------------------------------------------------
// Types (re-exported for consumers)
// ---------------------------------------------------------------------------

/** Model info used by the LM provider */
export interface G4fModelInfo {
  id: string;
  label?: string;
  owned_by?: string;
  model?: string;
  server?: string;
  requests?: number;
  local?: boolean;
}

/** Remote model from g4f.space/v1/models */
export interface RemoteModel {
  id: string;
  label?: string;
  owned_by?: string;
  model?: string;
  server?: string;
  requests?: number;
}

/** Local provider from local g4f API */
export interface LocalProvider {
  name: string;
  label?: string;
}

/** Legacy alias */
export type G4fModel = RemoteModel;

export interface G4fModelList {
  data: RemoteModel[];
}

/** Provider metadata from providers.json */
export interface ProviderInfo {
  /** Provider key in providers.json (e.g. "ollama", "gemini") */
  name: string;
  /** Human-readable label (falls back to name) */
  label: string;
  /** Emoji tags (e.g. "🦙 👑") */
  tags: string;
  /** Server ID used to match remote models (e.g. "srv_mrgykg8eea645e7bb006") */
  serverId?: string;
}

export interface G4fClientOptions {
  context: vscode.ExtensionContext;
  diagnostics: DiagnosticsLogger;
  oauthService?: OAuthService;
}

// ---------------------------------------------------------------------------
// Singleton client accessor (used by provider.ts dynamic import)
// ---------------------------------------------------------------------------

let _client: G4fClient | undefined;

export async function getG4fClient(
  context: vscode.ExtensionContext,
  diagnosticsOrOauth: DiagnosticsLogger | OAuthService,
  diagnostics?: DiagnosticsLogger
): Promise<G4fClient> {
 if (_client) return _client;
 const diag = diagnostics ?? (diagnosticsOrOauth as OAuthService).diagnostics ?? (diagnosticsOrOauth as DiagnosticsLogger);
 const oauth = diagnostics ? (diagnosticsOrOauth as OAuthService) : undefined;
 _client = new G4fClient({ context, diagnostics: diag, oauthService: oauth });
 return _client;
}

// ---------------------------------------------------------------------------
// Standalone fetch helpers (used by sidebar.ts)
// ---------------------------------------------------------------------------

export async function fetchRemoteModels(context?: vscode.ExtensionContext, diagnostics?: DiagnosticsLogger): Promise<RemoteModel[]> {
 const client = context
   ? await getG4fClient(context, diagnostics ?? noopDiag)
   : _client!;
 return client.fetchRemoteModels();
}

export async function fetchAirforceModels(context?: vscode.ExtensionContext, diagnostics?: DiagnosticsLogger): Promise<RemoteModel[]> {
  const client = context
    ? await getG4fClient(context, diagnostics ?? noopDiag)
    : _client!;
  return client.fetchAirforceModels();
}

export async function fetchPollinationsModels(context?: vscode.ExtensionContext, diagnostics?: DiagnosticsLogger): Promise<RemoteModel[]> {
  const client = context
    ? await getG4fClient(context, diagnostics ?? noopDiag)
    : _client!;
  return client.fetchPollinationsModels();
}

export async function getLocalProviders(context?: vscode.ExtensionContext, diagnostics?: DiagnosticsLogger): Promise<LocalProvider[]> {
 const client = context
   ? await getG4fClient(context, diagnostics ?? noopDiag)
   : _client!;
 return client.fetchLocalProvidersList();
}

export async function getLocalProviderModels(context?: vscode.ExtensionContext, diagnostics?: DiagnosticsLogger): Promise<Record<string, string[]>> {
 const client = context
   ? await getG4fClient(context, diagnostics ?? noopDiag)
   : _client!;
 return client.fetchLocalProviderModels();
}

/** Fetch providers.json from g4f.dev and return a map of serverId -> ProviderInfo */
export async function fetchProvidersJson(diagnostics?: DiagnosticsLogger): Promise<Map<string, ProviderInfo>> {
  const list = _client
    ? await _client.fetchProvidersJson()
    : await fetchProvidersJsonDirect(diagnostics ?? noopDiag);
  const map = new Map<string, ProviderInfo>();
  for (const p of list) {
    if (p.serverId) map.set(p.serverId, p);
  }
  return map;
}

/** Direct fetch without requiring a G4fClient instance */
async function fetchProvidersJsonDirect(diagnostics: DiagnosticsLogger): Promise<ProviderInfo[]> {
  const url = 'https://g4f.dev/dist/js/providers.json';
  diagnostics.info(`[client] fetching providers.json from ${url}`);
  try {
    const response = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
    const data = await response.json() as { providers?: Record<string, { label?: string; tags?: string; id?: string; provider?: string }> };
    const result: ProviderInfo[] = [];
    for (const [name, info] of Object.entries(data.providers ?? {})) {
      result.push({ name, label: info.label ?? name, tags: info.tags ?? '', serverId: info.id });
    }
    diagnostics.info(`[client] fetched ${result.length} provider entries from providers.json`);
    return result;
  } catch (error) {
    diagnostics.warn(`[client] failed to fetch providers.json: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

export async function testConnection(client: G4fClient, timeoutMs = 5000): Promise<boolean> {
 return client.testLocalConnection(timeoutMs);
}

/** Fetch remaining quota for a provider (standalone helper). */
export async function fetchUsage(client: G4fClient, provider: AuthProviderId = 'g4f-space'): Promise<UsageInfo | undefined> {
  return client.fetchUsage(provider);
}

/** Fetch account balance for a provider (standalone helper). */
export async function fetchBalance(client: G4fClient, provider: AuthProviderId = 'pollinations'): Promise<BalanceInfo | undefined> {
  return client.fetchBalance(provider);
}

// ---------------------------------------------------------------------------
// G4fClient
// ---------------------------------------------------------------------------

export class G4fClient {
  private context: vscode.ExtensionContext;
  private diagnostics: DiagnosticsLogger;
  private oauthService?: OAuthService;
  private cachedModels: RemoteModel[] | undefined;
  private cacheTimestamp = 0;
  private readonly CACHE_TTL = 60_000; // 1 minute

  constructor(options: G4fClientOptions) {
    this.context = options.context;
    this.diagnostics = options.diagnostics;
    this.oauthService = options.oauthService;
  }

  get baseUrl(): string {
    return getSetting<string>('apiBaseUrl', 'https://g4f.space');
  }

  get localBaseUrl(): string {
    return getSetting<string>('localBaseUrl', 'http://localhost:8080');
  }

  private localAvailableCache: boolean | undefined;
  private localCheckTimestamp = 0;
  private readonly LOCAL_CHECK_TTL = 30_000; // 30 seconds

  /** Check if the local g4f server is available (cached for LOCAL_CHECK_TTL). */
  async isLocalAvailable(): Promise<boolean> {
    const now = Date.now();
    if (this.localAvailableCache !== undefined && now - this.localCheckTimestamp < this.LOCAL_CHECK_TTL) {
      return this.localAvailableCache;
    }
    this.localAvailableCache = await this.testLocalConnection();
    this.localCheckTimestamp = now;
    this.diagnostics.info(`[client] local available: ${this.localAvailableCache}`);
    return this.localAvailableCache;
  }

  /** Effective base URL for remote API calls.
   *  When the local g4f server is available, routes through
   *  `{localBaseUrl}/api/{apiBaseUrl}` so the local server acts as a proxy. */
  async getEffectiveBaseUrl(): Promise<string> {
    if (await this.isLocalAvailable()) {
      return `${this.localBaseUrl}/api/${this.baseUrl}`;
    }
    return this.baseUrl;
  }

  /** Get auth headers for a given provider */
  async getAuthHeaders(provider: AuthProviderId = 'g4f-space'): Promise<Record<string, string>> {
    if (this.oauthService) {
      const header = await this.oauthService.getAuthHeader(provider);
      return header ? { Authorization: header } : {};
    }
    // Fallback: use low-level API
    const config = getAuthProvider(this.context, provider);
    const token = await getValidAccessToken(this.context, config, this.diagnostics);
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  /** Fetch models from g4f.space/v1/models */
  async fetchRemoteModels(): Promise<RemoteModel[]> {
    const now = Date.now();
    if (this.cachedModels && now - this.cacheTimestamp < this.CACHE_TTL) {
      return this.cachedModels;
    }

    try {
      const headers = await this.getAuthHeaders('g4f-space');
      headers['Accept'] = 'application/json';

      const url = `${this.baseUrl}/v1/models`;
      this.diagnostics.info(`[client] fetching remote models from ${url}`);

      const response = await fetch(url, { headers });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }

      const data = (await response.json()) as G4fModelList;
      this.cachedModels = data.data ?? [];
      this.cacheTimestamp = now;
      this.diagnostics.info(`[client] fetched ${this.cachedModels.length} remote models`);
      return this.cachedModels;
    } catch (error) {
      this.diagnostics.warn(`[client] failed to fetch remote models: ${error instanceof Error ? error.message : String(error)}`);
      return this.cachedModels ?? [];
    }
  }

  private cachedAirforceModels: RemoteModel[] | undefined;
  private airforceCacheTimestamp = 0;

  /** Fetch models from api.airforce/v1/models */
  async fetchAirforceModels(): Promise<RemoteModel[]> {
    const now = Date.now();
    if (this.cachedAirforceModels && now - this.airforceCacheTimestamp < this.CACHE_TTL) {
      return this.cachedAirforceModels;
    }

    try {
      const headers = await this.getAuthHeaders('airforce');
      headers['Accept'] = 'application/json';

      const url = 'https://api.airforce/v1/models';
      this.diagnostics.info(`[client] fetching airforce models from ${url}`);

      const response = await fetch(url, { headers });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }

      const data = (await response.json()) as G4fModelList;
      this.cachedAirforceModels = (data.data ?? []).map((m) => ({
        ...m,
        owned_by: m.owned_by ?? 'api.airforce',
      }));
      this.airforceCacheTimestamp = now;
      this.diagnostics.info(`[client] fetched ${this.cachedAirforceModels.length} airforce models`);
      return this.cachedAirforceModels;
    } catch (error) {
      this.diagnostics.warn(`[client] failed to fetch airforce models: ${error instanceof Error ? error.message : String(error)}`);
      return this.cachedAirforceModels ?? [];
    }
  }

  private cachedPollinationsModels: RemoteModel[] | undefined;
  private pollinationsCacheTimestamp = 0;

  /** Fetch models from gen.pollinations.ai/v1/models */
  async fetchPollinationsModels(): Promise<RemoteModel[]> {
    const now = Date.now();
    if (this.cachedPollinationsModels && now - this.pollinationsCacheTimestamp < this.CACHE_TTL) {
      return this.cachedPollinationsModels;
    }

    try {
      const headers = await this.getAuthHeaders('pollinations');
      headers['Accept'] = 'application/json';

      const url = 'https://gen.pollinations.ai/v1/models';
      this.diagnostics.info(`[client] fetching pollinations models from ${url}`);

      const response = await fetch(url, { headers });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }

      const data = (await response.json()) as G4fModelList;
      this.cachedPollinationsModels = (data.data ?? []).map((m) => ({
        ...m,
        owned_by: m.owned_by ?? 'pollinations',
      }));
      this.pollinationsCacheTimestamp = now;
      this.diagnostics.info(`[client] fetched ${this.cachedPollinationsModels.length} pollinations models`);
      return this.cachedPollinationsModels;
    } catch (error) {
      this.diagnostics.warn(`[client] failed to fetch pollinations models: ${error instanceof Error ? error.message : String(error)}`);
      return this.cachedPollinationsModels ?? [];
    }
  }

  private cachedProviders: ProviderInfo[] | undefined;
  private providerCacheTimestamp = 0;

  /** Fetch providers.json from g4f.dev and build a lookup list.
   *  Each entry maps a server-id to a provider name, label, and tags. */
  async fetchProvidersJson(): Promise<ProviderInfo[]> {
    const now = Date.now();
    if (this.cachedProviders && now - this.providerCacheTimestamp < this.CACHE_TTL) {
      return this.cachedProviders;
    }

    try {
      const url = 'https://g4f.dev/dist/js/providers.json';
      this.diagnostics.info(`[client] fetching providers.json from ${url}`);

      const response = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }

      const data = (await response.json()) as {
        providers?: Record<string, { id?: string; label?: string; tags?: string; provider?: string }>;
      };

      const result: ProviderInfo[] = [];
      const providers = data.providers ?? {};
      for (const [name, info] of Object.entries(providers)) {
        result.push({
          name,
          label: info.label ?? name,
          tags: info.tags ?? '',
          serverId: info.id,
        });
      }

      this.cachedProviders = result;
      this.providerCacheTimestamp = now;
      this.diagnostics.info(`[client] fetched ${result.length} provider entries from providers.json`);
      return result;
    } catch (error) {
      this.diagnostics.warn(`[client] failed to fetch providers.json: ${error instanceof Error ? error.message : String(error)}`);
      return this.cachedProviders ?? [];
    }
  }

  /** Fetch models from local g4f API server */
  async fetchLocalModels(): Promise<RemoteModel[]> {
    try {
      const url = `${this.localBaseUrl}/v1/models`;
      this.diagnostics.info(`[client] fetching local models from ${url}`);

      const response = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }

      const data = (await response.json()) as G4fModelList;
      const models = data.data ?? [];
      this.diagnostics.info(`[client] fetched ${models.length} local models`);
      return models;
    } catch (error) {
      this.diagnostics.warn(`[client] failed to fetch local models: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  /** Fetch providers from local g4f API server */
  async fetchLocalProviders(): Promise<string[]> {
    try {
      const url = `${this.localBaseUrl}/v1/providers`;
      this.diagnostics.info(`[client] fetching local providers from ${url}`);

      const response = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }

      const data = (await response.json()) as string[] | { providers: string[] };
      const providers = Array.isArray(data) ? data : (data.providers ?? []);
      this.diagnostics.info(`[client] fetched ${providers.length} local providers`);
      return providers;
    } catch (error) {
      this.diagnostics.warn(`[client] failed to fetch local providers: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  /** Fetch local providers as LocalProvider[] (for sidebar) */
  async fetchLocalProvidersList(): Promise<LocalProvider[]> {
    const names = await this.fetchLocalProviders();
    return names.map(name => ({ name }));
  }

  /** Fetch models grouped by provider from local g4f API server.
   *  Endpoint: /backend-api/v2/models
   *  Returns a map of provider name -> model id[] */
  async fetchLocalModelsByProvider(): Promise<Record<string, string[]>> {
    try {
      const url = `${this.localBaseUrl}/backend-api/v2/models`;
      this.diagnostics.info(`[client] fetching local models by provider from ${url}`);

      const response = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }

      const data = (await response.json()) as Record<string, string[]>;
      const providerCount = Object.keys(data).length;
      let modelCount = 0;
      for (const models of Object.values(data)) {
        modelCount += Array.isArray(models) ? models.length : 0;
      }
      this.diagnostics.info(`[client] fetched ${modelCount} local models across ${providerCount} providers`);
      return data;
    } catch (error) {
      this.diagnostics.warn(`[client] failed to fetch local models by provider: ${error instanceof Error ? error.message : String(error)}`);
      return {};
    }
  }

  /** Fetch provider->models map from local g4f API (/backend-api/v2/models).
   * Returns an object like { "Anthropic": ["claude-...", ...], ... } */
  async fetchLocalProviderModels(): Promise<Record<string, string[]>> {
    try {
      const url = `${this.localBaseUrl}/backend-api/v2/models`;
      this.diagnostics.info(`[client] fetching local provider models from ${url}`);

      const response = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }

      const data = (await response.json()) as Record<string, string[]>;
      const providerCount = Object.keys(data).length;
      const modelCount = Object.values(data).reduce((sum, arr) => sum + (arr?.length ?? 0), 0);
      this.diagnostics.info(`[client] fetched ${providerCount} local providers, ${modelCount} models`);
      return data;
    } catch (error) {
      this.diagnostics.warn(`[client] failed to fetch local provider models: ${error instanceof Error ? error.message : String(error)}`);
      return {};
    }
  }

  /** Test connection to local g4f server */
  async testLocalConnection(timeoutMs = 5000): Promise<boolean> {
    try {
      const url = `${this.localBaseUrl}/v1/models`;
      const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      return response.ok;
    } catch {
      return false;
    }
  }

  /** Test connection to remote g4f.space (or local proxy when available) */
  async testRemoteConnection(): Promise<boolean> {
    try {
      const url = `${this.baseUrl}/v1/models`;
      const headers = await this.getAuthHeaders('g4f-space');
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
      return response.ok;
    } catch {
      return false;
    }
  }

  /** Clear model cache */
  clearCache(): void {
    this.cachedModels = undefined;
    this.cacheTimestamp = 0;
  }

  /** Chat completions via OpenAI-compatible endpoint (object-style API) */
  async *chatCompletion(params: {
    model: string;
    messages: Array<{ role: string; content: string }>;
    stream?: boolean;
    temperature?: number;
    max_tokens?: number;
    useLocal?: boolean;
  }): AsyncGenerator<{ content?: string; reasoning?: string; done?: boolean; choices?: Array<{ delta?: { content?: string; reasoning?: string }; finish_reason?: string }> }> {
    const { model, messages, stream = true, temperature, max_tokens, useLocal = false } = params;
    const base = useLocal ? this.localBaseUrl : await this.getEffectiveBaseUrl();
    const url = `${base}/v1/chat/completions`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };

    if (!useLocal) {
      // Try all authenticated providers and use the first available token as API key
      const providerIds: AuthProviderId[] = ['g4f-space', 'pollinations', 'airforce'];
      for (const providerId of providerIds) {
        const authHeaders = await this.getAuthHeaders(providerId);
        if (authHeaders.Authorization) {
          Object.assign(headers, authHeaders);
          this.diagnostics.info(`[client] using auth token from ${providerId} as API key`);
          break;
        }
      }
    }

    const body = JSON.stringify({
      model,
      messages,
      stream,
      temperature,
      max_tokens,
    });

    this.diagnostics.info(`[client] chat completion: model=${model}, url=${url}, local=${useLocal}`);

    const response = await fetch(url, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(120_000),
    });

    if (!response.ok) {
      this.captureUserTierHeaders(response.headers);
      const text = await response.text().catch(() => '');
      throw new Error(`Chat completion failed: HTTP ${response.status} ${response.statusText} ${text}`);
    }

    if (!stream) {
      const data = (await response.json()) as { choices?: Array<{ message?: { content?: string } }>; usage?: { total_tokens?: number; cache?: string } };
      this.captureUserTierHeaders(response.headers, data.usage);
      const choice = data.choices?.[0];
      yield {
        content: choice?.message?.content ?? '',
        done: true,
      };
      return;
    }

    // Parse SSE stream
    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error('No response body for streaming');
    }

    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data: ')) continue;

        const data = trimmed.slice(6);
        if (data === '[DONE]') {
          yield { done: true };
          return;
        }

        try {
          const parsed = JSON.parse(data);
          const choice = parsed.choices?.[0];
          if (choice?.delta?.content) {
            yield { content: choice.delta.content };
          }
          if (choice?.delta?.reasoning) {
            yield { reasoning: choice.delta.reasoning };
          }
          if (choice?.finish_reason) {
            yield { done: true };
            return;
          }
        } catch {
          // Skip malformed chunks
        }
      }
    }
  }

  /** Streaming chat completions returning raw SSE chunks (for extension.ts) */
  async *chatCompletionStream(params: {
    model: string;
    messages: Array<{ role: string; content: string }>;
    stream?: boolean;
    useLocal?: boolean;
  }): AsyncGenerator<{ choices?: Array<{ delta?: { content?: string } }> }> {
    yield* this.chatCompletion(params) as AsyncGenerator<{ choices?: Array<{ delta?: { content?: string } }> }>;
  }

  // -------------------------------------------------------------------------
  // Account info: quota & balance (from response headers)
  // -------------------------------------------------------------------------

  /** Cached usage info captured from x-ratelimit-* response headers */
  private cachedUsage: UsageInfo | undefined;

  /** Capture user tier / rate-limit info from response headers.
   *  Called after every chat completion response. */
  private captureUserTierHeaders(headers: Headers, usage?: { total_tokens?: number; cache?: string }): void {
    const limitRequests = headers.get('x-ratelimit-limit-requests');
    const limitTokens = headers.get('x-ratelimit-limit-tokens');
    if (!limitRequests && !limitTokens) return;

    const isCached = (usage?.cache || headers.get('x-cache')) === 'HIT';
    const userTier = headers.get('x-user-tier');
    const modelFactor = parseFloat(headers.get('x-ratelimit-model-factor') || '1');
    const remainingRequests = parseInt(headers.get('x-ratelimit-remaining-requests') || '1', 10) - (usage ? 1 : 0);
    let totalTokens = usage?.total_tokens || parseInt(headers.get('x-usage-total-tokens') || '0', 10);
    let remainingTokens = parseInt(headers.get('x-ratelimit-remaining-tokens') || '0', 10);
    if (!isCached && totalTokens > 0) {
      remainingTokens -= totalTokens * modelFactor;
    }

    if (userTier || remainingRequests || remainingTokens || limitRequests || limitTokens) {
      this.cachedUsage = {
        tier: userTier ?? undefined,
        remainingRequests,
        remainingTokens,
        limitRequests: limitRequests ? parseInt(limitRequests, 10) : undefined,
        limitTokens: limitTokens ? parseInt(limitTokens, 10) : undefined,
      };
      this.diagnostics.info(`[client] usage headers captured: ${JSON.stringify(this.cachedUsage)}`);
    }
  }

  /** Return cached usage info (captured from chat completion response headers).
   *  The `provider` argument is accepted for API compatibility but ignored —
   *  usage info comes from the most recent chat completion response regardless
   *  of which provider was used. */
  async fetchUsage(_provider: AuthProviderId = 'g4f-space'): Promise<UsageInfo | undefined> {
    return this.cachedUsage;
  }

  /** Fetch account balance from g4f.space/api/pollinations/account/balance.
   *  Requires an authenticated session (pollinations OAuth). */
  async fetchBalance(provider: AuthProviderId = 'pollinations'): Promise<BalanceInfo | undefined> {
    try {
      const headers = await this.getAuthHeaders(provider);
      headers['Accept'] = 'application/json';

      const url = 'https://g4f.space/api/pollinations/account/balance';
      this.diagnostics.info(`[client] fetching balance from ${url}`);

      const response = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      const data = (await response.json()) as BalanceInfo;
      this.diagnostics.info(`[client] balance: ${JSON.stringify(data)}`);
      return data;
    } catch (error) {
      this.diagnostics.warn(`[client] failed to fetch balance: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }
}

// ---------------------------------------------------------------------------
// Account info types
// ---------------------------------------------------------------------------

/** Usage / quota info captured from x-ratelimit-* response headers */
export interface UsageInfo {
  /** User tier from x-user-tier header */
  tier?: string;
  /** Remaining requests (x-ratelimit-remaining-requests, adjusted) */
  remainingRequests?: number;
  /** Remaining tokens (x-ratelimit-remaining-tokens, adjusted by model factor) */
  remainingTokens?: number;
  /** Request limit (x-ratelimit-limit-requests) */
  limitRequests?: number;
  /** Token limit (x-ratelimit-limit-tokens) */
  limitTokens?: number;
}

/** Balance response from g4f.space/api/pollinations/account/balance */
export interface BalanceInfo {
  /** Account balance */
  balance?: number;
  /** Currency or unit */
  currency?: string;
  /** Raw response passthrough */
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// No-op diagnostics for standalone fetch helpers
// ---------------------------------------------------------------------------

const noopDiag: DiagnosticsLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  exception: () => {},
};