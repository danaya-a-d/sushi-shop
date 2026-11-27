import { HttpStatus } from '@nestjs/common';
import type { z } from 'zod';
import { type ApiFieldError, ApiException } from './api-error.js';

/**
 * Ошибки полей из ZodError: путь вида `items.2.quantity` (пустая строка — тело целиком), по одной
 * (первой) на поле. Сообщения Zod описывают правило, а не полученное значение, поэтому данные
 * клиента в ответ не попадают.
 */
export function toFieldErrors(error: z.ZodError): ApiFieldError[] {
  const byPath = new Map<string, string>();
  for (const issue of error.issues) {
    const path = issue.path.map(String).join('.');
    if (!byPath.has(path)) byPath.set(path, issue.message);
  }
  return [...byPath].map(([path, message]) => ({ path, message }));
}

/** Разбирает значение по схеме или бросает 400 VALIDATION_FAILED со списком ошибок полей. */
export function parseOrThrow<Schema extends z.ZodType>(
  schema: Schema,
  value: unknown,
): z.output<Schema> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new ApiException(HttpStatus.BAD_REQUEST, 'VALIDATION_FAILED', 'Request validation failed', {
    errors: toFieldErrors(result.error),
  });
}
