"use client";

import { useCallback, useEffect, useState } from "react";
import type { FetchCheckoutOptions } from "@/lib/api/browser";
import type { CheckoutOptions } from "@/lib/checkout-options";

/**
 * - loading — запрос идёт (при повторной загрузке последние условия остаются для отображения,
 *   но подтверждёнными не считаются);
 * - ready   — условия получены из API в этой попытке;
 * - error   — получить условия не удалось: оформление закрыто до успешного повтора.
 */
export type CheckoutOptionsState =
  | { status: "loading"; options: CheckoutOptions | null }
  | { status: "ready"; options: CheckoutOptions }
  | { status: "error"; options: null };

/**
 * Условия оформления из API для формы checkout. Автоповтора нет (при недоступном API не возникает
 * цикл запросов): повтор — по действию пользователя через reload(). Ответ на устаревший запрос
 * не применяется: новый запрос и размонтирование отменяют предыдущий.
 */
export function useCheckoutOptions(fetchOptions: FetchCheckoutOptions): {
  state: CheckoutOptionsState;
  reload: () => void;
} {
  const [state, setState] = useState<CheckoutOptionsState>({ status: "loading", options: null });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    fetchOptions({ signal: controller.signal }).then(
      (options) => {
        if (!controller.signal.aborted) setState({ status: "ready", options });
      },
      () => {
        if (!controller.signal.aborted) setState({ status: "error", options: null });
      },
    );
    return () => controller.abort();
  }, [fetchOptions, attempt]);

  const reload = useCallback(() => {
    setState((current) => ({ status: "loading", options: current.options }));
    setAttempt((n) => n + 1);
  }, []);

  return { state, reload };
}
