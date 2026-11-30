import Link from "next/link";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/Button";
import type { OrderRejection } from "@/lib/order-outcome";
import { SummaryMessage } from "./OrderSummary";
import type { SubmissionError, SubmissionState } from "./useOrderSubmission";

// Тексты состояния отправки для блока «Итого». Заполненная форма при любой ошибке сохраняется.

const linkClass = "underline underline-offset-2 hover:text-primary-hover";

function rejectionText(rejection: OrderRejection, hasFieldErrors: boolean): string {
  switch (rejection.code) {
    case "CART_CHANGED":
      return "Цены или стоимость доставки изменились. Проверьте новую сумму и оформите заказ ещё раз.";
    case "PRODUCTS_UNAVAILABLE":
      return "Некоторые товары закончились. Удалите их из корзины и оформите заказ ещё раз.";
    case "ORDER_TOTAL_LIMIT_EXCEEDED":
      return "Сумма заказа больше допустимой. Уменьшите количество товаров, чтобы оформить заказ.";
    case "VALIDATION_FAILED":
      return hasFieldErrors
        ? "Проверьте выделенные поля и оформите заказ ещё раз."
        : "Не удалось оформить заказ: проверьте состав и данные заказа.";
    case "ORDER_RATE_LIMITED": {
      const minutes = rejection.retryAfterSeconds === null ? null : Math.ceil(rejection.retryAfterSeconds / 60);
      return minutes === null
        ? "Слишком много заказов за короткое время. Попробуйте позже."
        : `Слишком много заказов за короткое время. Попробуйте через ${minutes} мин.`;
    }
  }
}

function errorText(error: SubmissionError, hasFieldErrors: boolean): ReactNode {
  switch (error.kind) {
    case "not-confirmed":
      return (
        <>
          Не удалось получить ответ сервера, поэтому заказ мог быть уже оформлен. Повторите отправку:
          тот же заказ дважды не оформится.
          {error.rateLimited && " Сейчас слишком много запросов, подождите немного перед повтором."}
        </>
      );
    case "key-conflict":
      return (
        <>
          Не удалось подтвердить заказ: возможно, он уже был оформлен раньше, например в другой вкладке.
          Прежде чем оформлять заново, убедитесь, что первый заказ не пришёл.
        </>
      );
    case "connection":
      return "Не удалось связаться с сервером, заказ не отправлен. Проверьте подключение и попробуйте ещё раз.";
    case "unavailable":
      return "Сервис временно недоступен, заказ не оформлен. Попробуйте ещё раз через минуту.";
    case "platform-rate-limit":
      return "Слишком много запросов, заказ не оформлен. Подождите немного и попробуйте снова.";
    case "request-failed":
      return "Не удалось отправить заказ. Обновите страницу и попробуйте снова.";
    case "rejected":
      return rejectionText(error.rejection, hasFieldErrors);
  }
}

/** Ошибка отправки (role="alert") и ход отправки (role="status"). */
export function submissionMessages(
  state: SubmissionState,
  { hasFieldErrors }: { hasFieldErrors: boolean },
): { alert: ReactNode; status: ReactNode } {
  switch (state.status) {
    case "idle":
      return { alert: null, status: null };
    case "sending":
      return {
        alert: null,
        status: (
          <SummaryMessage>
            {state.recovering
              ? "Проверяем ранее отправленный заказ…"
              : state.retrying
                ? "Сервер не ответил, повторяем отправку…"
                : "Отправляем заказ…"}
          </SummaryMessage>
        ),
      };
    case "created":
      return {
        alert: null,
        status: (
          <SummaryMessage>
            Заказ оформлен. Открываем страницу заказа…{" "}
            <Link href={`/orders/${state.orderId}`} className={linkClass}>
              Перейти к заказу
            </Link>
          </SummaryMessage>
        ),
      };
    case "failed":
      return { alert: <SummaryMessage>{errorText(state.error, hasFieldErrors)}</SummaryMessage>, status: null };
  }
}

/**
 * Предупреждение перед отказом от неподтверждённого заказа после конфликта ключа. Новый ключ появится только
 * при следующей отправке, но если первый заказ существует, она создаст второй — покупатель должен это знать.
 */
export function RestartWarning({ onCancel }: { onCancel: () => void }) {
  return (
    <div className="mt-4 rounded-[30px] bg-lavender px-5 py-4">
      <p className="text-sm leading-[1.3] md:text-base">
        Если первый заказ всё-таки оформлен, новая отправка создаст второй заказ. Продолжайте, только если
        уверены, что первого заказа нет.
      </p>
      <Button type="button" size="s" variant="secondary" onClick={onCancel} className="mt-3">
        Отмена
      </Button>
    </div>
  );
}

/** Заказ уже оформлен в этой вкладке, но его страница не открылась (например, переход прервали). */
export function CreatedEarlierNotice({ orderId, className = "" }: { orderId: string; className?: string }) {
  return (
    <p role="status" className={`rounded-[30px] bg-lavender px-5 py-4 text-base leading-[1.3] md:text-xl ${className}`}>
      Ваш заказ уже оформлен.{" "}
      <Link href={`/orders/${orderId}`} className={linkClass}>
        Посмотреть заказ
      </Link>
    </p>
  );
}
