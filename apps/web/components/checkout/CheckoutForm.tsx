"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { CartLineItem } from "@/components/cart/CartLineItem";
import { useCart } from "@/components/cart/CartProvider";
import { CartStatusNotice } from "@/components/cart/CartStatusNotice";
import { Button } from "@/components/ui/Button";
import { type FetchCheckoutOptions, fetchCheckoutOptions } from "@/lib/api/browser";
import { claimOrderedCartRemoval } from "@/lib/cart-storage";
import type { OrderClient } from "@/lib/api/orders";
import {
  DELIVERY_METHOD_LABELS,
  PAYMENT_METHOD_LABELS,
  computeCheckoutTotal,
  getCheckoutBlocker,
} from "@/lib/checkout-options";
import {
  type CheckoutFormInput,
  type CheckoutFormValues,
  checkoutDefaultValues,
  checkoutSchema,
} from "@/lib/checkout-schema";
import { formatPrice } from "@/lib/format-price";
import { minorUnitsToMajor } from "@/lib/money";
import type { OrderRejection } from "@/lib/order-outcome";
import { buildOrderRequest, formFieldForServerPath, formValuesFromRequest } from "@/lib/order-request";
import { MethodChoices } from "./MethodChoices";
import { OrderSummary, type SummaryAction, SummaryMessage } from "./OrderSummary";
import { CreatedEarlierNotice, RestartWarning, submissionMessages } from "./submission-messages";
import { FieldError, RadioOption, TextAreaField, TextField } from "./fields";
import { checkoutHeading } from "./styles";
import { useCheckoutOptions } from "./useCheckoutOptions";
import { type CreatedOrder, useOrderSubmission } from "./useOrderSubmission";

type CheckoutFormProps = {
  /**
   * Серверный блок «Может понравиться»: передаётся готовым, чтобы остаться серверным компонентом.
   * Место в сетке формы он задаёт себе сам, без обёртки: если блока нет, пустой ячейки и лишнего
   * отступа в сетке тоже нет.
   */
  recommended: ReactNode;
  /** Загрузка условий оформления из API; в тестах подменяется */
  fetchOptions?: FetchCheckoutOptions;
  /** Клиент заказов (POST /guest-session, POST /orders); в тестах подменяется */
  orderClient?: OrderClient;
};

const ADDRESS_FIELDS = ["street", "house", "apartment", "floor", "intercom"] as const;

// Раздел формы: на tablet колонка полей 630 px (как в макете), на mobile и desktop занимает всю ширину колонки
const fieldsetClass = "min-w-0 md:max-w-[630px] lg:max-w-none";

/**
 * Оформление заказа. Корзина берётся из CartProvider (не копируется), условия оформления
 * (тарифы, способы, лимит) — из API, значения формы живут в React Hook Form, а их проверка
 * описана Zod-схемой. Итог считается из этих данных при каждом рендере и нигде не хранится.
 * Отправку, повторы и защиту от дублей ведёт useOrderSubmission; итоговую стоимость определяет сервер.
 */
export function CheckoutForm({
  recommended,
  fetchOptions = fetchCheckoutOptions,
  orderClient,
}: CheckoutFormProps) {
  const {
    items,
    lines,
    totalMinorUnits: itemsMinorUnits,
    totalKnown,
    status,
    hasUnavailable,
    canCheckout,
    isReady,
    increment,
    decrement,
    remove,
    removeOrdered,
    refresh,
  } = useCart();
  const router = useRouter();

  // Переход на checkout перепроверяет цены и наличие одним пакетным запросом
  // (если запрос уже идёт, например после загрузки страницы, повторный не создаётся)
  useEffect(() => {
    if (isReady) refresh();
  }, [isReady, refresh]);

  // Условия оформления загружаются параллельно с восстановлением и проверкой корзины
  const { state: optionsState, reload: reloadOptions } = useCheckoutOptions(fetchOptions);
  const options = optionsState.options;

  const {
    register,
    handleSubmit,
    control,
    clearErrors,
    setValue,
    setError,
    reset,
    formState: { errors, isSubmitted },
  } = useForm<CheckoutFormInput, unknown, CheckoutFormValues>({
    resolver: zodResolver(checkoutSchema),
    defaultValues: checkoutDefaultValues,
  });

  // useWatch подписывает на отдельные поля: форма перерисуется при смене способа, но не на каждый ввод в других полях
  const delivery = useWatch({ control, name: "delivery" });
  const payment = useWatch({ control, name: "payment" });
  const isCourier = delivery === "courier";

  // Сервер отклонил заказ: обновить то, из-за чего он отклонён. Форма и корзина сохраняются,
  // новая отправка (уже с новым ключом) — только по действию покупателя
  const handleRejected = (rejection: OrderRejection) => {
    switch (rejection.code) {
      case "CART_CHANGED":
      case "PRODUCTS_UNAVAILABLE":
      case "ORDER_TOTAL_LIMIT_EXCEEDED":
        refresh();
        reloadOptions();
        return;
      case "VALIDATION_FAILED": {
        // Сообщения сервера написаны для разработчика; покупателю — понятная просьба проверить поле
        const fields = new Set(rejection.errors.map((error) => formFieldForServerPath(error.path)));
        let first = true;
        for (const field of fields) {
          if (!field) continue;
          setError(field, { type: "server", message: "Проверьте это поле" }, { shouldFocus: first });
          first = false;
        }
        return;
      }
      case "ORDER_RATE_LIMITED":
        return;
    }
  };

  const handleCreated = ({ orderId, request }: CreatedOrder) => {
    // Оформленные количества убираются один раз на заказ во всех вкладках (отметка в localStorage рядом
    // с корзиной); добавленное за время отправки остаётся
    if (claimOrderedCartRemoval(orderId)) removeOrdered(request.items);
    // replace: «Назад» со страницы заказа не возвращает к оформлению уже отправленного заказа
    router.replace(`/orders/${orderId}`);
  };

  const submission = useOrderSubmission({
    onCreated: handleCreated,
    onRejected: handleRejected,
    client: orderClient,
  });
  const { state: submissionState, pending } = submission;
  const recovering = submissionState.status === "sending" && submissionState.recovering;
  // Конфликт ключа: «Оформить заново» сначала показывает предупреждение, отказ — только после подтверждения
  const [confirmingRestart, setConfirmingRestart] = useState(false);

  // После перезагрузки повторно отправляется сохранённый запрос: форма показывает именно его данные
  useEffect(() => {
    if (recovering && pending) reset(formValuesFromRequest(pending), { keepDefaultValues: true });
  }, [recovering, pending, reset]);

  // Условия из API изменились (первая загрузка, повтор): способ, которого среди них нет, снимается,
  // а не заменяется другим — пользователь сам выбирает из доступных, без выбора форма не отправится.
  // Неизвестные frontend варианты сюда не попадают вовсе (их отбрасывает toCheckoutOptions).
  useEffect(() => {
    if (optionsState.status !== "ready") return;
    const { deliveryMethods, paymentMethods } = optionsState.options;
    if (delivery !== "" && !deliveryMethods.some((method) => method.code === delivery)) {
      setValue("delivery", "", { shouldValidate: isSubmitted });
      // Адрес скрывается вместе с курьером: его ошибки больше не актуальны
      clearErrors([...ADDRESS_FIELDS]);
    }
    if (payment !== "" && !paymentMethods.some((method) => method.code === payment)) {
      setValue("payment", "", { shouldValidate: isSubmitted });
    }
  }, [optionsState, delivery, payment, isSubmitted, setValue, clearErrors]);

  const deliveryErrorId = useId();
  const paymentErrorId = useId();

  // Удалили позицию, на которой стоял фокус: кнопка исчезла, фокус «упал» на body.
  // Возвращаем его на заголовок раздела (в пустом состоянии он тоже есть).
  const headingRef = useRef<HTMLHeadingElement>(null);
  const lineCount = lines.length;
  const previousLines = useRef(lineCount);
  useEffect(() => {
    if (lineCount < previousLines.current && document.activeElement === document.body) {
      headingRef.current?.focus();
    }
    previousLines.current = lineCount;
  }, [lineCount]);

  // Пока корзина читается из localStorage, items пустой лишь потому, что данные ещё не прочитаны:
  // «Корзина пуста» показывать нельзя. Сервер и первый клиентский рендер совпадают (isReady = false).
  if (!isReady) {
    return (
      <div aria-busy="true" className="min-h-[50vh]">
        <p role="status" className="sr-only">
          Загружаем корзину…
        </p>
      </div>
    );
  }

  const createdEarlierNotice = submission.createdEarlier ? (
    <CreatedEarlierNotice orderId={submission.createdEarlier} className="mb-10 md:mb-[60px]" />
  ) : null;

  // Отправка идёт или её исход не известен: форма только для чтения, на экране — отправляемые данные
  const sending = submissionState.status === "sending" || submissionState.status === "created";
  const locked = submissionState.status === "failed" && submissionState.locked;
  const readOnly = sending || locked;
  const messages = submissionMessages(submissionState, { hasFieldErrors: Object.keys(errors).length > 0 });

  // Пустая корзина, но запрос ждёт отправки или повтора (например, корзину очистили в другой вкладке):
  // форма остаётся, чтобы было видно, что отправляется, и можно было повторить
  if (lines.length === 0 && !pending) {
    return (
      <div className="flex flex-col items-center pt-10 pb-20 text-center md:pt-[60px] md:pb-[140px] lg:pb-0">
        {createdEarlierNotice}
        <h2
          ref={headingRef}
          tabIndex={-1}
          className="font-heading text-[28px] leading-[1.3] outline-none md:text-4xl"
        >
          Корзина пуста
        </h2>
        <p className="mt-4 max-w-[420px] text-base leading-[1.3] md:text-xl">
          Добавьте роллы и суши из меню, чтобы оформить заказ.
        </p>
        <Button href="/catalog" className="mt-8 md:mt-10">
          Вернуться в меню
        </Button>
      </div>
    );
  }

  // Итог: товары + тариф выбранного способа из последних полученных условий, в целых тиынах.
  // null — способ не выбран или недоступен: сумма без подтверждённого тарифа не показывается.
  const checkoutTotal = options ? computeCheckoutTotal(itemsMinorUnits, delivery, options) : null;
  const blocker = optionsState.status === "ready" ? getCheckoutBlocker(optionsState.options) : null;

  // Отправить можно, только когда всё подтверждено сейчас: корзина проверена API, условия получены
  // в последней загрузке (во время повторной старые не считаются подтверждёнными), выбранные способы
  // среди доступных и сумма в пределах лимита сервера.
  const canSubmit =
    canCheckout &&
    optionsState.status === "ready" &&
    blocker === null &&
    checkoutTotal !== null &&
    !checkoutTotal.exceedsLimit &&
    optionsState.options.paymentMethods.some((method) => method.code === payment);

  // Сервер получает ровно ту сумму, которую видит покупатель, а окончательную стоимость определяет сам
  // (расхождение — 409 CART_CHANGED). Без подтверждённых условий отправки нет (кнопка к тому же заблокирована).
  const onValid = (values: CheckoutFormValues) => {
    if (!canSubmit || readOnly || !checkoutTotal) return;
    submission.submit(buildOrderRequest(values, items, checkoutTotal.totalMinorUnits));
  };

  const keyConflict = locked && submissionState.error.kind === "key-conflict";
  const action: SummaryAction = keyConflict
    ? confirmingRestart
      ? {
          label: "Да, оформить новый заказ",
          onClick: () => {
            setConfirmingRestart(false);
            submission.discard();
          },
          disabled: false,
        }
      : { label: "Оформить заново", onClick: () => setConfirmingRestart(true), disabled: false }
    : locked
      ? { label: "Повторить отправку", onClick: submission.retry, disabled: false }
    : sending
      ? { label: "Отправляем заказ…", disabled: true, busy: true }
      : { label: "Оформить заказ", disabled: !canSubmit };

  // Пока запрос отправляется или ждёт повтора, «Итого» показывает его сумму, а не пересчёт корзины
  const shownTotal = pending
    ? formatPrice(minorUnitsToMajor(pending.expectedTotalMinorUnits))
    : totalKnown && checkoutTotal
      ? formatPrice(minorUnitsToMajor(checkoutTotal.totalMinorUnits))
      : "—";

  const limitAlert =
    checkoutTotal?.exceedsLimit && options ? (
      <SummaryMessage>
        Сумма заказа больше {formatPrice(minorUnitsToMajor(options.maxOrderTotalMinorUnits))}. Уменьшите
        количество товаров, чтобы оформить заказ.
      </SummaryMessage>
    ) : null;

  return (
    <>
      {createdEarlierNotice}
      <form
        noValidate
        onSubmit={handleSubmit(onValid)}
        aria-busy={sending || undefined}
        // Mobile и tablet: одна колонка. С lg: слева форма, справа оплата и итог, ниже рекомендации
        className="grid grid-cols-[minmax(0,1fr)] gap-y-[60px] md:gap-y-[70px] lg:grid-cols-[minmax(0,630fr)_minmax(0,520fr)] lg:grid-rows-[auto_1fr_auto] lg:gap-x-10 lg:gap-y-0 xl:gap-x-[140px]"
      >
        {/* disabled у fieldset блокирует все поля и кнопки корзины внутри: отправляемый запрос не меняется */}
        <fieldset
          disabled={readOnly}
          className="flex min-w-0 flex-col gap-[60px] md:gap-[70px] lg:col-start-1 lg:row-span-2 lg:row-start-1"
        >
          <section aria-labelledby="checkout-items-title" className="lg:order-last">
            <h2
              id="checkout-items-title"
              ref={headingRef}
              tabIndex={-1}
              className={`${checkoutHeading} outline-none`}
            >
              Ваш заказ
            </h2>
            <CartStatusNotice
              status={status}
              hasUnavailable={hasUnavailable}
              onRetry={refresh}
              className="mb-5 md:mb-[30px]"
            />
            <ul className="flex flex-col gap-5 md:gap-10 lg:gap-[30px]">
              {lines.map((line) => (
                <CartLineItem
                  key={line.productId}
                  line={line}
                  onIncrement={() => increment(line.productId)}
                  onDecrement={() => decrement(line.productId)}
                  onRemove={() => remove(line.productId)}
                />
              ))}
            </ul>
          </section>

          <fieldset className={fieldsetClass}>
            <legend className={checkoutHeading}>Личные данные</legend>
            <div className="grid gap-5 md:grid-cols-2">
              <TextField
                label="Имя и фамилия"
                autoComplete="name"
                error={errors.name?.message}
                {...register("name")}
              />
              <TextField
                label="Номер телефона"
                type="tel"
                inputMode="tel"
                autoComplete="tel"
                error={errors.phone?.message}
                {...register("phone")}
              />
            </div>
          </fieldset>

          <fieldset
            className={fieldsetClass}
            aria-busy={optionsState.status === "loading" || undefined}
            aria-describedby={errors.delivery ? deliveryErrorId : undefined}
          >
            <legend className={checkoutHeading}>Доставка</legend>
            <MethodChoices
              state={optionsState}
              count={options?.deliveryMethods.length ?? 0}
              emptyMessage="Сейчас нет доступных способов доставки. Оформить заказ пока нельзя."
              showError
              onRetry={reloadOptions}
            >
              {options?.deliveryMethods.map((method) => (
                <RadioOption
                  key={method.code}
                  value={method.code}
                  label={
                    <>
                      {DELIVERY_METHOD_LABELS[method.code]}{" "}
                      <span className="text-accent">
                        (+{formatPrice(minorUnitsToMajor(method.feeMinorUnits))})
                      </span>
                    </>
                  }
                  {...register("delivery", {
                    // Не курьер: ошибки скрытых адресных полей больше не актуальны
                    onChange: (event) => {
                      if (event.target.value !== "courier") clearErrors([...ADDRESS_FIELDS]);
                    },
                  })}
                />
              ))}
            </MethodChoices>
            {errors.delivery?.message && (
              <FieldError id={deliveryErrorId}>{errors.delivery.message}</FieldError>
            )}
          </fieldset>

          {/* Комментарий нужен при любой доставке, адресные поля только курьеру.
              Скрытые поля размонтируются, но их значения остаются в форме и вернутся при выборе курьера */}
          <div className={`flex flex-col gap-5 md:gap-[30px] ${fieldsetClass}`}>
            {isCourier && (
              <fieldset className="min-w-0">
                <legend className={checkoutHeading}>Адрес доставки</legend>
                <div className="flex flex-col gap-5 md:gap-[30px]">
                  <TextField
                    label="Улица"
                    autoComplete="address-line1"
                    error={errors.street?.message}
                    {...register("street")}
                  />
                  <div className="grid grid-cols-2 gap-5 md:grid-cols-[103fr_179fr_118fr_173fr] lg:grid-cols-2 xl:grid-cols-[103fr_179fr_118fr_173fr]">
                    <TextField label="Дом" error={errors.house?.message} {...register("house")} />
                    <TextField
                      label="Квартира"
                      error={errors.apartment?.message}
                      {...register("apartment")}
                    />
                    <TextField label="Этаж" error={errors.floor?.message} {...register("floor")} />
                    <TextField
                      label="Домофон"
                      error={errors.intercom?.message}
                      {...register("intercom")}
                    />
                  </div>
                </div>
              </fieldset>
            )}
            <TextAreaField
              label="Комментарий к заказу"
              error={errors.comment?.message}
              {...register("comment")}
            />
          </div>
        </fieldset>

        <fieldset
          disabled={readOnly}
          className={`${fieldsetClass} lg:col-start-2 lg:row-start-1`}
          aria-busy={optionsState.status === "loading" || undefined}
          aria-describedby={errors.payment ? paymentErrorId : undefined}
        >
          <legend className={checkoutHeading}>Способ оплаты</legend>
          <MethodChoices
            state={optionsState}
            count={options?.paymentMethods.length ?? 0}
            emptyMessage="Сейчас нет доступных способов оплаты. Оформить заказ пока нельзя."
            showError={false}
            onRetry={reloadOptions}
          >
            {options?.paymentMethods.map((method) => (
              <RadioOption
                key={method.code}
                value={method.code}
                label={PAYMENT_METHOD_LABELS[method.code]}
                {...register("payment")}
              />
            ))}
            {/* Элемент макета, а не способ оплаты: своё имя группы, в значения формы и заказ не попадает.
                Онлайн-оплата появится как обычный способ из API (код и подпись в PAYMENT_METHOD_LABELS),
                тогда эта заглушка удаляется */}
            <RadioOption name="payment-online" value="" label="Картой на сайте" note="Скоро" disabled />
          </MethodChoices>
          {errors.payment?.message && (
            <FieldError id={paymentErrorId}>{errors.payment.message}</FieldError>
          )}
        </fieldset>

        <OrderSummary
          total={shownTotal}
          action={action}
          alert={
            messages.alert || limitAlert ? (
              <>
                {limitAlert}
                {messages.alert}
                {keyConflict && confirmingRestart && (
                  <RestartWarning onCancel={() => setConfirmingRestart(false)} />
                )}
              </>
            ) : null
          }
          status={
            <>
              {status === "loading" && <SummaryMessage>Проверяем цены и наличие товаров…</SummaryMessage>}
              {optionsState.status === "loading" && (
                <SummaryMessage>Загружаем условия доставки и оплаты…</SummaryMessage>
              )}
              {optionsState.status === "ready" && blocker === null && delivery === "" && (
                <SummaryMessage>Выберите способ доставки, чтобы увидеть итоговую сумму.</SummaryMessage>
              )}
              {messages.status}
            </>
          }
        />

        {recommended}
      </form>
    </>
  );
}
