"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Suspense } from "react";
import { NAV_ITEMS, type NavItem } from "@/data/site";

type NavLinksProps = {
  className?: string;
  linkClassName?: string;
  onNavigate?: () => void;
};

function isActive(pathname: string | null, item: NavItem) {
  if (pathname === null) return false;
  if (item.href === "/") return pathname === "/";
  return [item.href, ...(item.alsoActiveOn ?? [])].some((path) =>
    pathname.startsWith(path),
  );
}

/**
 * Основная навигация; активный пункт подчёркнут линией. Адрес читается внутри Suspense: на динамических
 * маршрутах (например /orders/[id]) он известен только в момент запроса. До него — те же ссылки без
 * подсветки (на статических страницах адрес известен при сборке, и запасной вариант не показывается).
 */
export function NavLinks(props: NavLinksProps) {
  return (
    <Suspense fallback={<NavList {...props} pathname={null} />}>
      <CurrentNavList {...props} />
    </Suspense>
  );
}

function CurrentNavList(props: NavLinksProps) {
  return <NavList {...props} pathname={usePathname()} />;
}

function NavList({
  className = "",
  linkClassName = "",
  onNavigate,
  pathname,
}: NavLinksProps & { pathname: string | null }) {
  return (
    <ul className={className}>
      {NAV_ITEMS.map((item) => {
        const active = isActive(pathname, item);
        return (
          <li key={item.href}>
            <Link
              href={item.href}
              onClick={onNavigate}
              aria-current={active ? "page" : undefined}
              className={`border-b border-transparent transition-ui hover:text-primary focus-visible:text-primary ${
                active ? "!border-ink" : ""
              } ${linkClassName}`}
            >
              {item.label}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
