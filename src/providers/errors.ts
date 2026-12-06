import { ApiError } from '../errors.js';
import type { ProviderError } from './types.js';

/** Removes anything that looks like a credential from text we pass back to clients. */
export function scrubSecrets(text: string): string {
  return text
    .replace(/\b(sk|gsk|sk-or|sk-proj|sk-ant)[-_][A-Za-z0-9_\-*]{6,}/g, '[redacted]')
    .replace(/\bAIza[0-9A-Za-z_-]{10,}/g, '[redacted]')
    .replace(/\btg_live_[A-Za-z0-9_-]{4,}/g, '[redacted]')
    .slice(0, 1000);
}

const badGateway = (message: string, code: string) => new ApiError(502, message, 'server_error', code);

/**
 * Maps a provider failure to what the client sees. Only request problems (provider 400/413/422)
 * are the client's fault; everything else is a 502 because the client's request was fine.
 */
export function toClientError(err: ProviderError): ApiError {
  const name = err.provider;
  switch (err.kind) {
    case 'timeout':
      return badGateway(`The upstream provider (${name}) did not respond in time.`, 'provider_timeout');
    case 'network':
      return badGateway(`Could not reach the upstream provider (${name}).`, 'provider_unreachable');
    case 'malformed':
      return badGateway(`The upstream provider (${name}) returned an invalid response.`, 'provider_malformed_response');
    case 'aborted':
      return new ApiError(499, 'Request cancelled.', 'invalid_request_error', 'client_cancelled');
    case 'http':
      break;
  }
  const status = err.status ?? 500;
  if (status === 400 || status === 413 || status === 422) {
    const detail = err.upstreamMessage ? `: ${scrubSecrets(err.upstreamMessage)}` : '.';
    return new ApiError(400, `The upstream provider (${name}) rejected the request${detail}`, 'invalid_request_error', 'provider_invalid_request');
  }
  if (status === 401 || status === 403) {
    return badGateway(`The gateway's credentials for ${name} were rejected. Contact your administrator.`, 'provider_auth_failed');
  }
  if (status === 404) {
    return badGateway(`The upstream provider (${name}) does not recognize the configured model.`, 'provider_model_not_found');
  }
  if (status === 429) {
    return badGateway(`The upstream provider (${name}) is rate limiting the gateway.`, 'provider_rate_limited');
  }
  return badGateway(`The upstream provider (${name}) returned an error (HTTP ${status}).`, 'provider_error');
}
