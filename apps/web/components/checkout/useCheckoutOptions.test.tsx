// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { FetchCheckoutOptions } from "@/lib/api/browser";
import type { CheckoutOptions } from "@/lib/checkout-options";
import { deferred, makeCheckoutOptions } from "@/test-utils/fixtures";
import { useCheckoutOptions } from "./useCheckoutOptions";

/** Каждый вызов загрузчика возвращает свой управляемый ответ. */
function controlledFetch() {
  const requests: { response: ReturnType<typeof deferred<CheckoutOptions>>; signal?: AbortSignal }[] = [];
  const fetchOptions = vi.fn<FetchCheckoutOptions>(({ signal } = {}) => {
    const response = deferred<CheckoutOptions>();
    requests.push({ response, signal });
    return response.promise;
  });
  return { fetchOptions, requests };
}

describe("useCheckoutOptions", () => {
  it("loading → ready", async () => {
    const { fetchOptions, requests } = controlledFetch();
    const { result } = renderHook(() => useCheckoutOptions(fetchOptions));
    expect(result.current.state).toEqual({ status: "loading", options: null });

    const options = makeCheckoutOptions();
    await act(async () => requests[0].response.resolve(options));
    expect(result.current.state).toEqual({ status: "ready", options });
  });

  it("ошибка → reload → ready; автоповтора нет", async () => {
    const { fetchOptions, requests } = controlledFetch();
    const { result } = renderHook(() => useCheckoutOptions(fetchOptions));

    await act(async () => requests[0].response.reject(new Error("503")));
    expect(result.current.state).toEqual({ status: "error", options: null });
    expect(fetchOptions).toHaveBeenCalledTimes(1);

    act(() => result.current.reload());
    expect(result.current.state.status).toBe("loading");
    await act(async () => requests[1].response.resolve(makeCheckoutOptions()));
    expect(result.current.state.status).toBe("ready");
    expect(fetchOptions).toHaveBeenCalledTimes(2);
  });

  it("повторная загрузка: старые условия видны, но не считаются подтверждёнными", async () => {
    const { fetchOptions, requests } = controlledFetch();
    const { result } = renderHook(() => useCheckoutOptions(fetchOptions));
    const first = makeCheckoutOptions();
    await act(async () => requests[0].response.resolve(first));

    act(() => result.current.reload());
    expect(result.current.state).toEqual({ status: "loading", options: first });
  });

  it("ответ на устаревший запрос не применяется: побеждает последний", async () => {
    const { fetchOptions, requests } = controlledFetch();
    const { result } = renderHook(() => useCheckoutOptions(fetchOptions));

    act(() => result.current.reload());
    expect(requests).toHaveLength(2);
    expect(requests[0].signal?.aborted).toBe(true);

    const latest = makeCheckoutOptions({ maxOrderTotalMinorUnits: 1 });
    await act(async () => requests[1].response.resolve(latest));
    // Старый запрос отвечает позже нового — и успехом, и ошибкой: состояние не меняется
    await act(async () => requests[0].response.resolve(makeCheckoutOptions()));
    expect(result.current.state).toEqual({ status: "ready", options: latest });
  });

  it("устаревшая ошибка не затирает свежие условия", async () => {
    const { fetchOptions, requests } = controlledFetch();
    const { result } = renderHook(() => useCheckoutOptions(fetchOptions));
    act(() => result.current.reload());

    const latest = makeCheckoutOptions();
    await act(async () => requests[1].response.resolve(latest));
    await act(async () => requests[0].response.reject(new Error("aborted")));
    expect(result.current.state).toEqual({ status: "ready", options: latest });
  });

  it("размонтирование отменяет запрос, поздний ответ не вызывает обновлений", async () => {
    const { fetchOptions, requests } = controlledFetch();
    const errorSpy = vi.spyOn(console, "error");
    const { unmount } = renderHook(() => useCheckoutOptions(fetchOptions));

    unmount();
    expect(requests[0].signal?.aborted).toBe(true);
    await act(async () => requests[0].response.resolve(makeCheckoutOptions()));
    await waitFor(() => expect(errorSpy).not.toHaveBeenCalled());
    errorSpy.mockRestore();
  });
});
