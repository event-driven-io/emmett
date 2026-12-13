import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repositoryRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../..',
);

export type HookInput = {
  cwd?: string;
  session_id?: string;
  stop_hook_active?: boolean;
  conversationId?: string;
  continuationActive?: boolean;
  fullyIdle?: boolean;
  terminationReason?: string;
  hookEventName?: string;
};

export function isAntigravityHookInput(input: HookInput) {
  return (
    typeof input.hookEventName === 'string' ||
    typeof input.conversationId === 'string'
  );
}

export function parseHookInput(text: string): HookInput {
  try {
    const input: unknown = JSON.parse(text || '{}');
    return typeof input === 'object' && input !== null
      ? (input as HookInput)
      : {};
  } catch {
    return {};
  }
}

export function readHookInput() {
  try {
    return parseHookInput(readFileSync(0, 'utf8'));
  } catch {
    return {};
  }
}

export function sessionMarkerName(input: HookInput) {
  const sessionId = input.session_id ?? input.conversationId;

  return typeof sessionId === 'string' && /^[A-Za-z0-9_-]+$/.test(sessionId)
    ? sessionId
    : undefined;
}

export function resolveRoot(input: HookInput) {
  if (typeof input.cwd !== 'string') {
    return repositoryRoot;
  }

  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: input.cwd,
    encoding: 'utf8',
    windowsHide: true,
  });

  return result.status === 0 ? result.stdout.trim() : repositoryRoot;
}

export function markerPath(input: HookInput, root: string) {
  const name = sessionMarkerName(input);

  return name
    ? join(root, 'src/node_modules/.cache/emmett-agent-check', name)
    : undefined;
}
