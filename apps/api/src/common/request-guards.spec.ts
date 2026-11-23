import type { Request, Response } from 'express';
import { ApiException } from './api-error.js';
import { createOriginCheck, vercelDeploymentOrigins } from './request-guards.js';

const fakeRequest = (method: string, headers: Record<string, string> = {}): Request => {
  const lower = Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
  );
  return { method, get: (name: string) => lower[name.toLowerCase()] } as unknown as Request;
};

describe('createOriginCheck', () => {
  const check = createOriginCheck(['http://localhost:3000', 'https://shop.example']);

  const run = (request: Request) => {
    const next = vi.fn();
    check(request, {} as Response, next);
    expect(next).toHaveBeenCalledTimes(1);
    return next.mock.calls[0]?.[0] as unknown;
  };

  const expectForbidden = (result: unknown) => {
    expect(result).toBeInstanceOf(ApiException);
    expect((result as ApiException).code).toBe('FORBIDDEN_ORIGIN');
    expect((result as ApiException).getStatus()).toBe(403);
  };

  it('разрешённый origin проходит, регистр не важен', () => {
    expect(run(fakeRequest('POST', { Origin: 'https://shop.example' }))).toBeUndefined();
    expect(run(fakeRequest('POST', { Origin: 'HTTP://LOCALHOST:3000' }))).toBeUndefined();
  });

  it('запрос без Origin (не браузер) проходит', () => {
    expect(run(fakeRequest('POST'))).toBeUndefined();
    expect(run(fakeRequest('DELETE', { 'Sec-Fetch-Site': 'same-origin' }))).toBeUndefined();
  });

  it('чужой origin отклоняется для всех изменяющих методов', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expectForbidden(run(fakeRequest(method, { Origin: 'https://evil.example' })));
    }
  });

  it('origin, отличающийся портом, схемой или поддоменом, — чужой', () => {
    expectForbidden(run(fakeRequest('POST', { Origin: 'http://localhost:3001' })));
    expectForbidden(run(fakeRequest('POST', { Origin: 'http://shop.example' })));
    expectForbidden(run(fakeRequest('POST', { Origin: 'https://evil.shop.example' })));
    expectForbidden(run(fakeRequest('POST', { Origin: 'https://shop.example.evil.example' })));
  });

  it('Origin: null (sandbox, file://, некоторые редиректы) отклоняется', () => {
    expectForbidden(run(fakeRequest('POST', { Origin: 'null' })));
  });

  it('Sec-Fetch-Site: cross-site отклоняется даже без Origin или с разрешённым Origin', () => {
    expectForbidden(run(fakeRequest('POST', { 'Sec-Fetch-Site': 'cross-site' })));
    expectForbidden(
      run(
        fakeRequest('POST', {
          'Sec-Fetch-Site': 'cross-site',
          Origin: 'https://shop.example',
        }),
      ),
    );
  });

  it('заголовки Host и X-Forwarded-* не делают origin своим', () => {
    expectForbidden(
      run(
        fakeRequest('POST', {
          Origin: 'https://evil.example',
          Host: 'evil.example',
          'X-Forwarded-Host': 'evil.example',
          'X-Forwarded-Proto': 'https',
        }),
      ),
    );
  });

  it('чтение и preflight не проверяются', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      expect(
        run(fakeRequest(method, { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' })),
      ).toBeUndefined();
    }
  });

  it('пустой список разрешённых: принимаются только запросы без Origin', () => {
    const strict = createOriginCheck([]);
    const next = vi.fn();
    strict(fakeRequest('POST', { Origin: 'http://localhost:3000' }), {} as Response, next);
    expectForbidden(next.mock.calls[0]?.[0]);
  });
});

describe('vercelDeploymentOrigins', () => {
  it('превращает системные адреса Vercel в https-origin', () => {
    expect(
      vercelDeploymentOrigins({
        VERCEL_URL: 'app-abc123-team.vercel.app',
        VERCEL_BRANCH_URL: 'app-git-feature-team.vercel.app',
        VERCEL_PROJECT_PRODUCTION_URL: 'Shop.Example',
      }),
    ).toEqual([
      'https://app-abc123-team.vercel.app',
      'https://app-git-feature-team.vercel.app',
      'https://shop.example',
    ]);
  });

  it('вне Vercel и для пустых значений — пустой список', () => {
    expect(vercelDeploymentOrigins({})).toEqual([]);
    expect(vercelDeploymentOrigins({ VERCEL_URL: '  ' })).toEqual([]);
  });
});
