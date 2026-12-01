import { getDatabaseErrorInfo } from './database-errors.js';

/** Строки стека вида `    at fn (file:line:col)`: пути к коду, без данных запроса. */
function stackFrames(error: unknown): string[] {
  const stack = error instanceof Error ? error.stack : undefined;
  return (stack ?? '').split('\n').filter((line) => /^\s+at /.test(line));
}

/**
 * Описание ошибки для серверного лога без персональных данных.
 *
 * Для ошибок Prisma и PostgreSQL текст сообщения не логируется: в нём бывают значения из запроса
 * (Postgres пишет в `detail` всю строку при нарушении CHECK, Prisma печатает аргументы запроса
 * при ошибке валидации). Остаются класс, коды, модель, имя ограничения и стек вызовов, этого
 * достаточно для диагностики. Ошибки нашего кода логируются полностью: их тексты пишем мы сами.
 */
export function describeErrorForLog(error: unknown): string {
  const info = getDatabaseErrorInfo(error);
  if (info) {
    const fields = [
      info.prismaCode && `prismaCode=${info.prismaCode}`,
      info.sqlState && `sqlState=${info.sqlState}`,
      info.modelName && `model=${info.modelName}`,
      info.constraint && `constraint=${info.constraint}`,
    ].filter(Boolean);
    return [`${info.name} ${fields.join(' ')} (message omitted)`.trim(), ...stackFrames(error)].join(
      '\n',
    );
  }
  if (error instanceof Error) return error.stack ?? `${error.name}: ${error.message}`;
  // Не-Error (строка, объект) может содержать что угодно: логируется только его тип
  return `Non-error value thrown (${typeof error})`;
}
