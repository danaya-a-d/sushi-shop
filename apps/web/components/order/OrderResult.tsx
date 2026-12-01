"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { SectionTitle } from "@/components/ui/SectionTitle";
import { type OrderClient, orderClient } from "@/lib/api/orders";
import type { ApiOrder } from "@/lib/api/types";
import { clearPendingOrder, loadPendingOrder } from "@/lib/pending-order";
import { OrderDetails } from "./OrderDetails";

type LoadState =
  | { status: "loading" }
  | { status: "found"; order: ApiOrder }
  | { status: "not-found" }
  | { status: "error" };

type OrderResultProps = {
  id: string;
  /** В тестах подменяется */
  client?: OrderClient;
};

/**
 * Заказ покупателя. Данные всегда берутся из API (GET /api/orders/:id, без кэша), а не из буфера
 * повтора отправки: показывается только то, что сервер отдал владельцу. Чужой заказ, несуществующий
 * id и истёкшая сессия выглядят одинаково — так отвечает API.
 */
export function OrderResult({ id, client = orderClient }: OrderResultProps) {
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    void client.fetchOrder(id, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      if (result.status === "found") {
        // Заказ открыт: буфер повтора его отправки больше не нужен
        const pending = loadPendingOrder();
        if (pending?.orderId === id) clearPendingOrder(pending.key);
        setState({ status: "found", order: result.order });
      } else {
        setState({ status: result.status });
      }
    });
    return () => controller.abort();
  }, [id, client, attempt]);

  // Новое содержимое страницы — фокус на заголовок, чтобы экранный диктор начал с него
  useEffect(() => {
    if (state.status !== "loading") headingRef.current?.focus();
  }, [state.status]);

  const retry = useCallback(() => {
    setState({ status: "loading" });
    setAttempt((value) => value + 1);
  }, []);

  if (state.status === "loading") return <OrderResultSkeleton />;

  if (state.status === "found") return <OrderDetails order={state.order} headingRef={headingRef} />;

  if (state.status === "not-found") {
    return (
      <div className="text-center md:pt-10">
        <SectionTitle as="h1" className="outline-none max-md:text-[26px]">
          <span ref={headingRef} tabIndex={-1} className="outline-none">
            Заказ не найден
          </span>
        </SectionTitle>
        <p className="mx-auto mt-6 max-w-[640px] text-base leading-[1.3] md:text-xl">
          Такого заказа нет или он недоступен в этом браузере. Заказ можно посмотреть только в том
          браузере, в котором он был оформлен.
        </p>
        <Button href="/catalog" className="mt-8 md:mt-10">
          Вернуться в меню
        </Button>
      </div>
    );
  }

  return (
    <div className="text-center md:pt-10">
      <SectionTitle as="h1" className="max-md:text-[26px]">
        <span ref={headingRef} tabIndex={-1} className="outline-none">
          Не удалось загрузить заказ
        </span>
      </SectionTitle>
      <p role="alert" className="mx-auto mt-6 max-w-[640px] text-base leading-[1.3] md:text-xl">
        Проверьте подключение к интернету и попробуйте ещё раз.
      </p>
      <Button type="button" onClick={retry} className="mt-8 md:mt-10">
        Повторить
      </Button>
    </div>
  );
}

export function OrderResultSkeleton() {
  return (
    <div aria-busy="true" className="min-h-[50vh]">
      <p role="status" className="sr-only">
        Загружаем заказ…
      </p>
      <div aria-hidden="true" className="space-y-6">
        <div className="h-10 w-2/3 max-w-[480px] animate-pulse rounded-full bg-lavender md:h-12" />
        <div className="h-5 w-1/2 max-w-[360px] animate-pulse rounded-full bg-lavender" />
        <div className="h-40 animate-pulse rounded-[30px] bg-lime/60" />
      </div>
    </div>
  );
}
