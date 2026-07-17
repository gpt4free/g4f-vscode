import * as vscode from 'vscode';
import type { DiagnosticsLogger } from './diagnostics.js';
import type { G4fClient, G4fModelInfo } from './client.js';
import type { OAuthService } from './oauth.js';
import { getSetting } from './settings.js';

export const LANGUAGE_MODEL_VENDOR = 'g4f';

interface ModelCapabilityCache {
  [modelId: string]: {
    tools?: boolean;
    vision?: boolean;
    thinking?: boolean;
  };
}

export class G4fChatModelProvider implements vscode.LanguageModelChatProvider {
  private context: vscode.ExtensionContext;
  private diagnostics: DiagnosticsLogger;
  private client: G4fClient | undefined;
  private oauthService: OAuthService | undefined;
  private capabilityCache: ModelCapabilityCache = {};
  private models: G4fModelInfo[] = [];
  private allFetchedModels: G4fModelInfo[] = [];
  private loadingPromise: Promise<void> | undefined;
  private onModelsChangedEmitter = new vscode.EventEmitter<void>();
  readonly onModelsChanged = this.onModelsChangedEmitter.event;

  /** VS Code watches this to know when the model list changes (e.g. after async load). */
  readonly onDidChangeLanguageModelChatInformation = this.onModelsChangedEmitter.event;

  constructor(
    context: vscode.ExtensionContext,
    diagnostics: DiagnosticsLogger,
    client?: G4fClient,
    oauthService?: OAuthService,
  ) {
    this.context = context;
    this.diagnostics = diagnostics;
    this.client = client;
    this.oauthService = oauthService;
  }

  updateModels(models: G4fModelInfo[]): void {
    this.models = models;
    this.onModelsChangedEmitter.fire();
  }

  /** Get all fetched models (for the picker dialog) */
  getAllFetchedModels(): G4fModelInfo[] {
    return this.allFetchedModels;
  }

  refreshModels(): void {
    this.diagnostics.info('[provider] model refresh triggered');
    void this.loadModels();
  }

  /** Re-apply the selectedModels filter without re-fetching from the network.
   * Use this when only the selection changed, so the Copilot model dropdown
   * updates instantly instead of waiting for a full network round-trip. */
  reapplyFilter(): void {
    this.diagnostics.info('[provider] re-applying model filter (no network fetch)');
    this.applySelectedFilter();
  }

  prefetchModels(): void {
    this.diagnostics.info('[provider] prefetching models');
    void this.loadModels();
  }

  /** Filter allFetchedModels by the selectedModels setting */
  private applySelectedFilter(): void {
    const selected = getSetting<string[]>('selectedModels', []);
    if (selected.length === 0) {
      // No selection = show all fetched models (matches setting description)
      this.diagnostics.info(`[provider] no models selected; showing all ${this.allFetchedModels.length} fetched models`);
      this.updateModels(this.allFetchedModels);
    } else {
      const selectedSet = new Set(selected);
      const filtered = this.allFetchedModels.filter((m) => selectedSet.has(m.id));
      this.diagnostics.info(`[provider] filtered to ${filtered.length} user-selected models`);
      this.updateModels(filtered);
    }
  }

  private async loadModels(): Promise<void> {
    // Guard against concurrent loadModels() calls — if one is already in
    // flight, await it instead of starting a second network fetch.
    if (this.loadingPromise) {
      this.diagnostics.info('[provider] loadModels already in progress; awaiting existing call');
      return this.loadingPromise;
    }

    this.loadingPromise = this.doLoadModels();
    try {
      await this.loadingPromise;
    } finally {
      this.loadingPromise = undefined;
    }
  }

  private async doLoadModels(): Promise<void> {
    try {
      let client = this.client;
      if (!client) {
        const { getG4fClient } = await import('./client.js');
        client = await getG4fClient(this.context, this.oauthService ?? this.diagnostics, this.diagnostics);
        this.client = client;
      }

      // Fetch remote models from g4f.space
      const remoteModels = await client.fetchRemoteModels();
      this.diagnostics.info(`[provider] loaded ${remoteModels.length} remote models`);

      // Fetch models directly from airforce and pollinations APIs
      const [airforceModels, pollinationsModels] = await Promise.all([
        client.fetchAirforceModels().catch((e) => {
          this.diagnostics.warn(`[provider] airforce models fetch failed: ${e instanceof Error ? e.message : String(e)}`);
          return [];
        }),
        client.fetchPollinationsModels().catch((e) => {
          this.diagnostics.warn(`[provider] pollinations models fetch failed: ${e instanceof Error ? e.message : String(e)}`);
          return [];
        }),
      ]);
      this.diagnostics.info(`[provider] loaded ${airforceModels.length} airforce models, ${pollinationsModels.length} pollinations models`);

      // Fetch local provider models from local g4f API server
      const localProviderModels = await client.fetchLocalProviderModels();
      const localProviderNames = Object.keys(localProviderModels);
      this.diagnostics.info(`[provider] loaded ${localProviderNames.length} local providers`);

      // Deduplicate by id (remote first, then airforce/pollinations, then local)
      const seen = new Set<string>();
      const deduped: G4fModelInfo[] = [];
      for (const m of remoteModels) {
        if (m.id && !seen.has(m.id)) {
          seen.add(m.id);
          deduped.push({
            id: m.id,
            label: m.model ?? m.id,
            owned_by: m.owned_by,
            model: m.model,
            server: m.server,
            requests: m.requests,
            local: false,
          });
        }
      }
      for (const m of airforceModels) {
        if (m.id && !seen.has(m.id)) {
          seen.add(m.id);
          deduped.push({
            id: m.id,
            label: m.id,
            owned_by: 'Airforce',
            model: m.id,
            local: false,
          });
        }
      }
      for (const m of pollinationsModels) {
        if (m.id && !seen.has(m.id)) {
          seen.add(m.id);
          deduped.push({
            id: m.id,
            label: m.id,
            owned_by: 'Pollinations',
            model: m.id,
            local: false,
          });
        }
      }
      for (const providerName of localProviderNames) {
        const models = localProviderModels[providerName] ?? [];
        for (const modelId of models) {
          const fullId = `${providerName}:${modelId}`;
          if (modelId && !seen.has(fullId)) {
            seen.add(fullId);
            deduped.push({
              id: fullId,
              label: modelId,
              owned_by: providerName,
              model: modelId,
              local: true,
            });
          }
        }
      }

      this.allFetchedModels = deduped;
      this.applySelectedFilter();
    } catch (err) {
      this.diagnostics.error(`[provider] failed to load models: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private detectCapabilities(modelId: string): { tools: boolean; vision: boolean; thinking: boolean } {
    const cached = this.capabilityCache[modelId];
    if (cached) {
      return {
        tools: cached.tools ?? false,
        vision: cached.vision ?? false,
        thinking: cached.thinking ?? false,
      };
    }

    const id = modelId.toLowerCase();
    const thinking = /think|reason|r1|qwq|cogito|phi\d+-reasoning|kimi/i.test(id);
    const vision = /vision|vl|image|multimodal|llava|phi-4-multimodal/i.test(id);
    const tools = !/guard|safety|translate|diffusion|audio|speech|embedding|rerank/i.test(id);

    this.capabilityCache[modelId] = { tools, vision, thinking };
    return { tools, vision, thinking };
  }

  async provideLanguageModelChatInformation(
    _options: vscode.PrepareLanguageModelChatModelOptions,
    _token: vscode.CancellationToken,
  ): Promise<vscode.LanguageModelChatInformation[]> {
    // Build a provider-name lookup from providers.json so we can show
    // the human-readable provider name (e.g. "Airforce", "Pollinations")
    // alongside the model name in the Copilot dropdown.
    let providerMap: Map<string, { label: string; name: string; tags: string }> | undefined;
    try {
      if (this.client) {
        const providers = await this.client.fetchProvidersJson();
        providerMap = new Map();
        for (const p of providers) {
          if (p.serverId) providerMap.set(p.serverId, { label: p.label, name: p.name, tags: p.tags });
        }
      }
    } catch {
      // ignore — fallback to owned_by
    }

    return this.models.map((m) => {
      const caps = this.detectCapabilities(m.id);

      // Resolve provider display name and tags from providers.json
      let providerLabel: string | undefined;
      let providerTags = '';
      if (m.server && providerMap?.has(m.server)) {
        const info = providerMap.get(m.server)!;
        providerLabel = info.label;
        providerTags = info.tags;
      }
      providerLabel = providerLabel || m.owned_by?.trim() || 'default';

      // Show "Tags Provider: Model" in the dropdown (tags are emoji/icons)
      const modelLabel = m.label?.trim() || m.id;
      const tagPrefix = providerTags ? `${providerTags} ` : '';
      const name = `${tagPrefix}${providerLabel}: ${modelLabel}`;

      return {
        id: m.id,
        name,
        vendor: LANGUAGE_MODEL_VENDOR,
        version: '1',
        family: providerLabel || m.owned_by?.trim() || 'default',
        maxInputTokens: 128_000,
        maxOutputTokens: 16_384,
        capabilities: {
          toolCalling: caps.tools,
          imageInput: caps.vision,
        },
      } as vscode.LanguageModelChatInformation;
    });
  }

  async provideLanguageModelChatResponse(
    model: vscode.LanguageModelChatInformation,
    history: readonly vscode.LanguageModelChatRequestMessage[],
    _options: vscode.ProvideLanguageModelChatResponseOptions,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    token: vscode.CancellationToken,
  ): Promise<void> {
    const modelId = model.id;
    if (!modelId) {
      throw new Error('No model specified for g4f chat request');
    }

    this.diagnostics.info(`[provider] chat request for model: ${modelId}`);

    const messages = history.map((msg) => {
      const role = msg.role === vscode.LanguageModelChatMessageRole.User ? 'user' : 'assistant';
      let content = '';
      for (const part of msg.content) {
        if (part instanceof vscode.LanguageModelTextPart) {
          content += part.value;
        }
      }
      return { role, content };
    });

    let client = this.client;
    if (!client) {
      const { getG4fClient } = await import('./client.js');
      client = await getG4fClient(this.context, this.oauthService ?? this.diagnostics, this.diagnostics);
    }

    // Check if this is a local model
    const modelInfo = this.allFetchedModels.find(m => m.id === modelId);
    const useLocal = modelInfo?.local ?? false;

    try {
      const stream = client.chatCompletionStream({
        model: modelId,
        messages,
        stream: true,
        useLocal,
      });

      for await (const chunk of stream) {
        if (token.isCancellationRequested) {
          return;
        }
        const text = chunk?.choices?.[0]?.delta?.content ?? '';
        if (text) {
          progress.report(new vscode.LanguageModelTextPart(text));
        }
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.diagnostics.error(`[provider] chat error: ${msg}`);
      throw error;
    }
  }

  async provideTokenCount(
    _model: vscode.LanguageModelChatInformation,
    text: string | vscode.LanguageModelChatRequestMessage,
    _token: vscode.CancellationToken,
  ): Promise<number> {
    if (typeof text === 'string') {
      return Math.ceil(text.length / 4);
    }
    let total = 0;
    for (const part of text.content) {
      if (part instanceof vscode.LanguageModelTextPart) {
        total += Math.ceil(part.value.length / 4);
      }
    }
    return total;
  }
}