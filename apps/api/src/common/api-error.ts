import { HttpException, HttpStatus } from '@nestjs/common';

/** Ошибка конкретного поля запроса: путь вида `delivery.address.house`. */
export type ApiFieldError = {
  path: string;
  message: string;
};

/**
 * Единый формат ошибок API (см. docs/orders-architecture.md).
 * `code` — машинно-читаемый код для клиента, `message` — пояснение для разработчика.
 */
export type ApiErrorBody = {
  statusCode: number;
  code: string;
  message: string;
  errors?: ApiFieldError[];
  details?: Record<string, unknown>;
};

const DEFAULT_ERRORS: Readonly<
  Partial<Record<number, { code: string; message: string }>>
> = {
  400: { code: 'BAD_REQUEST', message: 'Bad request' },
  401: { code: 'UNAUTHORIZED', message: 'Unauthorized' },
  403: { code: 'FORBIDDEN', message: 'Forbidden' },
  404: { code: 'NOT_FOUND', message: 'Not found' },
  405: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' },
  409: { code: 'CONFLICT', message: 'Conflict' },
  413: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large' },
  415: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Unsupported media type' },
  422: { code: 'UNPROCESSABLE_ENTITY', message: 'Unprocessable entity' },
  429: { code: 'TOO_MANY_REQUESTS', message: 'Too many requests' },
  503: { code: 'SERVICE_UNAVAILABLE', message: 'Service temporarily unavailable' },
};

const INTERNAL_ERROR = {
  code: 'INTERNAL_ERROR',
  message: 'Internal server error',
} as const;

/** Код и сообщение по умолчанию для HTTP-статуса. */
export function defaultError(status: number): {
  code: string;
  message: string;
} {
  const known = DEFAULT_ERRORS[status];
  if (known) return known;
  return status >= 500 ? INTERNAL_ERROR : { code: 'HTTP_ERROR', message: 'Request failed' };
}

export type ApiExceptionOptions = Pick<ApiErrorBody, 'errors' | 'details'> & {
  /** Заголовок Retry-After (429, 503): через сколько секунд имеет смысл повторить запрос */
  retryAfterSeconds?: number;
  /** Исходная ошибка: попадает только в серверный лог (в безопасном виде), не в ответ */
  cause?: unknown;
};

/**
 * Ошибка с явным кодом из контракта API (например, `CART_CHANGED`).
 * Обычные исключения NestJS (`BadRequestException` и т. п.) тоже допустимы: код для них
 * подставляется по статусу.
 */
export class ApiException extends HttpException {
  constructor(
    status: HttpStatus,
    readonly code: string,
    message: string,
    readonly extra: ApiExceptionOptions = {},
  ) {
    super(message, status, { cause: extra.cause });
  }
}
