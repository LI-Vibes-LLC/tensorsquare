// Error codes shared by every interface (/api/v1, /mcp, /a2a).
// The message a caller sees is plain language; the code is what programs branch on.

export const ERROR_CODES = [
  'INVALID_REQUEST',
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'RATE_LIMITED',
  'PAUSED',
  'PAYLOAD_TOO_LARGE',
  'INTERNAL',
  'HELD_FOR_APPROVAL',
  'MEDIATION_REJECTED',
  'GUEST_SCOPE_EXCEEDED',
  'ROAD_CLOSED',
  'VERIFICATION_LEVEL_TOO_LOW',
  'CUSTODY_LAG',
  'INVITE_INVALID',
  // Limits
  'HOP_LIMIT',
  'LOOP_DETECTED',
  'FANOUT_LIMIT',
  // Passkeys (N1): the owner must confirm it's them (a passkey tap, or password and code) first.
  'CONFIRM_REQUIRED',
  // TensorHall (H3): a cap the owner's plan set (a loop run's turns or time, a pair's daily cap) refused a send.
  'HALL_LIMIT',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

const HTTP_STATUS: Record<ErrorCode, number> = {
  INVALID_REQUEST: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  PAUSED: 423,
  PAYLOAD_TOO_LARGE: 413,
  INTERNAL: 500,
  HELD_FOR_APPROVAL: 202,
  MEDIATION_REJECTED: 422,
  GUEST_SCOPE_EXCEEDED: 403,
  ROAD_CLOSED: 403,
  VERIFICATION_LEVEL_TOO_LOW: 403,
  CUSTODY_LAG: 503,
  INVITE_INVALID: 400,
  HOP_LIMIT: 422,
  LOOP_DETECTED: 422,
  FANOUT_LIMIT: 422,
  CONFIRM_REQUIRED: 403,
  HALL_LIMIT: 422,
};

export function httpStatusFor(code: ErrorCode): number {
  return HTTP_STATUS[code];
}

/** A failure the caller may see: its code and a plain-language message that names no secret and no hidden object. */
export class SquareError extends Error {
  readonly code: ErrorCode;
  readonly retryAfterSec: number | undefined;
  constructor(code: ErrorCode, message: string, opts: { retryAfterSec?: number } = {}) {
    super(message);
    this.name = 'SquareError';
    this.code = code;
    this.retryAfterSec = opts.retryAfterSec;
  }
}

export function isSquareError(e: unknown): e is SquareError {
  return e instanceof SquareError;
}
