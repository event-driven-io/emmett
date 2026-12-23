import type { NackBackoffOptions } from './types';

export const DefaultNackBackoffOptions: Required<NackBackoffOptions> = {
  initialDelayInMs: 1_000,
  factor: 2,
  maxDelayInMs: 60_000,
  randomize: true,
};

export const calculateNackBackoff = (
  receiveCount: number,
  options?: NackBackoffOptions,
  random: () => number = Math.random,
): number => {
  const initialDelayInMs =
    options?.initialDelayInMs ?? DefaultNackBackoffOptions.initialDelayInMs;
  const factor = options?.factor ?? DefaultNackBackoffOptions.factor;
  const maxDelayInMs =
    options?.maxDelayInMs ?? DefaultNackBackoffOptions.maxDelayInMs;
  const randomize = options?.randomize ?? DefaultNackBackoffOptions.randomize;

  const attempt = Math.max(1, receiveCount);
  const rawDelay = Math.min(
    maxDelayInMs,
    initialDelayInMs * factor ** (attempt - 1),
  );

  if (!randomize) return rawDelay;

  return Math.floor(rawDelay * (0.5 + random() * 0.5));
};
