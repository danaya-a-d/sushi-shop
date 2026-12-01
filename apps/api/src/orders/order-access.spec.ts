import type { Request } from 'express';
import { type OrderViewer, ownedBy, parseUuid } from './order-access.js';
import { orderLocation } from './orders.controller.js';

describe('ownedBy', () => {
  it('фильтр по гостевой сессии читателя', () => {
    expect(ownedBy({ guestSessionId: '0193b0c2-7a1b-7c3d-8e4f-0123456789ab' })).toEqual({
      guestSessionId: '0193b0c2-7a1b-7c3d-8e4f-0123456789ab',
    });
  });

  it('никогда не возвращает условие без владельца: без id сессии — ошибка, а не пустой фильтр', () => {
    // Значения, которые могли бы прийти из кода в обход типов. В Prisma
    // { guestSessionId: undefined } означало бы «все заказы».
    const broken: unknown[] = [
      {},
      { guestSessionId: undefined },
      { guestSessionId: null },
      { guestSessionId: '' },
      { guestSessionId: '   ' },
      { guestSessionId: 42 },
      { userId: 'user-1' },
      null,
      undefined,
    ];
    for (const viewer of broken) {
      expect(() => ownedBy(viewer as OrderViewer)).toThrow(/requires an owner/);
    }
  });

  it('возвращённый фильтр всегда содержит непустое значение владельца', () => {
    const filter = ownedBy({ guestSessionId: 'session-1' });
    expect(Object.keys(filter)).toEqual(['guestSessionId']);
    expect(Object.values(filter).every((value) => typeof value === 'string' && value !== '')).toBe(true);
  });
});

describe('parseUuid', () => {
  it('UUID приводится к нижнему регистру', () => {
    expect(parseUuid('0193B0C2-7A1B-7C3D-8E4F-0123456789AB')).toBe('0193b0c2-7a1b-7c3d-8e4f-0123456789ab');
  });

  it('не UUID — null', () => {
    for (const value of [
      undefined,
      '',
      'abc',
      '42',
      '0193b0c27a1b7c3d8e4f0123456789ab',
      "1' OR '1'='1",
      '0193b0c2-7a1b-7c3d-8e4f-0123456789ab/../x',
    ]) {
      expect(parseUuid(value)).toBeNull();
    }
  });
});

describe('orderLocation', () => {
  const request = (originalUrl: string) => ({ originalUrl }) as Request;
  const id = '0193b0c2-7a1b-7c3d-8e4f-0123456789ab';

  it('путь коллекции текущего запроса плюс id, с префиксом и без, без query', () => {
    expect(orderLocation(request('/api/orders'), id)).toBe(`/api/orders/${id}`);
    expect(orderLocation(request('/orders'), id)).toBe(`/orders/${id}`);
    expect(orderLocation(request('/api/orders/?x=1'), id)).toBe(`/api/orders/${id}`);
  });
});
