import {
  BadRequestException,
  HttpStatus,
  InternalServerErrorException,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { ApiException } from './api-error.js';
import { toApiErrorBody } from './api-exception.filter.js';

describe('toApiErrorBody', () => {
  it('ApiException: свой код, сообщение, errors и details', () => {
    const exception = new ApiException(
      HttpStatus.CONFLICT,
      'CART_CHANGED',
      'Cart has changed',
      {
        errors: [{ path: 'items.0.productId', message: 'Unavailable' }],
        details: { missing: ['9'] },
      },
    );
    expect(toApiErrorBody(exception)).toEqual({
      statusCode: 409,
      code: 'CART_CHANGED',
      message: 'Cart has changed',
      errors: [{ path: 'items.0.productId', message: 'Unavailable' }],
      details: { missing: ['9'] },
    });
  });

  it('ApiException без дополнительных полей не добавляет errors и details', () => {
    const body = toApiErrorBody(
      new ApiException(HttpStatus.UNPROCESSABLE_ENTITY, 'LIMIT', 'Too much'),
    );
    expect(body).toEqual({ statusCode: 422, code: 'LIMIT', message: 'Too much' });
  });

  it('Retry-After и причина ошибки в тело ответа не попадают', () => {
    const body = toApiErrorBody(
      new ApiException(HttpStatus.SERVICE_UNAVAILABLE, 'SERVICE_UNAVAILABLE', 'Retry later', {
        retryAfterSeconds: 1,
        cause: new Error('lock timeout on row with +77011234567'),
      }),
    );
    expect(body).toEqual({ statusCode: 503, code: 'SERVICE_UNAVAILABLE', message: 'Retry later' });
  });

  it('стандартные исключения NestJS: код по статусу, сообщение сохраняется', () => {
    expect(toApiErrorBody(new BadRequestException('Invalid cursor'))).toEqual({
      statusCode: 400,
      code: 'BAD_REQUEST',
      message: 'Invalid cursor',
    });
    expect(toApiErrorBody(new NotFoundException('Product "x" not found'))).toEqual({
      statusCode: 404,
      code: 'NOT_FOUND',
      message: 'Product "x" not found',
    });
  });

  it('список сообщений объединяется в строку', () => {
    const body = toApiErrorBody(new BadRequestException(['first', 'second']));
    expect(body.message).toBe('first; second');
  });

  it('исключение без сообщения получает сообщение по умолчанию', () => {
    expect(toApiErrorBody(new PayloadTooLargeException())).toEqual({
      statusCode: 413,
      code: 'PAYLOAD_TOO_LARGE',
      message: 'Payload Too Large',
    });
  });

  it('HTTP-исключение 5xx не раскрывает своё сообщение', () => {
    expect(
      toApiErrorBody(new InternalServerErrorException('db password is wrong')),
    ).toEqual({ statusCode: 500, code: 'INTERNAL_ERROR', message: 'Internal server error' });
  });

  it('ошибка парсера тела (http-errors, expose) — её статус, но без текста ошибки', () => {
    const parserError = Object.assign(new SyntaxError('Unexpected token } in JSON at "secret"'), {
      status: 400,
      statusCode: 400,
      expose: true,
      type: 'entity.parse.failed',
    });
    expect(toApiErrorBody(parserError)).toEqual({
      statusCode: 400,
      code: 'BAD_REQUEST',
      message: 'Bad request',
    });

    const tooLarge = Object.assign(new Error('request entity too large'), {
      status: 413,
      expose: true,
    });
    expect(toApiErrorBody(tooLarge)).toEqual({
      statusCode: 413,
      code: 'PAYLOAD_TOO_LARGE',
      message: 'Request body is too large',
    });
  });

  it('любая другая ошибка — 500 без подробностей', () => {
    const internal = { statusCode: 500, code: 'INTERNAL_ERROR', message: 'Internal server error' };
    expect(toApiErrorBody(new Error('connection refused to 10.0.0.1'))).toEqual(internal);
    expect(toApiErrorBody('boom')).toEqual(internal);
    expect(toApiErrorBody(null)).toEqual(internal);
    // статус клиентской ошибки без expose: true не доверяем
    expect(toApiErrorBody(Object.assign(new Error('x'), { status: 400 }))).toEqual(internal);
  });
});
