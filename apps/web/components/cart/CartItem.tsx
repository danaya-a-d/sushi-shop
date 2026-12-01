import Image from "next/image";
import { MaskIcon } from "@/components/ui/MaskIcon";
import { QuantityControl } from "@/components/ui/QuantityControl";
import { MAX_QUANTITY } from "@/lib/cart";
import { formatPrice, formatWeight } from "@/lib/format-price";
import type { Product } from "@/types/product";

type CartItemProps = {
  product: Product;
  quantity: number;
  onIncrement: () => void;
  onDecrement: () => void;
  onRemove: () => void;
};

/**
 * Позиция корзины (CartDrawer и checkout). Количество и действия приходят пропсами (состояние в
 * CartProvider). Справа от фото название и кнопка удаления, вес, внизу количество и сумма позиции.
 * Меньше 1 шт «−» не уменьшает: позиция удаляется только кнопкой удаления.
 */
export function CartItem({
  product,
  quantity,
  onIncrement,
  onDecrement,
  onRemove,
}: CartItemProps) {
  return (
    <li className="flex gap-4 md:gap-5">
      <div className="grid h-[88px] w-[105px] shrink-0 place-items-center rounded-[30px] bg-lime md:h-[164px] md:w-[191px] md:rounded-[100px]">
        <div className="relative h-[80%] w-[80%]">
          <Image
            src={product.image.src}
            alt=""
            fill
            sizes="(min-width: 768px) 150px, 84px"
            className="object-contain"
          />
        </div>
      </div>

      {/* @container: строку «количество + цена» раскладывает ширина самой колонки, а не экрана */}
      <div className="@container grid min-w-0 flex-1 grid-cols-[1fr_auto] content-start gap-x-3 gap-y-1 md:grid-rows-[auto_auto_1fr]">
        <h3 className="line-clamp-2 font-heading text-base leading-[1.3] md:text-[32px]">
          {product.name}
        </h3>

        <button
          type="button"
          onClick={onRemove}
          aria-label={`Удалить из корзины: ${product.name}`}
          className="relative size-6 cursor-pointer justify-self-end text-primary transition-ui-fast after:absolute after:-inset-2 after:content-[''] hover:text-primary-hover focus-visible:text-primary-hover md:size-8"
        >
          <MaskIcon src="/icons/delete.svg" className="size-full" />
        </button>

        <p className="col-span-2 text-xs leading-[1.3] font-medium opacity-60 md:text-base">
          {formatWeight(product.weight)}
        </p>

        {/* Сумма позиции и количество. Раскладку выбирает ширина колонки (container query), а не содержимое,
            поэтому она не перескакивает при смене количества:
            - уже 13.25rem (экраны примерно до 372 px): сумма отдельной строкой над контролом, слева;
            - шире: контрол слева, сумма справа в одну строку (13.25rem вмещают «99 шт» и пятизначную сумму).
            flex-wrap-reverse — запас для очень длинной суммы: она переносится строкой выше, а не накладывается */}
        <div className="col-span-2 mt-2 flex flex-wrap-reverse items-center gap-x-2 gap-y-2 md:mt-0 md:self-end">
          <QuantityControl
            quantity={quantity}
            min={1}
            max={MAX_QUANTITY}
            productName={product.name}
            onIncrement={onIncrement}
            onDecrement={onDecrement}
          />
          <p className="ml-auto text-right text-base leading-[1.3] font-medium whitespace-nowrap @max-[13.25rem]:basis-full @max-[13.25rem]:text-left md:text-2xl">
            {formatPrice(product.price * quantity)}
          </p>
        </div>
      </div>
    </li>
  );
}
