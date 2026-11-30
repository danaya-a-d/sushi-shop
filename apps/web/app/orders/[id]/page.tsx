import type { Metadata } from "next";
import { Suspense } from "react";
import { Container } from "@/components/layout/Container";
import { OrderResult, OrderResultSkeleton } from "@/components/order/OrderResult";

// Шапка читает usePathname() вне Suspense, поэтому маршрут с неизвестным при сборке параметром
// не получает статическую оболочку и рендерится по запросу целиком (у страниц товаров это даёт
// настоящий HTTP 404 для несуществующего slug). Cache Components при этом требует хотя бы один путь из
// generateStaticParams: как у товаров, это служебный id. Он не UUID, поэтому его страница сразу
// показывает «Заказ не найден» без запроса к API. Настоящие id не ограничены (dynamicParams по умолчанию)
// и рендерятся на каждый запрос; данные заказа сервер Next.js не получает и не кэширует.
const BUILD_PLACEHOLDER_ID = "__build-placeholder__";

export function generateStaticParams() {
  return [{ id: BUILD_PLACEHOLDER_ID }];
}

export const metadata: Metadata = {
  title: "Ваш заказ — I love Sushi",
  // Страница с персональными данными, доступна только владельцу заказа
  robots: { index: false, follow: false },
};

/** id читается внутри Suspense: это данные URL, общая оболочка страницы от них не зависит. */
async function OrderContent({ params }: Pick<PageProps<"/orders/[id]">, "params">) {
  const { id } = await params;
  // key: переход на другой заказ начинает загрузку заново, без данных предыдущего
  return <OrderResult key={id} id={id} />;
}

// Серверная оболочка без данных заказа: их загружает клиентский компонент. Cookie гостевой сессии
// выставлена с Path=/api и к запросу этой страницы не прикладывается, поэтому сервер Next.js заказ
// получить не может, и это намеренно: персональные данные не проходят через рендер и кэш страниц.
// Доступ проверяет API (GET /api/orders/:id), id из адреса без cookie ничего не открывает.
export default function OrderPage({ params }: PageProps<"/orders/[id]">) {
  return (
    <main className="lg:pb-[160px]">
      <Container className="mt-10 pb-20 md:mt-[100px] lg:pb-0">
        <Suspense fallback={<OrderResultSkeleton />}>
          <OrderContent params={params} />
        </Suspense>
      </Container>
    </main>
  );
}
