-- Этап 8a: новые значения существующих enum. Отдельная миграция: значение, добавленное через
-- ALTER TYPE ... ADD VALUE, нельзя использовать в той же транзакции, а следующая миграция ссылается
-- на них в CHECK-ограничениях. Только добавления: текущий код и данные не затрагиваются.

-- Онлайн-оплата картой. Покупателю пока не предлагается: API принимает и возвращает в вариантах
-- оформления только CASH и CARD_ON_DELIVERY (CHECKOUT_PAYMENT_METHODS).
ALTER TYPE "PaymentMethod" ADD VALUE 'ONLINE_CARD';

-- Деньги заблокированы банком (AUTH), но не списаны; авторизация отменена без списания
ALTER TYPE "PaymentStatus" ADD VALUE 'AUTHORIZED' AFTER 'PENDING';
ALTER TYPE "PaymentStatus" ADD VALUE 'CANCELLED' AFTER 'FAILED';
