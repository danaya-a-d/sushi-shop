"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { type OrderClient, orderClient } from "@/lib/api/orders";
import type { OrderAttemptResult, OrderRejection } from "@/lib/order-outcome";
import { type OrderRequest, serializeOrderRequest } from "@/lib/order-request";
import {
  type PendingOrderStorage,
  clearPendingOrder,
  loadPendingOrder,
  markPendingOrderCreated,
  savePendingOrder,
} from "@/lib/pending-order";

/** Автоматических повторов после первой попытки (сеть, тайм-аут, 5xx) и паузы перед ними. */
export const AUTO_RETRY_DELAYS_MS = [1000, 2000] as const;
/** Retry-After сервера используется вместо паузы, если он не дольше этого (наш 503 присылает 1 с). */
const MAX_RETRY_AFTER_MS = 5000;

export type SubmissionError =
  /**
   * Ответа, подтверждающего результат, нет: заказ мог быть создан. Форма только для чтения,
   * повторить можно только тот же запрос с тем же ключом. rateLimited — последний повтор упёрся в лимит запросов
   */
  | { kind: "not-confirmed"; rateLimited: boolean }
  /** Ключ занят (другая сессия или другое содержимое): заказ мог быть оформлен раньше. Форма только для чтения */
  | { kind: "key-conflict" }
  /** Сервер не ответил, но запрос с заказом ещё не отправлялся (не удалось начать гостевую сессию) */
  | { kind: "connection" }
  /** Сервис временно недоступен (503), заказ этими попытками не создан */
  | { kind: "unavailable" }
  /** Лимит запросов платформы (WAF), заказ не создан */
  | { kind: "platform-rate-limit" }
  /** Сервер отклонил заказ (цены, наличие, лимит, данные): ничего не создано */
  | { kind: "rejected"; rejection: OrderRejection }
  /** Ошибка запроса, которую покупатель не исправит (ключ, Origin, размер тела) */
  | { kind: "request-failed" };

export type SubmissionState =
  | { status: "idle" }
  /** recovering — повтор запроса, сохранённого до перезагрузки страницы; retrying — автоматический повтор */
  | { status: "sending"; recovering: boolean; retrying: boolean }
  | { status: "created"; orderId: string }
  /** locked — форма только для чтения: исход прежней отправки не известен */
  | { status: "failed"; error: SubmissionError; locked: boolean };

export type CreatedOrder = {
  orderId: string;
  request: OrderRequest;
};

type Pending = {
  key: string;
  body: string;
  request: OrderRequest;
  /** Какая-то попытка с этим ключом осталась без однозначного ответа: заказ мог быть создан */
  uncertain: boolean;
  /** Ключ занят другим заказом (422 IDEMPOTENCY_KEY_REUSED) */
  conflict: boolean;
};

type UseOrderSubmissionOptions = {
  onCreated: (order: CreatedOrder) => void;
  /** Сервер отклонил заказ: обновить корзину, условия, показать ошибки полей */
  onRejected?: (rejection: OrderRejection) => void;
  client?: OrderClient;
  /** Для тестов: хранилище буфера повтора, пауза, время и генератор ключей */
  storage?: PendingOrderStorage | null;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  createKey?: () => string;
};

function defaultWait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

function retryDelay(result: Extract<OrderAttemptResult, { kind: "retryable" }>, index: number): number {
  const retryAfterMs = result.retryAfterSeconds === null ? null : result.retryAfterSeconds * 1000;
  return retryAfterMs !== null && retryAfterMs <= MAX_RETRY_AFTER_MS ? retryAfterMs : AUTO_RETRY_DELAYS_MS[index];
}

/**
 * Отправка заказа с защитой от дублей и потерь.
 *
 * - Новое намерение (тело отличается от ожидающего) получает новый Idempotency-Key; тот же запрос
 *   повторяется только с прежним ключом и прежней строкой тела.
 * - Перед первой попыткой нового заказа вызывается POST /guest-session: cookie, доказывающая владение
 *   заказом, есть до его создания. Повторы с прежним ключом сессию заново не запрашивают (только после 401).
 * - Ключ и тело сохраняются в sessionStorage до отправки. После перезагрузки неподтверждённый запрос
 *   повторяется автоматически один раз; без проверенной записи новый заказ автоматически не создаётся.
 * - Пока исход неизвестен, отправить можно только тот же запрос (форма только для чтения).
 * - Повторный вызов во время отправки игнорируется (синхронная защита от двойного нажатия).
 */
export function useOrderSubmission({
  onCreated,
  onRejected,
  client = orderClient,
  storage,
  wait = defaultWait,
  now = Date.now,
  createKey = () => crypto.randomUUID(),
}: UseOrderSubmissionOptions) {
  const [state, setState] = useState<SubmissionState>({ status: "idle" });
  /** Запрос, который отправляется или ждёт повтора: его показывает форма и его сумму — «Итого» */
  const [pending, setPending] = useState<OrderRequest | null>(null);
  /** Заказ, созданный ранее в этой вкладке, страница которого так и не открылась */
  const [createdEarlier, setCreatedEarlier] = useState<string | null>(null);

  const pendingRef = useRef<Pending | null>(null);
  const busyRef = useRef(false);
  const signalRef = useRef<AbortSignal | null>(null);

  // Колбэки и зависимости меняются между рендерами; отправка использует актуальные
  const deps = useRef({ onCreated, onRejected, client, storage, wait, now, createKey });
  useEffect(() => {
    deps.current = { onCreated, onRejected, client, storage, wait, now, createKey };
  });

  // undefined — хранилище браузера по умолчанию (в модуле pending-order)
  const store = () => (deps.current.storage === undefined ? undefined : deps.current.storage);

  const forget = useCallback((key: string) => {
    clearPendingOrder(key, store());
    if (pendingRef.current?.key === key) pendingRef.current = null;
    setPending(null);
  }, []);

  const run = useCallback(
    async (target: Pending, { recovering, newSession }: { recovering: boolean; newSession: boolean }) => {
      const signal = signalRef.current;
      if (!signal || busyRef.current) return;
      busyRef.current = true;
      const { client: api, wait: pause } = deps.current;
      const finish = (next: SubmissionState) => {
        busyRef.current = false;
        setState(next);
      };

      const fail = (error: SubmissionError) => {
        const locked = target.uncertain || target.conflict;
        // Исход однозначен (ничего не создано): запись больше не нужна, новое намерение получит новый ключ
        if (!locked) forget(target.key);
        const shown: SubmissionError =
          locked && !target.conflict
            ? { kind: "not-confirmed", rateLimited: error.kind === "platform-rate-limit" }
            : error;
        finish({ status: "failed", error: shown, locked });
      };

      setState({ status: "sending", recovering, retrying: false });

      if (newSession) {
        const ok = await api.ensureGuestSession(signal);
        if (signal.aborted) return;
        if (!ok) return fail({ kind: "connection" });
      }

      // До отправки: если ответ потеряется, запрос можно будет повторить и после перезагрузки
      // (запись того же ключа уже есть при повторе: её срок не продлевается)
      if (loadPendingOrder(store(), deps.current.now())?.key !== target.key) {
        savePendingOrder(
          { key: target.key, body: target.body, savedAt: deps.current.now(), orderId: null },
          store(),
        );
      }

      let retriesLeft = recovering ? 0 : AUTO_RETRY_DELAYS_MS.length;
      let sessionRenewed = false;

      for (;;) {
        const result = await api.createOrder({ key: target.key, body: target.body, signal });
        if (signal.aborted) return;

        switch (result.kind) {
          case "created": {
            markPendingOrderCreated(target.key, result.orderId, store(), deps.current.now());
            if (pendingRef.current?.key === target.key) pendingRef.current = null;
            finish({ status: "created", orderId: result.orderId });
            deps.current.onCreated({ orderId: result.orderId, request: target.request });
            return;
          }

          case "session-required": {
            // Сессии нет (истекла, cookie удалена): новая сессия и повтор с тем же ключом, один раз
            if (!sessionRenewed) {
              sessionRenewed = true;
              const ok = await api.ensureGuestSession(signal);
              if (signal.aborted) return;
              if (ok) continue;
            }
            return fail({ kind: "request-failed" });
          }

          case "rejected":
            // Сервер дошёл до проверок после ключа: заказа с этим ключом нет, неопределённость снята
            target.uncertain = false;
            forget(target.key);
            finish({ status: "failed", error: { kind: "rejected", rejection: result.rejection }, locked: false });
            deps.current.onRejected?.(result.rejection);
            return;

          case "key-conflict":
            // Не доказательство отсутствия заказа: запись остаётся, новый ключ сам не создаётся
            target.conflict = true;
            return fail({ kind: "key-conflict" });

          case "request-failed":
            return fail({ kind: "request-failed" });

          case "retryable": {
            if (!result.definite) target.uncertain = true;
            if (result.autoRetry && retriesLeft > 0) {
              const delay = retryDelay(result, AUTO_RETRY_DELAYS_MS.length - retriesLeft);
              retriesLeft -= 1;
              setState({ status: "sending", recovering, retrying: true });
              await pause(delay, signal);
              if (signal.aborted) return;
              continue;
            }
            return fail(
              result.reason === "platform-rate-limit"
                ? { kind: "platform-rate-limit" }
                : result.reason === "unavailable"
                  ? { kind: "unavailable" }
                  : // сеть или неожиданный ответ без неопределённости невозможны: такие попытки её создают
                    { kind: "not-confirmed", rateLimited: false },
            );
          }
        }
      }
    },
    [forget],
  );

  // Монтирование: сигнал отмены для всех отправок (размонтирование прерывает ожидание и повторы)
  // и восстановление после перезагрузки. В Strict Mode эффект выполняется дважды: первый повтор
  // отменяется и запускается заново с тем же ключом, что безопасно.
  useEffect(() => {
    const controller = new AbortController();
    signalRef.current = controller.signal;
    busyRef.current = false;

    const saved = loadPendingOrder(store(), deps.current.now());
    if (saved?.orderId) {
      setCreatedEarlier(saved.orderId);
    } else if (saved) {
      const { key, body, request } = saved;
      const target: Pending = { key, body, request, uncertain: true, conflict: false };
      pendingRef.current = target;
      setPending(saved.request);
      void run(target, { recovering: true, newSession: false });
    }

    return () => {
      controller.abort();
      // Next.js хранит ушедшую страницу скрытой (Activity) и при возврате снова запускает эффекты.
      // Прежнее состояние («оформлен», прерванная отправка) к следующему визиту не относится:
      // источник правды — запись в sessionStorage, её снова прочитает этот эффект
      pendingRef.current = null;
      setState({ status: "idle" });
      setPending(null);
      setCreatedEarlier(null);
    };
  }, [run]);

  /** Отправить заказ из формы. Во время отправки и при неизвестном исходе другого запроса ничего не делает. */
  const submit = useCallback(
    (request: OrderRequest) => {
      if (busyRef.current) return;
      const body = serializeOrderRequest(request);
      const current = pendingRef.current;
      if (current && (current.uncertain || current.conflict) && current.body !== body) return;

      setCreatedEarlier(null);
      if (current && current.body === body) {
        void run(current, { recovering: false, newSession: false });
        return;
      }
      const target: Pending = { key: deps.current.createKey(), body, request, uncertain: false, conflict: false };
      // Прежняя запись относилась к другому намерению, исход которого однозначен
      if (current) clearPendingOrder(current.key, store());
      pendingRef.current = target;
      setPending(request);
      void run(target, { recovering: false, newSession: true });
    },
    [run],
  );

  /** Повторить тот же запрос с тем же ключом (после неизвестного исхода или временной ошибки). */
  const retry = useCallback(() => {
    const current = pendingRef.current;
    if (!current || busyRef.current) return;
    void run(current, { recovering: false, newSession: false });
  }, [run]);

  /**
   * Отказаться от запроса после конфликта ключа (422 IDEMPOTENCY_KEY_REUSED) — только по явному решению
   * покупателя, после предупреждения о возможном втором заказе (CheckoutForm). Форма снова доступна, но
   * новый ключ появится лишь при следующей отправке. При простом неизвестном исходе отказ невозможен:
   * там безопасен только повтор того же запроса.
   */
  const discard = useCallback(() => {
    const current = pendingRef.current;
    if (busyRef.current || (current && !current.conflict)) return;
    if (current) forget(current.key);
    setState({ status: "idle" });
  }, [forget]);

  return { state, pending, createdEarlier, submit, retry, discard };
}
