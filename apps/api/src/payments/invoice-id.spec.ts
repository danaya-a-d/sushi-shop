import { formatInvoiceId, INVOICE_ID_LENGTH, MAX_INVOICE_SEQUENCE } from './invoice-id.js';

describe('invoice id', () => {
  it('15 цифр: значение последовательности × 10 + цифра окружения', () => {
    expect(formatInvoiceId(1n, 1)).toBe('000000000000011');
    expect(formatInvoiceId(123n, 2)).toBe('000000000001232');
    expect(formatInvoiceId(MAX_INVOICE_SEQUENCE, 9)).toBe('999999999999999');
    expect(formatInvoiceId(42n, 3)).toMatch(new RegExp(`^[0-9]{${INVOICE_ID_LENGTH}}$`));
  });

  it('номера разных окружений не совпадают, в том числе в последних 6 цифрах', () => {
    const production = formatInvoiceId(5n, 1);
    const preview = formatInvoiceId(5n, 2);
    expect(production).not.toBe(preview);
    expect(production.slice(-6)).not.toBe(preview.slice(-6));
  });

  it('последние 6 цифр уникальны в пределах окружения для первых 100 000 значений', () => {
    const tails = new Set<string>();
    for (let value = 1n; value <= 100_000n; value++) tails.add(formatInvoiceId(value, 1).slice(-6));
    expect(tails.size).toBe(100_000);
  });

  it('значение вне диапазона или неверная цифра окружения — ошибка, а не неверный номер', () => {
    expect(() => formatInvoiceId(0n, 1)).toThrow(RangeError);
    expect(() => formatInvoiceId(MAX_INVOICE_SEQUENCE + 1n, 1)).toThrow(RangeError);
    expect(() => formatInvoiceId(1n, 10)).toThrow(RangeError);
    expect(() => formatInvoiceId(1n, -1)).toThrow(RangeError);
    expect(() => formatInvoiceId(1n, 1.5)).toThrow(RangeError);
  });
});
