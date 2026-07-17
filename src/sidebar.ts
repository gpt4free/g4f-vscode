import * as vscode from 'vscode';
import type { DiagnosticsLogger } from './diagnostics.js';
import type { G4fChatModelProvider } from './provider.js';
import { getSetting } from './settings.js';
import { fetchRemoteModels, fetchAirforceModels, fetchPollinationsModels, getLocalProviders, getLocalProviderModels, fetchProvidersJson, type RemoteModel, type LocalProvider, type ProviderInfo } from './client.js';
import type { OAuthService } from './oauth.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ModelNodeType = 'remote' | 'local' | 'provider' | 'loading' | 'error';

export class ModelTreeItem extends vscode.TreeItem {
  constructor(
    public readonly modelId: string,
    label: string,
    public readonly type: ModelNodeType,
    collapsible: vscode.TreeItemCollapsibleState = vscode.TreeItemCollapsibleState.None,
    public readonly children: ModelTreeItem[] = [],
    description?: string
  ) {
    super(label, collapsible);
    this.description = description;
    this.contextValue = type;
    if (type === 'remote' || type === 'local') {
      this.iconPath = new vscode.ThemeIcon('sparkle');
    } else if (type === 'provider') {
      this.iconPath = new vscode.ThemeIcon('server');
    } else if (type === 'loading') {
      this.iconPath = new vscode.ThemeIcon('loading~spin');
    } else if (type === 'error') {
      this.iconPath = new vscode.ThemeIcon('error');
    }
  }
}

// ---------------------------------------------------------------------------
// Remote Models Provider (g4f.space/v1)
// ---------------------------------------------------------------------------

export class RemoteModelsProvider implements vscode.TreeDataProvider<ModelTreeItem> {
  private _onDidChange = new vscode.EventEmitter<ModelTreeItem | undefined>();
  readonly onDidChangeTreeData = this._onDidChange.event;

  private items: ModelTreeItem[] = [];
  private loaded = false;
  private selectedSet: Set<string> = new Set();

  constructor(private diagnostics?: DiagnosticsLogger) {}

  /** Update the selected-set from settings and re-render */
  refreshSelection(): void {
    const selected = getSetting<string[]>('selectedModels', []);
    this.selectedSet = new Set(selected);
    this._onDidChange.fire(undefined);
  }

  refresh(): void {
    this.loaded = false;
    this._onDidChange.fire(undefined);
    void this.load();
  }

  private async load(): Promise<void> {
    try {
      this.items = [new ModelTreeItem('', 'Loading…', 'loading')];
      this._onDidChange.fire(undefined);

      // Load current selection
      const selected = getSetting<string[]>('selectedModels', []);
      this.selectedSet = new Set(selected);

      const [remoteModels, airforceModels, pollinationsModels] = await Promise.all([fetchRemoteModels(), fetchAirforceModels(), fetchPollinationsModels()]);
      this.diagnostics?.info(`[sidebar] fetched ${remoteModels.length} remote models from g4f.space`);

      // Group by provider name (looked up via server ID), fall back to owned_by
      const groups = new Map<string, { label: string; tags: string; models: RemoteModel[] }>();

      // Fetch provider metadata from providers.json
      const providerMap = await fetchProvidersJson(this.diagnostics);

      this.diagnostics?.info(`[sidebar] fetched ${providerMap.size} provider entries from providers.json`);

      for (const info of providerMap.values()) {
        if (!groups.has(info.name)) {
          groups.set(info.name, { label: info.label, tags: info.tags, models: [] });
        }
      }

      const airforceGroup = groups.get('airforce') ?? { label: 'airforce', tags: '', models: [] };
      for (const m of airforceModels) {
        airforceGroup.models.push(m);
      }

      const pollinationsGroup = groups.get('pollinations') ?? { label: 'pollinations', tags: '', models: [] };
      for (const m of pollinationsModels) {
        pollinationsGroup.models.push(m);
      }

      for (const m of remoteModels) {
        const provider = m.server ? providerMap.get(m.server) : undefined;
        const key = provider?.name ?? m.owned_by ?? 'default';
        const label = provider?.label ?? m.owned_by ?? key;
        const tags = provider?.tags ?? '';
        if (!groups.has(key)) groups.set(key, { label, tags, models: [] });
        groups.get(key)!.models.push(m);
      }

      // Sort groups alphabetically by label
      // const sortedEntries = Array.from(groups.entries()).sort((a, b) =>
      //   a[1].label.localeCompare(b[1].label)
      // );

      this.items = Array.from(groups.entries()).map(([key, { label, tags, models: ms }]) => {
        const children = ms.map(m => {
          const item = new ModelTreeItem(m.id, m.model || m.id, 'remote', vscode.TreeItemCollapsibleState.None, undefined);
          if (this.selectedSet.has(m.id)) {
            item.iconPath = new vscode.ThemeIcon('check');
            item.description = '✓ selected';
          } else {
            item.iconPath = new vscode.ThemeIcon('sparkle');
          }
          return item;
        });
        const groupLabel = tags ? `${label} ${tags}` : label;
        return new ModelTreeItem(
          key,
          groupLabel,
          'provider',
          vscode.TreeItemCollapsibleState.Collapsed,
          children,
          `${ms.length} models`
        );
      });
      this.loaded = true;
      this._onDidChange.fire(undefined);
    } catch (err) {
      this.diagnostics?.error(`[sidebar] failed to fetch remote models: ${err}`);
      this.items = [
        new ModelTreeItem('', 'Failed to load models', 'error'),
      ];
      this._onDidChange.fire(undefined);
    }
  }

  getTreeItem(element: ModelTreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: ModelTreeItem): vscode.ProviderResult<ModelTreeItem[]> {
    if (!element) {
      if (!this.loaded) void this.load();
      return this.items;
    }
    return element.children;
  }
}

// ---------------------------------------------------------------------------
// Local Models Provider (local g4f API server)
// ---------------------------------------------------------------------------

export class LocalModelsProvider implements vscode.TreeDataProvider<ModelTreeItem> {
  private _onDidChange = new vscode.EventEmitter<ModelTreeItem | undefined>();
  readonly onDidChangeTreeData = this._onDidChange.event;

  private items: ModelTreeItem[] = [];
  private loaded = false;

  constructor(private diagnostics?: DiagnosticsLogger) {}

  refresh(): void {
    this.loaded = false;
    this._onDidChange.fire(undefined);
    void this.load();
  }

  private async load(): Promise<void> {
    try {
      this.items = [new ModelTreeItem('', 'Loading…', 'loading')];
      this._onDidChange.fire(undefined);

      const providerModels = await getLocalProviderModels();
      const providerNames = Object.keys(providerModels);
      this.diagnostics?.info(`[sidebar] fetched ${providerNames.length} local providers with models`);

      if (providerNames.length === 0) {
        this.items = [
          new ModelTreeItem('', 'No local server (start with: python -m g4f --port 8080)', 'error'),
        ];
        this.loaded = true;
        this._onDidChange.fire(undefined);
        return;
      }

      this.items = providerNames
        .sort((a, b) => a.localeCompare(b))
        .map(name => {
          const models = (providerModels[name] ?? []).sort((a, b) => a.localeCompare(b));
          const children = models.map(
            m => new ModelTreeItem(`${name}:${m}`, m, 'local', vscode.TreeItemCollapsibleState.None, [])
          );
          return new ModelTreeItem(
            name,
            name,
            'provider',
            vscode.TreeItemCollapsibleState.Collapsed,
            children,
            `${models.length} model${models.length === 1 ? '' : 's'}`
          );
        });
      this.loaded = true;
      this._onDidChange.fire(undefined);
    } catch (err) {
      this.diagnostics?.warn(`[sidebar] local providers unavailable: ${err}`);
      this.items = [
        new ModelTreeItem('', 'No local server (start with: python -m g4f --port 8080)', 'error'),
      ];
      this._onDidChange.fire(undefined);
    }
  }

  getTreeItem(element: ModelTreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: ModelTreeItem): vscode.ProviderResult<ModelTreeItem[]> {
    if (!element) {
      if (!this.loaded) void this.load();
      return this.items;
    }
    return element.children;
  }
}

// ---------------------------------------------------------------------------
// OAuth Status Provider
// ---------------------------------------------------------------------------

export class OAuthStatusProvider implements vscode.TreeDataProvider<ModelTreeItem> {
  private _onDidChange = new vscode.EventEmitter<ModelTreeItem | undefined>();
  readonly onDidChangeTreeData = this._onDidChange.event;

  private items: ModelTreeItem[] = [];
  private oauthService?: OAuthService;

  constructor(
    private context: vscode.ExtensionContext,
    diagnostics?: DiagnosticsLogger
  ) {
    this.diagnostics = diagnostics;
  }

  /** Set the OAuth service (after async setup) and trigger a refresh. */
  setOAuthService(oauthService: OAuthService): void {
    this.oauthService = oauthService;
    void this.refresh();
  }

  async refresh(): Promise<void> {
    const { getOAuthProviders, getStoredToken } = await import('./oauth.js');
    const providers = getOAuthProviders();

    this.items = await Promise.all(
      providers.map(async p => {
        const token = await getStoredToken(this.context, p.id);
        let status = token ? '✓ Authenticated' : 'Not connected';

        // If authenticated, fetch provider-specific account info:
        //   pollinations → balance
        //   g4f-space    → remaining requests/tokens
        if (token) {
          try {
            const { getG4fClient } = await import('./client.js');
            const client = this.oauthService
              ? await getG4fClient(this.context, this.oauthService, this.diagnostics)
              : await getG4fClient(this.context, this.diagnostics ?? {
                  info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, exception: () => {},
                });
            const parts: string[] = [];
            if (p.id === 'pollinations') {
              const balance = await client.fetchBalance(p.id).catch((e: unknown) => {
                this.diagnostics?.warn(`[sidebar] fetchBalance failed: ${e instanceof Error ? e.message : String(e)}`);
                return undefined;
              });
              if (balance?.balance !== undefined) parts.push(`Pollen: ${balance.balance}`);
            } else {
              const usage = await client.fetchUsage(p.id).catch((e: unknown) => {
                this.diagnostics?.warn(`[sidebar] fetchUsage failed: ${e instanceof Error ? e.message : String(e)}`);
                return undefined;
              });
              if (usage) {
                if (usage.tier) parts.push(`tier: ${usage.tier}`);
                if (usage.remainingRequests !== undefined) parts.push(`req: ${usage.remainingRequests}`);
                if (usage.remainingTokens !== undefined) parts.push(`tok: ${usage.remainingTokens}`);
                if (usage.limitRequests !== undefined) parts.push(`limit req: ${usage.limitRequests}`);
                if (usage.limitTokens !== undefined) parts.push(`limit tok: ${usage.limitTokens}`);
              }
            }
            if (parts.length > 0) status = `✓ ${parts.join(' · ')}`;
          } catch (e) {
            this.diagnostics?.warn(`[sidebar] account info failed: ${e instanceof Error ? e.message : String(e)}`);
          }
        }

        return new ModelTreeItem(p.id, p.label, token ? 'local' : 'error', vscode.TreeItemCollapsibleState.None, [], status);
      })
    );
    this._onDidChange.fire(undefined);
  }

  getTreeItem(element: ModelTreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: ModelTreeItem): vscode.ProviderResult<ModelTreeItem[]> {
    if (!element) return this.items;
    return [];
  }
}

// ---------------------------------------------------------------------------
// Eager registration (call BEFORE any await in activate())
// ---------------------------------------------------------------------------

export interface SidebarProviders {
  remote: RemoteModelsProvider;
  local: LocalModelsProvider;
  oauth: OAuthStatusProvider;
}

export function registerSidebarProviders(
  context: vscode.ExtensionContext,
  diagnostics?: DiagnosticsLogger
): SidebarProviders {
  const remote = new RemoteModelsProvider(diagnostics);
  const local = new LocalModelsProvider(diagnostics);
  const oauth = new OAuthStatusProvider(context, diagnostics);

  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('g4f-remote-models', remote),
    vscode.window.registerTreeDataProvider('g4f-local-models', local),
    vscode.window.registerTreeDataProvider('g4f-oauth-status', oauth)
  );

  return { remote, local, oauth };
}

// ---------------------------------------------------------------------------
// Full sidebar setup with commands (call after async setup)
// ---------------------------------------------------------------------------

export function registerSidebar(
  context: vscode.ExtensionContext,
  providers: SidebarProviders,
  diagnostics?: DiagnosticsLogger,
  lmProvider?: G4fChatModelProvider
): void {
  async function toggleModelSelection(modelId: string, label: string): Promise<void> {
    const selected = getSetting<string[]>('selectedModels', []);
    const set = new Set(selected);
    if (set.has(modelId)) {
      set.delete(modelId);
      void vscode.window.showInformationMessage(`Removed "${label}" from Copilot models.`);
    } else {
      set.add(modelId);
      void vscode.window.showInformationMessage(`Added "${label}" to Copilot models.`);
    }
    const ids = Array.from(set);
    await vscode.workspace.getConfiguration('g4f').update('selectedModels', ids, vscode.ConfigurationTarget.Global);
    diagnostics?.info(`[sidebar] selectedModels updated: ${ids.length} models`);
    // Refresh sidebar to show checkmarks
    providers.remote.refreshSelection();
    // Re-apply the filter on the LM provider so the Copilot model dropdown
    // updates instantly (no network re-fetch needed).
    lmProvider?.reapplyFilter();
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('g4f.signInWithProvider', async (item?: ModelTreeItem) => {
      const { initiateOAuthFlow } = await import('./oauth.js');
      const providerId = item?.modelId || 'g4f-space';
      try {
        await initiateOAuthFlow(context, providerId, diagnostics);
        await providers.oauth.refresh();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`OAuth sign-in failed: ${msg}`);
      }
    }),
    vscode.commands.registerCommand('g4f.signOutProvider', async (item?: ModelTreeItem) => {
      const { clearStoredToken } = await import('./oauth.js');
      const providerId = item?.modelId || 'g4f-space';
      await clearStoredToken(context, providerId);
      await providers.oauth.refresh();
      diagnostics?.info(`[oauth] signed out from ${providerId}`);
    }),
    vscode.commands.registerCommand('g4f.selectModel', async (item?: ModelTreeItem) => {
      if (!item || !item.modelId) return;
      await toggleModelSelection(item.modelId, item.label as string);
    })
  );
}