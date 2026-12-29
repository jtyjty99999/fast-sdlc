import { DEFAULT_MOCK_DELAY_MS, DEFAULT_STEP_TIMEOUT_SECONDS } from '@autosdd/shared';

const MAX_TIMEOUT_SECONDS = 86_400;

export interface AppConfig {
  host: string;
  port: number;
  databasePath: string;
  anthropicApiKey: string | undefined;
  openaiApiKey: string | undefined;
  mockDelayMs: number;
  mockFailStep: string | undefined;
  stepTimeoutSeconds: number;
  sandboxEnabled: boolean;
  sandboxGatewayUrl: string;
  sandboxRequestTimeoutSeconds: number;
  corsOrigins: string[];
}

function numberFromEnv(
  value: string | undefined,
  fallback: number,
  bounds?: { min?: number; max?: number; integer?: boolean },
): number {
  const trimmed = value?.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  if (bounds?.integer && !Number.isInteger(parsed)) return fallback;
  const min = bounds?.min ?? 0;
  const max = bounds?.max ?? Number.MAX_SAFE_INTEGER;
  return parsed >= min && parsed <= max ? parsed : fallback;
}

function booleanFromEnv(value: string | undefined, fallback: boolean): boolean {
  const trimmed = value?.trim();
  if (!trimmed) return fallback;
  return !['0', 'false', 'no', 'off'].includes(trimmed.toLowerCase());
}

function listFromEnv(value: string | undefined, fallback: string[]): string[] {
  const trimmed = value?.trim();
  if (!trimmed) return fallback;
  return trimmed
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const host = env.HOST?.trim() || '127.0.0.1';
  const port = numberFromEnv(env.PORT, 4000, { min: 1, max: 65_535, integer: true });
  const defaultOrigins = [
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    'http://127.0.0.1:5173',
    'http://localhost:5173',
  ];
  return {
    host,
    port,
    databasePath: env.DATABASE_PATH?.trim() || './data/autosdd.db',
    anthropicApiKey: env.ANTHROPIC_API_KEY?.trim() || undefined,
    openaiApiKey: env.OPENAI_API_KEY?.trim() || undefined,
    mockDelayMs: numberFromEnv(env.MOCK_DELAY_MS, DEFAULT_MOCK_DELAY_MS, { min: 0, max: 60_000 }),
    mockFailStep: env.MOCK_FAIL_STEP?.trim() || undefined,
    stepTimeoutSeconds: numberFromEnv(env.STEP_TIMEOUT_SECONDS, DEFAULT_STEP_TIMEOUT_SECONDS, {
      min: 1,
      max: MAX_TIMEOUT_SECONDS,
    }),
    sandboxEnabled: booleanFromEnv(env.SANDBOX_ENABLED, true),
    sandboxGatewayUrl:
      env.SANDBOX_GATEWAY_URL?.trim().replace(/\/+$/, '') || `http://127.0.0.1:${port}`,
    sandboxRequestTimeoutSeconds: numberFromEnv(env.SANDBOX_REQUEST_TIMEOUT_SECONDS, 60, {
      min: 1,
      max: MAX_TIMEOUT_SECONDS,
    }),
    corsOrigins: listFromEnv(env.CORS_ORIGINS, defaultOrigins),
  };
}
