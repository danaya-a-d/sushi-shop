import { BadRequestException } from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  getMutationOrigins,
  hideJsonParseErrorDetails,
  parseAllowedOrigins,
  parseApiPrefix,
} from './app.setup.js';

describe('getMutationOrigins', () => {
  it('объединяет WEB_ORIGINS и адреса деплоя Vercel без повторов', () => {
    expect(
      getMutationOrigins({
        WEB_ORIGINS: 'http://localhost:3000, https://shop.example/',
        VERCEL_URL: 'app-abc-team.vercel.app',
        VERCEL_PROJECT_PRODUCTION_URL: 'shop.example',
      }),
    ).toEqual(['http://localhost:3000', 'https://shop.example', 'https://app-abc-team.vercel.app']);
  });

  it('без настроек список пуст: принимаются только запросы без Origin', () => {
    expect(getMutationOrigins({})).toEqual([]);
  });
});

describe('hideJsonParseErrorDetails', () => {
  const run = (error: unknown) => {
    const next = vi.fn();
    hideJsonParseErrorDetails(error, {} as Request, {} as Response, next);
    return next.mock.calls[0]?.[0] as unknown;
  };

  it('ошибку разбора JSON заменяет нейтральной 400 без текста исходной ошибки', () => {
    const parseError = Object.assign(
      new SyntaxError('Unexpected token \'+\', "{"phone": +7701..." is not valid JSON'),
      { type: 'entity.parse.failed', status: 400, expose: true },
    );
    const replaced = run(parseError);
    expect(replaced).toBeInstanceOf(BadRequestException);
    expect((replaced as BadRequestException).message).toBe('Malformed JSON body');
  });

  it('прочие ошибки передаёт дальше без изменений', () => {
    const tooLarge = Object.assign(new Error('request entity too large'), {
      type: 'entity.too.large',
      status: 413,
    });
    expect(run(tooLarge)).toBe(tooLarge);
  });
});

describe('parseApiPrefix', () => {
  it('пусто или не задано — без префикса', () => {
    expect(parseApiPrefix('')).toBe('');
    expect(parseApiPrefix('  ')).toBe('');
    expect(parseApiPrefix(undefined)).toBe('');
  });

  it('нормализует слэши: /api, api/ и /api/ дают api', () => {
    expect(parseApiPrefix('/api')).toBe('api');
    expect(parseApiPrefix('api/')).toBe('api');
    expect(parseApiPrefix(' /api/ ')).toBe('api');
  });
});

describe('parseAllowedOrigins', () => {
  it('разбирает список, убирает пробелы и завершающие слэши', () => {
    expect(
      parseAllowedOrigins(' http://localhost:3000/ , https://shop.example '),
    ).toEqual(['http://localhost:3000', 'https://shop.example']);
  });

  it('пустое значение — пустой список (CORS выключен)', () => {
    expect(parseAllowedOrigins('')).toEqual([]);
    expect(parseAllowedOrigins(undefined)).toEqual([]);
  });
});
