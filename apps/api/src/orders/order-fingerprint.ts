import { createHash } from 'node:crypto';
import type { CreateOrderInput } from './create-order.schema.js';

/** Меняется, только если меняется канонический вид запроса. */
const FINGERPRINT_VERSION = 'order-v1';

/**
 * Отпечаток запроса создания заказа: SHA-256 (hex) канонического вида уже проверенного запроса.
 *
 * Канонический вид — массив с фиксированным порядком полей: строки уже обрезаны схемой, пустые
 * необязательные поля — null, позиции отсортированы по productId. Поэтому повтор с другим
 * порядком позиций или лишними пробелами даёт тот же отпечаток, а любое смысловое отличие — другой.
 * Владелец в отпечаток не входит: он сравнивается отдельно.
 */
export function orderRequestFingerprint(input: CreateOrderInput): string {
  const address = input.delivery.method === 'COURIER' ? input.delivery.address : null;
  const items = [...input.items]
    // Сравнение по кодам символов, а не localeCompare: результат не зависит от локали процесса
    .sort((a, b) => (a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0))
    .map((item) => [item.productId, item.quantity]);

  const canonical = [
    FINGERPRINT_VERSION,
    input.customer.name,
    input.customer.phone,
    input.delivery.method,
    address && [address.street, address.house, address.apartment, address.floor, address.intercom],
    input.paymentMethod,
    input.comment,
    items,
    input.expectedTotalMinorUnits,
  ];
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
