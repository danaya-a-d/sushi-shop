import type { Prisma } from '../generated/prisma/client.js';

/**
 * Номер счёта банка (Payment.invoiceId): 15 цифр = значение последовательности × 10 + цифра окружения.
 *
 * Halyk требует от 6 до 15 цифр и уникальность последних 6 цифр. Тестовый терминал общий для
 * Production, Preview и других разработчиков, а последовательности в их БД независимы, поэтому
 * последняя цифра — окружение: номера разных окружений не совпадают. Последние 6 цифр уникальны в
 * пределах окружения для первых 100 000 попыток. Номер никогда не используется повторно.
 */
export const INVOICE_ID_LENGTH = 15;

/** Последнее значение Payment_invoice_seq (MAXVALUE в миграции): номер остаётся в 15 цифрах. */
export const MAX_INVOICE_SEQUENCE = 99_999_999_999_999n;

export function formatInvoiceId(
  sequenceValue: bigint,
  environmentDigit: number,
): string {
  if (
    !Number.isInteger(environmentDigit) ||
    environmentDigit < 0 ||
    environmentDigit > 9
  ) {
    throw new RangeError('environmentDigit must be a single digit');
  }
  if (sequenceValue < 1n || sequenceValue > MAX_INVOICE_SEQUENCE) {
    throw new RangeError('invoice sequence value out of range');
  }
  return (sequenceValue * 10n + BigInt(environmentDigit))
    .toString()
    .padStart(INVOICE_ID_LENGTH, '0');
}

/** Следующий номер счёта. Значение последовательности не возвращается при откате: пропуски допустимы. */
export async function nextInvoiceId(
  tx: Prisma.TransactionClient,
  environmentDigit: number,
): Promise<string> {
  const [row] = await tx.$queryRaw<
    { value: bigint }[]
  >`SELECT nextval('"Payment_invoice_seq"') AS value`;
  return formatInvoiceId(row.value, environmentDigit);
}
