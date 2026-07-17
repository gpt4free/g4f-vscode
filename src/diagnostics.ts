import * as vscode from 'vscode';

export interface DiagnosticsLogger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
  exception(error: Error, message?: string): void;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'none';

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
  none: 4,
};

export function getConfiguredLogLevel(): LogLevel {
  const config = vscode.workspace.getConfiguration('g4f');
  const level = config.get<string>('logLevel', 'info');
  if (level && level in LEVEL_PRIORITY) {
    return level as LogLevel;
  }
  return 'info';
}

export function createDiagnosticsLogger(
  outputChannel: vscode.LogOutputChannel,
  getLevel: () => LogLevel = getConfiguredLogLevel
): DiagnosticsLogger {
  const log = (level: LogLevel, message: string, args: unknown[]) => {
    if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[getLevel()]) {
      return;
    }
    const suffix = args.length > 0 ? ' ' + args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ') : '';
    switch (level) {
      case 'debug': outputChannel.debug(`${message}${suffix}`); break;
      case 'info': outputChannel.info(`${message}${suffix}`); break;
      case 'warn': outputChannel.warn(`${message}${suffix}`); break;
      case 'error': outputChannel.error(`${message}${suffix}`); break;
    }
  };

  return {
    debug: (msg: string, ...args: unknown[]) => log('debug', msg, args),
    info: (msg: string, ...args: unknown[]) => log('info', msg, args),
    warn: (msg: string, ...args: unknown[]) => log('warn', msg, args),
    error: (msg: string, ...args: unknown[]) => log('error', msg, args),
    exception: (error: Error, message?: string) => {
      const prefix = message ? `${message}: ` : '';
      outputChannel.error(`${prefix}${error.message}`);
      if (error.stack) {
        outputChannel.error(error.stack);
      }
    },
  };
}

export const noopLogger: DiagnosticsLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  exception: () => {},
};