// @vitest-environment jsdom
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { Activity } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrderAttemptResult } from "@/lib/order-outcome";
import { type OrderRequest, serializeOrderRequest } from "@/lib/order-request";
import { PENDING_ORDER_STORAGE_KEY, loadPendingOrder, savePendingOrder } from "@/lib/pending-order";
import { NETWORK_ERROR, createFakeOrderClient, deferred } from "@/test-utils/fixtures";
import { useOrderSubmission } from "./useOrderSubmission";

const request: OrderRequest = {
  customer: { name: "Айгерим Сапарова", phone: "+7 701 123-45-67" },
  delivery: { method: "pickup" },
  paymentMethod: "cash",
  comment: null,
  items: [{ productId: "1", quantity: 2 }],
  expectedTotalMinorUnits: 250_000,
};
const changed: OrderRequest = { ...request, expectedTotalMinorUnits: 260_000 };

const KEY_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const KEY_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const SERVER_503: OrderAttemptResult = {
  kind: "retryable",
  reason: "unavailable",
  definite: true,
  autoRetry: true,
  retryAfterSeconds: 1,
};
const WAF_429: OrderAttemptResult = {
  kind: "retryable",
  reason: "platform-rate-limit",
  definite: true,
  autoRetry: false,
  retryAfterSeconds: null,
};

let orders = createFakeOrderClient();
let wait = vi.fn<(ms: number, signal: AbortSignal) => Promise<void>>(async () => {});
let onCreated = vi.fn();
let onRejected = vi.fn();
let keys: string[] = [];

function setup() {
  return renderHook(() =>
    useOrderSubmission({
      client: orders.client,
      onCreated,
      onRejected,
      wait,
      createKey: () => keys.shift() ?? crypto.randomUUID(),
    }),
  );
}

const stored = () => loadPendingOrder();

beforeEach(() => {
  sessionStorage.clear();
  orders = createFakeOrderClient();
  wait = vi.fn(async () => {});
  onCreated = vi.fn();
  onRejected = vi.fn();
  keys = [KEY_A, KEY_B];
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

describe("useOrderSubmission: новый заказ", () => {
  it("сессия → запись в sessionStorage → POST /orders; 201 отмечается в записи", async () => {
    orders.createOrder.mockImplementationOnce(async ({ key, body }) => {
      // запись появилась до отправки: потерянный ответ можно повторить и после перезагрузки
      expect(stored()).toMatchObject({ key, body, orderId: null });
      expect(orders.ensureGuestSession).toHaveBeenCalledTimes(1);
      return { kind: "created", orderId: "00000000-0000-4000-8000-000000000001", order: null };
    });
    const { result } = setup();

    act(() => result.current.submit(request));
    expect(result.current.state).toEqual({ status: "sending", recovering: false, retrying: false });
    expect(result.current.pending).toEqual(request);

    await waitFor(() => expect(result.current.state.status).toBe("created"));
    expect(orders.sent()).toEqual([{ key: KEY_A, body: request }]);
    expect(onCreated).toHaveBeenCalledWith({
      orderId: "00000000-0000-4000-8000-000000000001",
      request,
    });
    expect(stored()?.orderId).toBe("00000000-0000-4000-8000-000000000001");
  });

  it("двойное нажатие: один запрос, одна сессия", async () => {
    const gate = deferred<OrderAttemptResult>();
    orders.respond(gate.promise);
    const { result } = setup();

    act(() => {
      result.current.submit(request);
      result.current.submit(request);
      result.current.submit(changed);
    });
    await waitFor(() => expect(orders.createOrder).toHaveBeenCalledTimes(1));
    act(() => result.current.submit(request));
    await act(async () => gate.resolve({ kind: "created", orderId: "00000000-0000-4000-8000-000000000009", order: null }));

    expect(orders.createOrder).toHaveBeenCalledTimes(1);
    expect(orders.ensureGuestSession).toHaveBeenCalledTimes(1);
    expect(onCreated).toHaveBeenCalledTimes(1);
  });

  it("не удалось начать сессию: заказ не отправляется, записи нет", async () => {
    orders.ensureGuestSession.mockResolvedValueOnce(false);
    const { result } = setup();

    act(() => result.current.submit(request));

    await waitFor(() => expect(result.current.state.status).toBe("failed"));
    expect(result.current.state).toEqual({ status: "failed", error: { kind: "connection" }, locked: false });
    expect(orders.createOrder).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY)).toBeNull();
  });
});

describe("useOrderSubmission: повторы с тем же ключом", () => {
  it("сеть: до двух автоповторов с паузами 1 и 2 с, тем же ключом и телом, без новой сессии", async () => {
    orders.respond(NETWORK_ERROR, NETWORK_ERROR);
    const { result } = setup();

    act(() => result.current.submit(request));

    await waitFor(() => expect(result.current.state.status).toBe("created"));
    const sent = orders.createOrder.mock.calls.map(([call]) => [call.key, call.body]);
    expect(sent).toEqual(Array(3).fill([KEY_A, serializeOrderRequest(request)]));
    expect(wait.mock.calls.map(([ms]) => ms)).toEqual([1000, 2000]);
    expect(orders.ensureGuestSession).toHaveBeenCalledTimes(1);
  });

  it("повторы исчерпаны: исход неизвестен, форма заблокирована, ручной повтор — тот же ключ", async () => {
    orders.respond(NETWORK_ERROR, NETWORK_ERROR, NETWORK_ERROR);
    const { result } = setup();

    act(() => result.current.submit(request));
    await waitFor(() => expect(result.current.state.status).toBe("failed"));
    expect(result.current.state).toEqual({
      status: "failed",
      error: { kind: "not-confirmed", rateLimited: false },
      locked: true,
    });
    expect(orders.createOrder).toHaveBeenCalledTimes(3);
    // запись остаётся: заказ мог быть создан
    expect(stored()).toMatchObject({ key: KEY_A, orderId: null });

    // другое тело при неизвестном исходе не отправляется, отказаться от запроса тоже нельзя
    act(() => result.current.submit(changed));
    act(() => result.current.discard());
    expect(result.current.state).toMatchObject({ status: "failed", locked: true });
    expect(stored()?.key).toBe(KEY_A);
    expect(orders.createOrder).toHaveBeenCalledTimes(3);

    act(() => result.current.retry());
    await waitFor(() => expect(result.current.state.status).toBe("created"));
    expect(orders.sent().map((call) => call.key)).toEqual([KEY_A, KEY_A, KEY_A, KEY_A]);
    expect(orders.ensureGuestSession).toHaveBeenCalledTimes(1);
  });

  it("тот же запрос через submit при неизвестном исходе — тот же ключ", async () => {
    orders.respond(NETWORK_ERROR, NETWORK_ERROR, NETWORK_ERROR);
    const { result } = setup();
    act(() => result.current.submit(request));
    await waitFor(() => expect(result.current.state.status).toBe("failed"));

    act(() => result.current.submit({ ...request }));
    await waitFor(() => expect(result.current.state.status).toBe("created"));
    expect(new Set(orders.sent().map((call) => call.key))).toEqual(new Set([KEY_A]));
  });

  it("503 с Retry-After: пауза по заголовку", async () => {
    orders.respond(SERVER_503);
    const { result } = setup();
    act(() => result.current.submit(request));
    await waitFor(() => expect(result.current.state.status).toBe("created"));
    expect(wait).toHaveBeenCalledWith(1000, expect.any(AbortSignal));
  });

  it("503 все три раза: заказ не создан, форма доступна, следующий заказ — новый ключ", async () => {
    orders.respond(SERVER_503, SERVER_503, SERVER_503);
    const { result } = setup();
    act(() => result.current.submit(request));
    await waitFor(() => expect(result.current.state.status).toBe("failed"));
    expect(result.current.state).toEqual({ status: "failed", error: { kind: "unavailable" }, locked: false });
    expect(sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY)).toBeNull();

    act(() => result.current.submit(request));
    await waitFor(() => expect(result.current.state.status).toBe("created"));
    expect(orders.sent().at(-1)?.key).toBe(KEY_B);
  });

  it("401: новая сессия и один повтор с тем же ключом", async () => {
    orders.respond({ kind: "session-required" });
    const { result } = setup();
    act(() => result.current.submit(request));
    await waitFor(() => expect(result.current.state.status).toBe("created"));
    expect(orders.ensureGuestSession).toHaveBeenCalledTimes(2);
    expect(orders.sent().map((call) => call.key)).toEqual([KEY_A, KEY_A]);
  });

  it("401 повторно: ошибка без бесконечных повторов", async () => {
    orders.respond({ kind: "session-required" }, { kind: "session-required" });
    const { result } = setup();
    act(() => result.current.submit(request));
    await waitFor(() => expect(result.current.state.status).toBe("failed"));
    expect(result.current.state).toMatchObject({ error: { kind: "request-failed" }, locked: false });
    expect(orders.createOrder).toHaveBeenCalledTimes(2);
  });
});

describe("useOrderSubmission: лимиты", () => {
  it("WAF 429 на первой попытке: без автоповтора, заказ не создан, форма доступна", async () => {
    orders.respond(WAF_429);
    const { result } = setup();
    act(() => result.current.submit(request));
    await waitFor(() => expect(result.current.state.status).toBe("failed"));
    expect(result.current.state).toEqual({ status: "failed", error: { kind: "platform-rate-limit" }, locked: false });
    expect(orders.createOrder).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });

  it("WAF 429 после потерянного ответа: исход по-прежнему неизвестен, повтор — тот же ключ", async () => {
    orders.respond(NETWORK_ERROR, WAF_429);
    const { result } = setup();
    act(() => result.current.submit(request));
    await waitFor(() => expect(result.current.state.status).toBe("failed"));
    expect(result.current.state).toEqual({
      status: "failed",
      error: { kind: "not-confirmed", rateLimited: true },
      locked: true,
    });
    expect(stored()?.key).toBe(KEY_A);
  });

  it("наш 429: отказ без повторов, запись удалена", async () => {
    const rejection = { code: "ORDER_RATE_LIMITED", retryAfterSeconds: 420 } as const;
    orders.respond({ kind: "rejected", rejection });
    const { result } = setup();
    act(() => result.current.submit(request));
    await waitFor(() => expect(result.current.state.status).toBe("failed"));
    expect(result.current.state).toEqual({ status: "failed", error: { kind: "rejected", rejection }, locked: false });
    expect(onRejected).toHaveBeenCalledWith(rejection);
    expect(sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY)).toBeNull();
  });
});

describe("useOrderSubmission: отказы и конфликт ключа", () => {
  it("CART_CHANGED после потерянного ответа снимает неопределённость: форма доступна, новый ключ", async () => {
    const rejection = { code: "CART_CHANGED", totalMinorUnits: 260_000 } as const;
    orders.respond(NETWORK_ERROR, { kind: "rejected", rejection });
    const { result } = setup();

    act(() => result.current.submit(request));
    await waitFor(() => expect(result.current.state.status).toBe("failed"));
    expect(result.current.state).toMatchObject({ locked: false, error: { kind: "rejected", rejection } });
    expect(onRejected).toHaveBeenCalledWith(rejection);
    expect(result.current.pending).toBeNull();
    expect(sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY)).toBeNull();

    act(() => result.current.submit(changed));
    await waitFor(() => expect(result.current.state.status).toBe("created"));
    expect(orders.sent().at(-1)).toEqual({ key: KEY_B, body: changed });
    // новый заказ — новая проверка сессии
    expect(orders.ensureGuestSession).toHaveBeenCalledTimes(2);
  });

  it("422 IDEMPOTENCY_KEY_REUSED: не повод для нового ключа; форма заблокирована, запись сохраняется", async () => {
    orders.respond(NETWORK_ERROR, { kind: "key-conflict" });
    const { result } = setup();

    act(() => result.current.submit(request));
    await waitFor(() => expect(result.current.state.status).toBe("failed"));
    expect(result.current.state).toEqual({ status: "failed", error: { kind: "key-conflict" }, locked: true });
    expect(stored()?.key).toBe(KEY_A);
    expect(orders.createOrder).toHaveBeenCalledTimes(2);

    act(() => result.current.submit(changed));
    expect(orders.createOrder).toHaveBeenCalledTimes(2);

    // только явное решение покупателя: запись удаляется, но сам отказ ничего не отправляет;
    // новый ключ появляется лишь при следующей отправке
    act(() => result.current.discard());
    expect(result.current.state).toEqual({ status: "idle" });
    expect(sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY)).toBeNull();
    expect(orders.createOrder).toHaveBeenCalledTimes(2);
    act(() => result.current.submit(changed));
    await waitFor(() => expect(result.current.state.status).toBe("created"));
    expect(orders.sent().at(-1)?.key).toBe(KEY_B);
  });
});

describe("useOrderSubmission: после перезагрузки", () => {
  const body = serializeOrderRequest(request);

  it("неподтверждённый запрос повторяется автоматически один раз: тот же ключ и тело, без новой сессии", async () => {
    savePendingOrder({ key: KEY_A, body, savedAt: Date.now(), orderId: null });
    const { result } = setup();

    expect(result.current.state).toEqual({ status: "sending", recovering: true, retrying: false });
    expect(result.current.pending).toEqual(request);
    await waitFor(() => expect(result.current.state.status).toBe("created"));
    expect(orders.createOrder).toHaveBeenCalledTimes(1);
    expect(orders.createOrder.mock.calls[0][0]).toMatchObject({ key: KEY_A, body });
    expect(orders.ensureGuestSession).not.toHaveBeenCalled();
    expect(onCreated).toHaveBeenCalledWith({ orderId: "00000000-0000-4000-8000-000000000001", request });
  });

  it("повтор после перезагрузки не удался: без автоповторов, ждёт решения покупателя", async () => {
    savePendingOrder({ key: KEY_A, body, savedAt: Date.now(), orderId: null });
    orders.respond(NETWORK_ERROR);
    const { result } = setup();

    await waitFor(() => expect(result.current.state.status).toBe("failed"));
    expect(result.current.state).toMatchObject({ locked: true, error: { kind: "not-confirmed" } });
    expect(orders.createOrder).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });

  it("заказ уже создан до перезагрузки: ничего не отправляется, есть ссылка на заказ", async () => {
    const orderId = "00000000-0000-4000-8000-000000000001";
    savePendingOrder({ key: KEY_A, body, savedAt: Date.now(), orderId });
    const { result } = setup();

    await waitFor(() => expect(result.current.createdEarlier).toBe(orderId));
    expect(result.current.state).toEqual({ status: "idle" });
    expect(orders.createOrder).not.toHaveBeenCalled();
  });

  it("повреждённая запись: новый заказ автоматически не создаётся", async () => {
    sessionStorage.setItem(PENDING_ORDER_STORAGE_KEY, JSON.stringify({ v: 1, key: KEY_A, body: "{}", savedAt: 1 }));
    const { result } = setup();

    await act(async () => {});
    expect(result.current.state).toEqual({ status: "idle" });
    expect(orders.createOrder).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY)).toBeNull();
  });

  it("уход со страницы прерывает ожидание: повторов после размонтирования нет", async () => {
    const paused = deferred<void>();
    wait.mockReturnValueOnce(paused.promise);
    orders.respond(NETWORK_ERROR);
    const { result, unmount } = setup();

    act(() => result.current.submit(request));
    await waitFor(() => expect(wait).toHaveBeenCalledTimes(1));
    unmount();
    await act(async () => paused.resolve());

    expect(orders.createOrder).toHaveBeenCalledTimes(1);
    expect(onCreated).not.toHaveBeenCalled();
    // запись остаётся: следующий заход на checkout повторит тот же запрос
    expect(stored()?.key).toBe(KEY_A);
  });
});

describe("useOrderSubmission: страница скрыта и показана снова (Activity в Next.js)", () => {
  it("после оформления и возврата на checkout — не «оформлен», а ссылка на заказ из записи", async () => {
    const hook: { current: ReturnType<typeof useOrderSubmission> | null } = { current: null };
    function Probe() {
      hook.current = useOrderSubmission({ client: orders.client, onCreated, wait, createKey: () => KEY_A });
      return null;
    }
    const view = render(
      <Activity mode="visible">
        <Probe />
      </Activity>,
    );

    act(() => hook.current?.submit(request));
    await waitFor(() => expect(hook.current?.state.status).toBe("created"));

    view.rerender(
      <Activity mode="hidden">
        <Probe />
      </Activity>,
    );
    view.rerender(
      <Activity mode="visible">
        <Probe />
      </Activity>,
    );

    await waitFor(() => expect(hook.current?.createdEarlier).toBe("00000000-0000-4000-8000-000000000001"));
    expect(hook.current?.state).toEqual({ status: "idle" });
    expect(hook.current?.pending).toBeNull();
    expect(orders.createOrder).toHaveBeenCalledTimes(1);
  });
});
