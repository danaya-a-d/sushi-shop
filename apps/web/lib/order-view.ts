import { DELIVERY_METHOD_LABELS, PAYMENT_METHOD_LABELS } from "@/lib/checkout-options";
import { SHOP_TIME_ZONE, SHOP_TIME_ZONE_LABEL } from "@/lib/shop-config";

// Подписи заказа для покупателя. Коды приходят из API строками: статусы появятся вместе с админкой
// и онлайн-оплатой, и страница заказа не должна ломаться от кода, которого frontend ещё не знает.

const ORDER_STATUS_LABELS: Readonly<Record<string, string>> = {
  new: "Принят",
  confirmed: "Подтверждён",
  preparing: "Готовится",
  delivering: "В пути",
  completed: "Выполнен",
  cancelled: "Отменён",
};

const PAYMENT_STATUS_LABELS: Readonly<Record<string, string>> = {
  unpaid: "Не оплачен",
  pending: "Ожидает оплаты",
  paid: "Оплачен",
  failed: "Оплата не прошла",
  refunded: "Возвращён",
};

const UNKNOWN_STATUS = "Уточняется";

function label(labels: Readonly<Record<string, string>>, code: string, fallback: string): string {
  return Object.hasOwn(labels, code) ? labels[code] : fallback;
}

export function orderStatusLabel(code: string): string {
  return label(ORDER_STATUS_LABELS, code, UNKNOWN_STATUS);
}

export function paymentStatusLabel(code: string): string {
  return label(PAYMENT_STATUS_LABELS, code, UNKNOWN_STATUS);
}

export function deliveryMethodLabel(code: string): string {
  return label(DELIVERY_METHOD_LABELS, code, "Способ получения уточняется");
}

export function paymentMethodLabel(code: string): string {
  return label(PAYMENT_METHOD_LABELS, code, "Способ оплаты уточняется");
}

// Дата и время форматируются отдельно: разделитель между ними у общего формата зависит от версии ICU
// («г., 14:05» или «г. в 14:05»), а сервер и браузеры должны показывать одно и то же
const dateFormat = new Intl.DateTimeFormat("ru-RU", {
  timeZone: SHOP_TIME_ZONE,
  day: "numeric",
  month: "long",
  year: "numeric",
});
const timeFormat = new Intl.DateTimeFormat("ru-RU", {
  timeZone: SHOP_TIME_ZONE,
  hour: "2-digit",
  minute: "2-digit",
});

/** Дата из API (UTC, ISO 8601) во времени ресторана: «30 ноября 2026 г., 14:05 по времени Алматы». */
export function formatOrderDate(iso: string): string {
  const date = new Date(iso);
  return `${dateFormat.format(date)}, ${timeFormat.format(date)} ${SHOP_TIME_ZONE_LABEL}`;
}

type Address = {
  street: string;
  house: string;
  apartment: string | null;
  floor: string | null;
  intercom: string | null;
};

/** Адрес одной строкой: «ул. Абая, д. 10, кв. 5, этаж 3, домофон 5К». */
export function formatAddress({ street, house, apartment, floor, intercom }: Address): string {
  return [
    street,
    `д. ${house}`,
    apartment && `кв. ${apartment}`,
    floor && `этаж ${floor}`,
    intercom && `домофон ${intercom}`,
  ]
    .filter(Boolean)
    .join(", ");
}
