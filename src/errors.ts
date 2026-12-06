/** Error types used in the OpenAI-compatible error envelope. */
export type ApiErrorType =
  | 'invalid_request_error'
  | 'authentication_error'
  | 'permission_error'
  | 'not_found_error'
  | 'rate_limit_error'
  | 'server_error'
  | 'service_unavailable_error';

export interface OpenAIErrorBody {
  error: {
    message: string;
    type: ApiErrorType;
    param: string | null;
    code: string | null;
  };
}

/** An error that is safe to show to the client as-is. */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly type: ApiErrorType,
    public readonly code: string | null = null,
    public readonly param: string | null = null,
    public readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = 'ApiError';
  }

  toBody(): OpenAIErrorBody {
    return { error: { message: this.message, type: this.type, param: this.param, code: this.code } };
  }
}

export const errors = {
  badRequest: (message: string, code: string | null = null, param: string | null = null) =>
    new ApiError(400, message, 'invalid_request_error', code, param),
  notFound: (message: string, code: string | null = 'not_found') =>
    new ApiError(404, message, 'invalid_request_error', code),
  internal: () => new ApiError(500, 'Internal server error', 'server_error', 'internal_error'),
  unavailable: (message: string, code: string) => new ApiError(503, message, 'service_unavailable_error', code),
};
