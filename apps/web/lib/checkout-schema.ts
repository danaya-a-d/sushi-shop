import { z } from "zod";
import { isDeliveryMethod, isPaymentMethod } from "@/lib/checkout-options";

/**
 * Данные формы оформления заказа: единый источник правды для типов и проверок.
 * Zod-схема проверяет значения, а TypeScript-типы формы выводятся из неё, поэтому они не могут разойтись.
 *
 * Схема проверяет только то, что ввёл пользователь. Тарифов и доступности способов здесь нет:
 * их сообщает API (GET /checkout/options, см. lib/checkout-options.ts), а итог и условия
 * заказа пересчитывает и проверяет сервер.
 */

// Правила совпадают с серверной схемой (apps/api/src/orders/create-order.schema.ts): то, что прошло
// проверку формы, сервер не отклонит из-за формата.

// Буквы любых алфавитов (кириллица, латиница и т. д.), пробел, дефис, апостроф и точка.
// Именно пробел, а не любой пробельный символ: табуляцию и перевод строки сервер не принимает.
const NAME_PATTERN = /^\p{L}[\p{L}\p{M} '’.-]*$/u;
// Международный вид: необязательный «+», затем цифры и привычные разделители.
const PHONE_PATTERN = /^\+?[\d ().-]+$/;
const PHONE_MIN_DIGITS = 7;
// Максимум по стандарту E.164
const PHONE_MAX_DIGITS = 15;

// Управляющие символы (табуляция и т. п.) сервер не принимает; в комментарии разрешён только перевод строки
const NO_CONTROL_CHARS = /^\P{Cc}*$/u;
const NO_CONTROL_CHARS_EXCEPT_NEWLINE = /^(?:\n|\P{Cc})*$/u;
const CONTROL_CHARS_MESSAGE = "Уберите табуляцию и другие служебные символы";

function isValidPhone(value: string): boolean {
  if (!PHONE_PATTERN.test(value)) return false;
  const digits = value.replace(/\D/g, "").length;
  return digits >= PHONE_MIN_DIGITS && digits <= PHONE_MAX_DIGITS;
}

// Адресные поля: максимальная длина проверяется только для курьера (см. superRefine в схеме),
// иначе скрытое при самовывозе, но сохранённое в форме значение блокировало бы отправку.
const ADDRESS_LIMITS = {
  street: 100,
  house: 20,
  apartment: 20,
  floor: 10,
  intercom: 20,
} as const;

const ADDRESS_LIMIT_MESSAGES = {
  street: "Не больше 100 символов",
  house: "Не больше 20 символов",
  apartment: "Не больше 20 символов",
  floor: "Не больше 10 символов",
  intercom: "Не больше 20 символов",
} as const;

// Показывает только первую ошибку поля. Zod-овский `abort` здесь не годится: прерывающая ошибка поля
// отключает проверки всего объекта, и ошибки адреса не показывались бы, пока имя или телефон пусты.
function firstError(rules: readonly (readonly [valid: (value: string) => boolean, message: string])[]) {
  return (value: string, context: z.RefinementCtx) => {
    const failed = rules.find(([valid]) => !valid(value));
    if (failed) context.addIssue({ code: "custom", message: failed[1] });
  };
}

export const checkoutSchema = z
  .object({
    name: z
      .string()
      .trim()
      .superRefine(
        firstError([
          [(value) => value.length >= 1, "Введите имя и фамилию"],
          [(value) => value.length >= 2, "Имя слишком короткое"],
          [(value) => value.length <= 100, "Не больше 100 символов"],
          [(value) => NAME_PATTERN.test(value), "Используйте буквы, пробел и дефис"],
        ]),
      ),
    phone: z
      .string()
      .trim()
      .superRefine(
        firstError([
          [(value) => value.length >= 1, "Введите номер телефона"],
          [(value) => value.length <= 30, "Номер слишком длинный"],
          [isValidPhone, "Введите корректный номер телефона"],
        ]),
      ),
    // Пустая строка — способ не выбран (например, выбранный стал недоступен после обновления условий).
    // refine, а не z.enum: ошибка типа у enum прерывала бы проверки объекта, и вместе с ней пропадали бы
    // ошибки адреса. Предикат сужает тип результата до известных кодов.
    delivery: z.string().refine(isDeliveryMethod, "Выберите способ доставки"),
    // Адресные поля всегда присутствуют в значениях формы (чтобы введённое не терялось
    // при переключении доставки); обязательность и длина проверяются в superRefine ниже.
    street: z.string().trim(),
    house: z.string().trim(),
    apartment: z.string().trim(),
    floor: z.string().trim(),
    intercom: z.string().trim(),
    // Переводы строк приводятся к \n, как на сервере: \r — управляющий символ, а длина считается после замены
    comment: z
      .string()
      .transform((value) => value.replace(/\r\n?/g, "\n").trim())
      .superRefine(
        firstError([
          [(value) => value.length <= 500, "Не больше 500 символов"],
          [(value) => NO_CONTROL_CHARS_EXCEPT_NEWLINE.test(value), CONTROL_CHARS_MESSAGE],
        ]),
      ),
    payment: z.string().refine(isPaymentMethod, "Выберите способ оплаты"),
  })
  .superRefine((values, context) => {
    // Самовывоз: адрес скрыт и не участвует в проверке (значения остаются в форме)
    if (values.delivery !== "courier") return;

    if (values.street === "") {
      context.addIssue({ code: "custom", path: ["street"], message: "Укажите улицу" });
    }
    if (values.house === "") {
      context.addIssue({ code: "custom", path: ["house"], message: "Укажите дом" });
    }

    for (const field of Object.keys(ADDRESS_LIMITS) as (keyof typeof ADDRESS_LIMITS)[]) {
      if (values[field].length > ADDRESS_LIMITS[field]) {
        context.addIssue({ code: "custom", path: [field], message: ADDRESS_LIMIT_MESSAGES[field] });
      } else if (!NO_CONTROL_CHARS.test(values[field])) {
        context.addIssue({ code: "custom", path: [field], message: CONTROL_CHARS_MESSAGE });
      }
    }
  });

/** Значения полей формы (React Hook Form): способ может быть ещё не выбран */
export type CheckoutFormInput = z.input<typeof checkoutSchema>;
/** Проверенные данные формы */
export type CheckoutFormValues = z.output<typeof checkoutSchema>;

/** Способы по умолчанию применяются, только если API их предлагает (см. CheckoutForm). */
export const checkoutDefaultValues: CheckoutFormInput = {
  name: "",
  phone: "",
  delivery: "courier",
  street: "",
  house: "",
  apartment: "",
  floor: "",
  intercom: "",
  comment: "",
  payment: "card_on_delivery",
};
