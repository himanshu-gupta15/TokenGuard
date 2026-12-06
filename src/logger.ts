import { pino, type DestinationStream, type Logger } from 'pino';

export type { Logger };

export interface LoggerOptions {
  level: string;
  pretty?: boolean;
}

/**
 * Paths that are always censored. Request headers and bodies are never serialized
 * (see the serializers in middleware/requestLogger.ts); this is a second line of defense
 * in case something passes a secret-bearing object to the logger.
 */
export const REDACT_PATHS = [
  'authorization',
  'apiKey',
  'api_key',
  'providerKey',
  'token',
  'password',
  'headers.authorization',
  'headers["x-api-key"]',
  '*.authorization',
  '*.apiKey',
  '*.api_key',
  '*.providerKey',
  '*.token',
  '*.password',
  '*.headers.authorization',
  '*.headers["x-api-key"]',
];

export function createLogger(options: LoggerOptions, destination?: DestinationStream): Logger {
  const base = {
    level: options.level,
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    base: { service: 'tokenguard' },
    timestamp: pino.stdTimeFunctions.isoTime,
  };
  if (destination) return pino(base, destination);
  if (options.pretty) return pino({ ...base, transport: { target: 'pino-pretty' } });
  return pino(base);
}
