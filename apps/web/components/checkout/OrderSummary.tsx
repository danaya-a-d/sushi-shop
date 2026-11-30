import type { ReactNode } from "react";
import { Button } from "@/components/ui/Button";

export type SummaryAction = {
  label: string;
  /** submit — отправка формы; иначе обработчик кнопки (повтор отправки, отказ от неподтверждённого заказа) */
  onClick?: () => void;
  disabled: boolean;
  /** Идёт отправка: кнопка заблокирована и озвучивается как занятая */
  busy?: boolean;
};

type OrderSummaryProps = {
  /** Готовая к показу сумма или «—», если итог сейчас не подтверждён */
  total: string;
  action: SummaryAction;
  /** Проблема, из-за которой заказ не оформлен или его нельзя оформить (озвучивается сразу, role="alert") */
  alert?: ReactNode;
  /** Ход проверки и отправки (вежливое озвучивание, role="status") */
  status?: ReactNode;
};

/**
 * Блок «Итого»: промокод (пока только отображение), сумма, кнопка и сообщения о состоянии.
 * Только отображение: что показывать и что делает кнопка, решает CheckoutForm.
 */
export function OrderSummary({ total, action, alert, status }: OrderSummaryProps) {
  return (
    // В DOM «Итого» стоит перед рекомендациями: так порядок Tab совпадает с desktop.
    // Mobile и tablet: order-last переносит полосу «Итого» вниз на всю ширину
    <div className="@container border-t border-accent pt-5 pb-[30px] max-lg:order-last max-lg:-mx-5 max-lg:mt-[30px] max-lg:px-5 md:pb-[60px] lg:col-start-2 lg:row-start-2 lg:mt-[43px] lg:self-start lg:pt-[27px] lg:pb-0">
      <h2 className="font-heading text-xl leading-[1.3] md:text-[32px]">Итого:</h2>

      {/* Промокод из макета: пока только отображение, как в корзине */}
      <div className="mt-5 lg:mt-[31px]">
        <div className="flex opacity-60">
          <input
            type="text"
            disabled
            placeholder="Промокод"
            aria-label="Промокод"
            aria-describedby="checkout-promo-note"
            className="h-12 min-w-0 flex-1 rounded-l-full border border-primary bg-lime px-5 text-base placeholder:text-ink/70 md:h-[67px] md:text-2xl"
          />
          <button
            type="button"
            disabled
            className="h-12 shrink-0 rounded-r-full bg-primary px-5 font-heading text-base text-on-accent md:h-[67px] md:px-10 md:text-2xl"
          >
            Применить
          </button>
        </div>
        <p id="checkout-promo-note" className="mt-2 text-xs opacity-60 md:text-sm">
          Промокоды появятся позже.
        </p>
      </div>

      {/* Сумма и кнопка в одну строку, а если блок для них узок (телефоны до ~359 px, колонка «Итого» на
          небольших десктопах) — сумма над кнопкой во всю ширину. Порог — ширина блока (@container), а не сумма:
          раскладка не меняется при смене количества. Пороги вмещают шестизначную сумму и кнопку (у md крупнее) */}
      <div className="mt-5 flex flex-wrap items-center justify-between gap-x-4 gap-y-3 md:mt-[30px]">
        <p className="text-xl font-medium whitespace-nowrap @max-[19.5rem]:basis-full md:text-4xl md:@max-[28rem]:basis-full">
          {total}
        </p>
        <Button
          type={action.onClick ? "button" : "submit"}
          onClick={action.onClick}
          disabled={action.disabled}
          aria-busy={action.busy || undefined}
          aria-describedby="checkout-demo-note"
          className="disabled:opacity-50 disabled:hover:bg-primary @max-[19.5rem]:w-full md:@max-[28rem]:w-full"
        >
          {action.label}
        </Button>
      </div>
      <p id="checkout-demo-note" className="mt-2 text-xs opacity-60 md:text-sm">
        Демонстрационный магазин: заказы сохраняются как тестовые, ресторан их не выполняет.
      </p>

      {/* role="alert" озвучивается при появлении, поэтому элемент добавляется вместе с сообщением */}
      {alert && <div role="alert">{alert}</div>}
      <div role="status">{status}</div>
    </div>
  );
}

/** Строка сообщения в блоке «Итого». */
export function SummaryMessage({ children }: { children: ReactNode }) {
  return <p className="mt-4 text-sm leading-[1.3] md:text-base">{children}</p>;
}
