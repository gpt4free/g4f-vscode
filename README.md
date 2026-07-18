# vscode-g4f

![](screnshot.png)

`vscode-g4f` is a VS Code extension that aggregates multiple AI providers behind a single `g4f` language model vendor in GitHub Copilot Chat. It is built primarily around **Pollinations** and **Airforce**, with additional support for **g4f.space** and any local [gpt4free](https://github.com/xtekky/gpt4free) server. It exposes a `@g4f` chat participant and a sidebar explorer for browsing remote models, local providers, and OAuth status.



## Features

- **Language Model Provider** — Registers a `g4f` vendor in VS Code's Copilot Chat, making g4f models available in the model picker alongside built-in providers.
- **Chat Participant** — `@g4f` participant for direct interaction with g4f models. Use `@g4f /models` to list available models.
- **Sidebar Explorer** — Three tree views in the activity bar for browsing and selecting models across all sources:
  - **Remote Models** — models advertised by `g4f.space` (aggregated from g4f.dev, Pollinations, Airforce, and other remote providers)
  - **Local Providers** — providers from a local `python -m g4f --port 8080` gpt4free server
  - **OAuth Status** — authentication state for each OAuth provider
  - Toggle any model in or out of the Copilot model list with the inline `+` action on each tree item.
- **OAuth Authentication** — Sign in to **g4f.space**, **Pollinations**, and **Airforce** via PKCE OAuth flow. Tokens are stored in VS Code's SecretStorage.
- **Streaming Responses** — Full SSE streaming support for chat completions.
- **Model Selection** — Pick models from every provider (remote + local gpt4free) directly in the sidebar; filter the visible set with `g4f.selectedModels`.
- **Usage & Balance** — Inspect account usage for signed-in providers:
  - **Pollinations** — balance and currency
  - **g4f.space / Airforce** — remaining requests, remaining tokens, total, and used

## Requirements

- VS Code 1.90.0 or later
- A running g4f API server (local or remote). Start a local one with:
  ```bash
  python -m g4f --port 8080
  ```

> **💡 Tip — Save 50% on tokens with a local gpt4free server**
> Routing requests through a local `python -m g4f --port 8080` server avoids the remote API round-trip overhead and reduces token usage by roughly **50%**, since the local server handles prompt assembly, deduplication, and caching that the remote endpoint would otherwise bill for. Point `g4f.localBaseUrl` at your local instance and select local models from the sidebar to take advantage.

## Getting Started

1. Install dependencies and build:
   ```bash
   npm install
   npm run compile
   ```
2. Press `F5` in VS Code to launch an Extension Development Host with the extension loaded.
3. Open the Copilot Chat panel and select a `g4f` model from the model picker, or invoke the `@g4f` chat participant.
4. (Optional) Sign in via the sidebar's **OAuth Status** view → `Sign In` button, or run `G4F: Sign In (OAuth)` from the command palette.

## Configuration

Settings live under the `g4f` namespace and are editable via `G4F: Open Settings`.

| Setting | Default | Description |
|---------|---------|-------------|
| `g4f.apiBaseUrl` | `https://g4f.space` | Base URL for the remote g4f API |
| `g4f.localBaseUrl` | `http://localhost:8080` | Base URL for the local g4f API server |
| `g4f.oauthProviders` | `[]` | Custom OAuth provider configurations (overrides built-in defaults) |
| `g4f.selectedModels` | `[]` | Model IDs to show in the Copilot model list (empty = show all fetched) |
| `g4f.defaultModel` | `auto` | Default model for chat completions |
| `g4f.logLevel` | `info` | Logging level for the G4F output channel (`debug`, `info`, `warn`, `error`, `none`) |

### Built-in OAuth providers

The extension ships with three configured providers, all authenticating through `auth.g4f.space`. Pollinations and Airforce are the primary targets; g4f.space is included for the community cloud.

| ID | Label | Description | Role |
|----|-------|-------------|------|
| `pollinations` | Pollinations | Pollinations AI | Primary |
| `airforce` | Airforce | Airforce AI | Primary |
| `g4f-space` | g4f.space | gpt4free community cloud | Secondary |

Each uses PKCE and redirects to `vscode://g4f.vscode-g4f/callback`. Override or extend them via `g4f.oauthProviders`.

### Custom OAuth providers

`g4f.oauthProviders` accepts an array of provider objects:

```jsonc
{
  "id": "my-provider",
  "label": "My Provider",
  "authUrl": "https://example.com/oauth/authorize",
  "tokenUrl": "https://example.com/oauth/token",
  "clientId": "your-client-id",
  "clientSecret": "optional-for-confidential-clients",
  "scope": "read write",
  "usePKCE": true,
  "description": "Shown in the quick pick"
}
```

## Commands

All commands are prefixed with `G4F:` in the command palette.

| Command | Description |
|---------|-------------|
| `g4f.refreshModels` | Refresh all models (remote + local) |
| `g4f.refreshRemoteModels` | Refresh the remote model list |
| `g4f.refreshLocalProviders` | Refresh the local provider list |
| `g4f.refreshOAuthStatus` | Refresh the OAuth status view |
| `g4f.login` | Sign in to an OAuth provider |
| `g4f.logout` | Sign out of an OAuth provider |
| `g4f.authStatus` | Display active OAuth sessions |
| `g4f.showUsage` | Show remaining requests, tokens, and balance for a provider |
| `g4f.testConnection` | Test connectivity to the local g4f server |
| `g4f.openExtensionSettings` | Open extension settings |
| `g4f.selectModel` | Toggle a model in/out of the Copilot model list |
| `g4f.signInWithProvider` | Sign in to a specific provider (from sidebar) |
| `g4f.signOutProvider` | Sign out of a specific provider (from sidebar) |

## Chat Participant

The `@g4f` chat participant exposes a slash command:

| Command | Description |
|---------|-------------|
| `/models` | List available models from the configured providers |

## Architecture

```
src/
├── extension.ts      # Activation, command registration, wiring
├── provider.ts       # LanguageModelChatProvider implementation (g4f vendor)
├── client.ts         # HTTP client for remote + local g4f APIs
├── oauth.ts          # OAuth service, PKCE flow, token storage
├── sidebar.ts        # Tree views: remote models, local providers, OAuth status
├── settings.ts       # Configuration accessors + migration helpers
├── diagnostics.ts    # Logger backed by the G4F output channel
└── media/            # Icons
```

OAuth callbacks are handled via the `vscode://g4f.vscode-g4f/callback` URI handler.

## Development

```bash
npm install          # Install dependencies
npm run compile      # Build with tsup
npm run watch        # Build in watch mode
npm run typecheck    # Type-check without emitting
npm run package      # Package as .vsix
```

Logs are written to the `G4F` output channel in VS Code; verbosity is controlled by `g4f.logLevel`.

## License

MIT
