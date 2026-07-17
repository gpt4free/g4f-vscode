import * as vscode from 'vscode';
import type { DiagnosticsLogger } from './diagnostics.js';

export const SETTINGS_NAMESPACE = 'g4f';

export function getSetting<T>(key: string, defaultValue?: T): T {
  const config = vscode.workspace.getConfiguration(SETTINGS_NAMESPACE);
  return config.get<T>(key, defaultValue as T);
}

export function affectsSetting(event: vscode.ConfigurationChangeEvent, key: string): boolean {
  return event.affectsConfiguration(`${SETTINGS_NAMESPACE}.${key}`);
}

export function getDefaultApiBaseUrl(): string {
  return getSetting<string>('apiBaseUrl', 'https://g4f.space');
}

export function getLocalApiBaseUrl(): string {
  return getSetting<string>('localBaseUrl', 'http://localhost:8080');
}

export async function migrateLegacySettings(_diagnostics?: DiagnosticsLogger): Promise<void> {
  // Placeholder for future migrations
}