import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { type ApiErrorBody, ApiException, defaultError } from './api-error.js';

/**
 * Ошибка в стиле пакета http-errors, которую бросают express-парсеры тела (body-parser):
 * слишком большое тело (413), некорректный JSON (400), неподдерживаемая кодировка (415).
 * `expose: true` означает, что статус предназначен клиенту.
 */
function isClientHttpError(
  exception: unknown,
): exception is { status: number; expose: true } {
  if (typeof exception !== 'object' || exception === null) return false;
  const { status, expose } = exception as { status?: unknown; expose?: unknown };
  return (
    typeof status === 'number' && status >= 400 && status < 500 && expose === true
  );
}

/** Сообщение из ответа HttpException: строка или поле `message` (строка либо список строк). */
function httpExceptionMessage(exception: HttpException): string | undefined {
  const response = exception.getResponse();
  if (typeof response === 'string') return response;
  if (typeof response === 'object' && response !== null) {
    const { message } = response as { message?: unknown };
    if (typeof message === 'string') return message;
    if (Array.isArray(message) && message.every((item) => typeof item === 'string')) {
      return message.join('; ');
    }
  }
  return undefined;
}

/**
 * Превращает любое исключение в тело ответа единого формата.
 * Внутренние ошибки (всё, что не HTTP-исключение со статусом 4xx) отдаются как 500 без подробностей.
 */
export function toApiErrorBody(exception: unknown): ApiErrorBody {
  if (exception instanceof ApiException) {
    return {
      statusCode: exception.getStatus(),
      code: exception.code,
      message: exception.message,
      ...exception.extra,
    };
  }

  if (exception instanceof HttpException) {
    const statusCode = exception.getStatus();
    const fallback = defaultError(statusCode);
    if (statusCode >= 500) return { statusCode, ...fallback };
    return {
      statusCode,
      code: fallback.code,
      message: httpExceptionMessage(exception) ?? fallback.message,
    };
  }

  // Текст ошибки парсера (например, фрагмент некорректного JSON) клиенту не возвращается
  if (isClientHttpError(exception)) {
    return { statusCode: exception.status, ...defaultError(exception.status) };
  }

  return { statusCode: 500, ...defaultError(500) };
}

/** Глобальный фильтр: все ответы с ошибкой — в формате ApiErrorBody. */
@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(ApiExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();
    const body = toApiErrorBody(exception);

    if (body.statusCode >= 500) {
      // Только метод и путь без query: тело запроса и персональные данные в лог не попадают
      this.logger.error(
        `${request.method} ${request.path} failed`,
        exception instanceof Error ? exception.stack : String(exception),
      );
    }

    if (response.headersSent) return;
    response.status(body.statusCode).json(body);
  }
}
