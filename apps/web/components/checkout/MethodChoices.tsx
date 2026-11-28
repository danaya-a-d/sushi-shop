import type { ReactNode } from "react";
import { Button } from "@/components/ui/Button";
import type { CheckoutOptionsState } from "./useCheckoutOptions";

type MethodChoicesProps = {
  state: CheckoutOptionsState;
  /** Сколько вариантов этого вида пришло из API (поддерживаемых frontend) */
  count: number;
  /** Что сказать, если вариантов нет */
  emptyMessage: string;
  /** Сообщение об ошибке загрузки с кнопкой повтора показывает только один раздел, чтобы не дублировать его */
  showError: boolean;
  onRetry: () => void;
  children: ReactNode;
};

const noticeClass = "rounded-[30px] bg-lavender px-5 py-4 text-base leading-[1.3] md:text-xl";

/**
 * Варианты доставки или оплаты в зависимости от загрузки условий из API: заглушки на время
 * первой загрузки, сообщение об ошибке с повтором, сообщение «вариантов нет» или сами варианты.
 */
export function MethodChoices({
  state,
  count,
  emptyMessage,
  showError,
  onRetry,
  children,
}: MethodChoicesProps) {
  if (state.status === "error") {
    if (!showError) {
      return (
        <p className="text-base leading-[1.3] opacity-60 md:text-xl">
          Варианты появятся после загрузки условий.
        </p>
      );
    }
    return (
      <div role="alert" className={noticeClass}>
        <p>
          Не удалось загрузить условия доставки и оплаты. Оформить заказ можно после успешной
          загрузки.
        </p>
        <Button type="button" size="s" onClick={onRetry} className="mt-3">
          Повторить
        </Button>
      </div>
    );
  }

  if (state.options === null) {
    // Первая загрузка: заглушки высотой с вариант, чтобы раздел не прыгал, когда варианты появятся
    return (
      <div aria-hidden="true" className="flex flex-col gap-5">
        {[0, 1].map((key) => (
          <div key={key} className="flex items-center gap-2.5 md:gap-3">
            <span className="size-5 shrink-0 rounded-full bg-lavender" />
            <span className="h-[21px] w-56 max-w-full rounded-full bg-lavender motion-safe:animate-pulse md:h-[31px] md:w-80" />
          </div>
        ))}
      </div>
    );
  }

  if (count === 0) {
    return (
      <p role="alert" className={noticeClass}>
        {emptyMessage}
      </p>
    );
  }

  return <div className="flex flex-col gap-5">{children}</div>;
}
