import type { ReactNode, RefObject } from "react";
import { checkoutHeading } from "@/components/checkout/styles";
import { Button } from "@/components/ui/Button";
import { SectionTitle } from "@/components/ui/SectionTitle";
import type { ApiOrder } from "@/lib/api/types";
import { formatPrice, formatWeight } from "@/lib/format-price";
import { minorUnitsToMajor } from "@/lib/money";
import {
  deliveryMethodLabel,
  formatAddress,
  formatOrderDate,
  orderStatusLabel,
  paymentMethodLabel,
  paymentStatusLabel,
} from "@/lib/order-view";

type OrderDetailsProps = {
  order: ApiOrder;
  headingRef?: RefObject<HTMLHeadingElement | null>;
};

function money(minorUnits: number): string {
  return formatPrice(minorUnitsToMajor(minorUnits));
}

/**
 * Заказ, как его вернул API: суммы, статусы и состав — только серверные. Весь текст выводится как
 * обычный текст React (без HTML), комментарий сохраняет переводы строк.
 */
export function OrderDetails({ order, headingRef }: OrderDetailsProps) {
  const { address } = order.delivery;

  return (
    <article aria-labelledby="order-title">
      <SectionTitle as="h1" className="max-md:text-[28px]">
        <span id="order-title" ref={headingRef} tabIndex={-1} className="outline-none">
          Заказ №{order.number} оформлен
        </span>
      </SectionTitle>
      <p className="mt-6 text-base leading-[1.3] md:text-xl">
        <time dateTime={order.createdAt}>{formatOrderDate(order.createdAt)}</time>
      </p>

      <p className="mt-6 rounded-[30px] bg-lavender px-5 py-4 text-base leading-[1.3] md:mt-8 md:text-xl">
        Это демонстрационный магазин: заказ сохранён как тестовый, реальный ресторан его не готовит и
        не доставляет.
      </p>

      <div className="mt-[60px] grid grid-cols-[minmax(0,1fr)] gap-[60px] md:mt-[70px] md:gap-[70px] lg:grid-cols-[minmax(0,630fr)_minmax(0,520fr)] lg:gap-x-10 xl:gap-x-[140px]">
        <section aria-labelledby="order-items-title">
          <h2 id="order-items-title" className={checkoutHeading}>
            Состав заказа
          </h2>
          <ul className="flex flex-col gap-5 md:gap-[30px]">
            {order.items.map((item, index) => (
              // productId может быть null (товар позже удалён из меню): позиция остаётся по номеру
              <li
                key={item.productId ?? `line-${index}`}
                className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 border-b border-accent/30 pb-5 md:pb-[30px]"
              >
                <div>
                  <p className="font-heading text-base leading-[1.3] md:text-2xl">{item.name}</p>
                  <p className="mt-1 text-sm leading-[1.3] opacity-70 md:text-base">
                    {formatWeight(item.weightGrams)} · {item.quantity} × {money(item.unitPriceMinorUnits)}
                  </p>
                </div>
                <p className="text-base font-medium whitespace-nowrap md:text-2xl">
                  {money(item.lineTotalMinorUnits)}
                </p>
              </li>
            ))}
          </ul>
          <dl className="mt-5 space-y-2 text-base md:mt-[30px] md:text-xl">
            <SummaryRow label="Товары">{money(order.subtotalMinorUnits)}</SummaryRow>
            <SummaryRow label="Доставка">{money(order.deliveryFeeMinorUnits)}</SummaryRow>
            <SummaryRow label="Итого" strong>
              {money(order.totalMinorUnits)}
            </SummaryRow>
          </dl>
        </section>

        <section aria-labelledby="order-info-title">
          <h2 id="order-info-title" className={checkoutHeading}>
            Получение и оплата
          </h2>
          <dl className="space-y-5 text-base leading-[1.3] md:text-xl">
            <InfoRow label="Статус заказа">{orderStatusLabel(order.status)}</InfoRow>
            <InfoRow label="Получение">
              {deliveryMethodLabel(order.delivery.method)}
              {address && <span className="block">{formatAddress(address)}</span>}
            </InfoRow>
            <InfoRow label="Оплата">
              {paymentMethodLabel(order.paymentMethod)}
              <span className="block opacity-70">{paymentStatusLabel(order.paymentStatus)}</span>
            </InfoRow>
            <InfoRow label="Получатель">
              {order.customer.name}
              <span className="block">{order.customer.phone}</span>
            </InfoRow>
            {order.comment && (
              <InfoRow label="Комментарий">
                <span className="whitespace-pre-line [overflow-wrap:anywhere]">{order.comment}</span>
              </InfoRow>
            )}
          </dl>
          <Button href="/catalog" className="mt-10 md:mt-[60px]">
            Вернуться в меню
          </Button>
        </section>
      </div>
    </article>
  );
}

function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-sm opacity-60 md:text-base">{label}</dt>
      <dd className="mt-1 [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

function SummaryRow({ label, strong, children }: { label: string; strong?: boolean; children: ReactNode }) {
  return (
    <div className={`flex justify-between gap-4 ${strong ? "pt-2 text-xl font-medium md:text-4xl" : ""}`}>
      <dt>{label}</dt>
      <dd className="whitespace-nowrap">{children}</dd>
    </div>
  );
}
