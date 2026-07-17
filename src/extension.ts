import * as vscode from 'vscode';
import { createDiagnosticsLogger, getConfiguredLogLevel, type DiagnosticsLogger } from './diagnostics.js';
import { affectsSetting, getSetting, migrateLegacySettings } from './settings.js';
import { registerSidebar, registerSidebarProviders, type SidebarProviders } from './sidebar.js';
import { G4fChatModelProvider } from './provider.js';
import { getG4fClient, testConnection, type G4fClient } from './client.js';
import { OAuthService, getOAuthProviders, registerUriHandler } from './oauth.js';

export const LANGUAGE_MODEL_VENDOR = 'g4f';

export function deactivate(): void {
  // VS Code lifecycle hook — intentionally empty
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  // ─── Diagnostics ──────────────────────────────────────────────────────────
  const logOutputChannel =
    typeof vscode.window.createOutputChannel === 'function'
      ? vscode.window.createOutputChannel('G4F', { log: true })
      : undefined;

  const diagnostics: DiagnosticsLogger = logOutputChannel
    ? createDiagnosticsLogger(logOutputChannel, () => getConfiguredLogLevel())
    : {
        info: () => {},
        warn: () => {},
        error: () => {},
        debug: () => {},
        exception: () => {},
      };

  diagnostics.info('[g4f] activating extension...');

  // ─── Eager (sync) registrations ──────────────────────────────────────────
  // Register all tree data providers BEFORE any await so VS Code finds them
  // immediately when the sidebar is visible on startup.
  const sidebarProviders = registerSidebarProviders(context, diagnostics);

  // ─── Async setup ──────────────────────────────────────────────────────────
  await migrateLegacySettings(diagnostics);

  // Initialize OAuth service
  const oauthService = new OAuthService(context, diagnostics);

  // Register URI handler for OAuth callbacks (vscode://g4f.vscode-g4f/callback)
  context.subscriptions.push(registerUriHandler(context, diagnostics));

  // Create g4f client
  const client = await getG4fClient(context, oauthService, diagnostics);
  const host = getSetting<string>('localBaseUrl', 'http://localhost:8080');
  diagnostics.info(`[g4f] configured localBaseUrl: ${host}`);

  // Create the LM provider
  const provider = new G4fChatModelProvider(context, diagnostics, client, oauthService);

  // Register the language model chat provider
  let lmProviderDisposable: vscode.Disposable | undefined;
  try {
    lmProviderDisposable = vscode.lm.registerLanguageModelChatProvider(LANGUAGE_MODEL_VENDOR, provider);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('already registered')) {
      diagnostics.warn(`[g4f] language model provider vendor "${LANGUAGE_MODEL_VENDOR}" already registered; skipping.`);
    } else {
      diagnostics.exception(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }

  // Eagerly prefetch models
  provider.prefetchModels();

  // Wire up sidebar with client and LM provider
  sidebarProviders.oauth.setOAuthService(oauthService);
  registerSidebar(context, sidebarProviders, diagnostics, provider);

  // ─── Commands ────────────────────────────────────────────────────────────
  const subscriptions: vscode.Disposable[] = [
    // Refresh models
    vscode.commands.registerCommand('g4f.refreshModels', () => {
      provider.refreshModels();
      sidebarProviders.remote.refresh();
      diagnostics.info('[g4f] model list refresh triggered');
    }),

    // Refresh local providers
    vscode.commands.registerCommand('g4f.refreshLocalProviders', () => {
      sidebarProviders.local.refresh();
    }),

    // Refresh remote models
    vscode.commands.registerCommand('g4f.refreshRemoteModels', () => {
      sidebarProviders.remote.refresh();
    }),

    // Refresh OAuth status
    vscode.commands.registerCommand('g4f.refreshOAuthStatus', () => {
      void sidebarProviders.oauth.refresh();
    }),

    // Open extension settings
    vscode.commands.registerCommand('g4f.openExtensionSettings', async () => {
      await vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${context.extension.id}`);
    }),

    // OAuth login
    vscode.commands.registerCommand('g4f.login', async () => {
      const providers = getOAuthProviders();
      const items = providers.map(p => ({
        label: p.label,
        description: p.description ?? p.id,
        id: p.id,
      }));

      const selected = await vscode.window.showQuickPick(items, {
        placeHolder: 'Select an OAuth provider to sign in',
      });

      if (selected) {
        const success = await oauthService.login(selected.id);
        if (success) {
          const providerConfig = providers.find(p => p.id === selected.id);
          void vscode.window.showInformationMessage(`Successfully signed in to ${providerConfig?.label ?? selected.id}`);
          provider.refreshModels();
          sidebarProviders.remote.refresh();
          sidebarProviders.oauth.refresh();
        }
      }
    }),

    // OAuth logout
    vscode.commands.registerCommand('g4f.logout', async () => {
      const tokens = await oauthService.getAllTokens();
      const tokenKeys = Object.keys(tokens);
      if (tokenKeys.length === 0) {
        void vscode.window.showInformationMessage('No active OAuth sessions.');
        return;
      }

      const providers = getOAuthProviders();
      const items = tokenKeys.map(key => {
        const p = providers.find(pr => pr.id === key);
        return {
          label: p?.label ?? key,
          id: key,
        };
      });

      const selected = await vscode.window.showQuickPick(items, {
        placeHolder: 'Select a provider to sign out',
      });

      if (selected) {
        await oauthService.logout(selected.id);
        const providers2 = getOAuthProviders();
        const p = providers2.find(pr => pr.id === selected.id);
        void vscode.window.showInformationMessage(`Signed out of ${p?.label ?? selected.id}`);
        provider.refreshModels();
        sidebarProviders.remote.refresh();
        sidebarProviders.oauth.refresh();
      }
    }),

    // Show auth status
    vscode.commands.registerCommand('g4f.authStatus', async () => {
      const tokens = await oauthService.getAllTokens();
      const tokenKeys = Object.keys(tokens);
      if (tokenKeys.length === 0) {
        void vscode.window.showInformationMessage('No active OAuth sessions. Use "G4F: Sign In" to connect.');
      } else {
        const providers = getOAuthProviders();
        const names = tokenKeys.map(k => providers.find(p => p.id === k)?.label ?? k).join(', ');
        void vscode.window.showInformationMessage(`Active sessions: ${names}`);
      }
    }),

    // Show remaining quota & balance
    vscode.commands.registerCommand('g4f.showUsage', async () => {
      const tokens = await oauthService.getAllTokens();
      const tokenKeys = Object.keys(tokens);
      if (tokenKeys.length === 0) {
        void vscode.window.showInformationMessage('No active OAuth sessions. Sign in first to view usage.');
        return;
      }

      const providers = getOAuthProviders();
      const items = tokenKeys.map(key => {
        const p = providers.find(pr => pr.id === key);
        return { label: p?.label ?? key, id: key };
      });

      const selected = await vscode.window.showQuickPick(items, {
        placeHolder: 'Select a provider to view usage & balance',
      });
      if (!selected) return;

      const providerId = selected.id;
      const providerLabel = selected.label;

      const lines: string[] = [`${providerLabel} account info:`];

      if (providerId === 'pollinations') {
        // Pollinations: show balance
        const balance = await client.fetchBalance(providerId);
        if (balance) {
          const parts: string[] = [];
          if (balance.balance !== undefined) parts.push(`Balance: ${balance.balance}`);
          if (balance.currency !== undefined) parts.push(`Currency: ${balance.currency}`);
          lines.push(parts.join(', ') || JSON.stringify(balance));
        } else {
          lines.push('No balance data available.');
        }
      } else {
        // g4f-space / airforce: show remaining requests & tokens
        const usage = await client.fetchUsage(providerId);
        if (usage) {
          const parts: string[] = [];
          const remaining = usage.remaining ?? usage.remaining_requests;
          if (remaining !== undefined) parts.push(`Remaining requests: ${remaining}`);
          if (usage.remaining_tokens !== undefined) parts.push(`Remaining tokens: ${usage.remaining_tokens}`);
          if (usage.total !== undefined) parts.push(`Total: ${usage.total}`);
          if (usage.used !== undefined) parts.push(`Used: ${usage.used}`);
          lines.push(parts.join(', ') || JSON.stringify(usage));
        } else {
          lines.push('No usage data available.');
        }
      }

      void vscode.window.showInformationMessage(lines.join('\n'));
    }),

    // Test connection
    vscode.commands.registerCommand('g4f.testConnection', async () => {
      const isConnected = await testConnection(client);
      if (isConnected) {
        void vscode.window.showInformationMessage('G4F server is reachable.');
      } else {
        void vscode.window.showErrorMessage('G4F server is not reachable. Check your host setting.');
      }
    }),
  ];

  if (lmProviderDisposable) {
    subscriptions.unshift(lmProviderDisposable);
  }

  context.subscriptions.push(...subscriptions);

  // ─── Chat participant ────────────────────────────────────────────────────
  const participantHandler: vscode.ChatRequestHandler = async (
    request: vscode.ChatRequest,
    chatContext: vscode.ChatContext,
    stream: vscode.ChatResponseStream,
    token: vscode.CancellationToken
  ): Promise<void> => {
    // Only handle requests targeting our vendor
    if (request.model?.vendor !== LANGUAGE_MODEL_VENDOR) {
      return;
    }

    try {
      const model = request.model.id;
      const messages: Array<{ role: string; content: string }> = [];

      // Add history
      for (const turn of chatContext.history) {
        if (turn instanceof vscode.ChatRequestTurn) {
          messages.push({ role: 'user', content: turn.prompt });
        } else if (turn instanceof vscode.ChatResponseTurn) {
          const responseText = turn.response
            .filter((part): part is vscode.ChatResponseMarkdownPart => part instanceof vscode.ChatResponseMarkdownPart)
            .map(part => part.value)
            .join('');
          if (responseText) {
            messages.push({ role: 'assistant', content: responseText });
          }
        }
      }

      // Add current prompt
      messages.push({ role: 'user', content: request.prompt });

      // Stream the response
      const responseStream = client.chatCompletionStream({
        model,
        messages,
        stream: true,
      });

      for await (const chunk of responseStream) {
        if (token.isCancellationRequested) break;
        const content = chunk?.choices?.[0]?.delta?.content ?? '';
        if (content) {
          stream.markdown(content);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      stream.markdown(`\n\n⚠️ Error: ${message}`);
      diagnostics.error(`[g4f] chat request failed: ${message}`);
    }
  };

  try {
    const participant = vscode.chat.createChatParticipant('g4f.chat', participantHandler);
    participant.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'logo.png');
    context.subscriptions.push(participant);
  } catch (error) {
    diagnostics.warn(`[g4f] failed to register chat participant: ${error instanceof Error ? error.message : String(error)}`);
  }

  // ─── Configuration change handler ─────────────────────────────────────────
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(event => {
      if (affectsSetting(event, 'localBaseUrl') || affectsSetting(event, 'apiBaseUrl')) {
        diagnostics.info('[g4f] host/apiBase setting changed; refreshing models');
        provider.refreshModels();
        sidebarProviders.remote.refresh();
      }
      if (affectsSetting(event, 'selectedModels')) {
        diagnostics.info('[g4f] selectedModels changed; re-filtering');
        provider.reapplyFilter();
        sidebarProviders.remote.refreshSelection();
      }
    })
  );

  // ─── Non-blocking connection test ─────────────────────────────────────────
  void (async () => {
    try {
      const isConnected = await testConnection(client, 5000);
      diagnostics.info(`[g4f] connection test: ${isConnected ? 'connected' : 'not connected'}`);
      if (!isConnected) {
        const action = await vscode.window.showWarningMessage(
          'G4F local server is not reachable. Start it with: python -m g4f --port 8080',
          'Open Settings'
        );
        if (action === 'Open Settings') {
          await vscode.commands.executeCommand('g4f.openExtensionSettings');
        }
      }
    } catch (error) {
      diagnostics.warn(`[g4f] connection test error: ${error instanceof Error ? error.message : String(error)}`);
    }
  })();

  diagnostics.info('[g4f] extension activated');
}