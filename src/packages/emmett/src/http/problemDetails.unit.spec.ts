import { describe, it } from 'vitest';
import { defaultErrorToProblemDetailsMapping, ProblemDocument } from '.';
import { EmmettError } from '../errors';
import { assertDeepEqual, assertEqual, assertFalse } from '../testing';

void describe('ProblemDocument', () => {
  void it('uses about:blank as type when type is not given', () => {
    const problem = new ProblemDocument({ status: 404 });

    assertEqual('about:blank', problem.type);
  });

  void it('uses the given type', () => {
    const problem = new ProblemDocument({
      status: 402,
      type: 'https://example.com/probs/card-declined',
    });

    assertEqual('https://example.com/probs/card-declined', problem.type);
  });

  void it('uses the given title', () => {
    const problem = new ProblemDocument({
      status: 402,
      title: 'Card Declined',
    });

    assertEqual('Card Declined', problem.title);
  });

  void it('uses the given title even when type is about:blank', () => {
    const problem = new ProblemDocument({
      status: 409,
      type: 'about:blank',
      title: 'Room Already Booked',
    });

    assertEqual('Room Already Booked', problem.title);
  });

  void it('uses the HTTP reason phrase of the status as title when title is not given', () => {
    assertEqual('Bad Request', new ProblemDocument({ status: 400 }).title);
    assertEqual('Payment Required', new ProblemDocument({ status: 402 }).title);
    assertEqual('Not Found', new ProblemDocument({ status: 404 }).title);
    assertEqual('Conflict', new ProblemDocument({ status: 409 }).title);
    assertEqual(
      'Precondition Failed',
      new ProblemDocument({ status: 412 }).title,
    );
    assertEqual(
      'Internal Server Error',
      new ProblemDocument({ status: 500 }).title,
    );
  });

  void it('has no title when title is not given and the status has no reason phrase', () => {
    const problem = new ProblemDocument({ status: 499 });

    assertFalse('title' in problem);
  });

  void it('has no detail and instance when they are not given', () => {
    const problem = new ProblemDocument({ status: 404 });

    assertFalse('detail' in problem);
    assertFalse('instance' in problem);
  });

  void it('uses the given detail and instance', () => {
    const problem = new ProblemDocument({
      status: 404,
      detail: 'Shopping cart not found',
      instance: '/carts/123',
    });

    assertEqual('Shopping cart not found', problem.detail);
    assertEqual('/carts/123', problem.instance);
  });

  void it('copies extension members as top-level properties', () => {
    const problem = new ProblemDocument(
      { status: 402 },
      { balance: 30, accounts: ['/account/12345'] },
    );

    assertEqual(30, problem.balance);
    assertDeepEqual(['/account/12345'], problem.accounts);
  });

  void it('keeps standard members when extensions have members with the same name', () => {
    const problem = new ProblemDocument(
      { status: 409, title: 'Conflict', detail: 'Room is already booked' },
      {
        type: 'https://example.com/other',
        title: 'Other',
        status: 500,
        detail: 'Other detail',
        instance: '/other',
      },
    );

    assertDeepEqual(
      {
        type: 'about:blank',
        title: 'Conflict',
        status: 409,
        detail: 'Room is already booked',
      },
      { ...problem },
    );
  });

  void it('serializes to a flat JSON object with standard and extension members', () => {
    const problem = new ProblemDocument(
      {
        status: 402,
        type: 'https://example.com/probs/out-of-credit',
        title: 'You do not have enough credit.',
        detail: 'Your current balance is 30, but that costs 50.',
        instance: '/account/12345/msgs/abc',
      },
      { balance: 30 },
    );

    assertDeepEqual(
      {
        type: 'https://example.com/probs/out-of-credit',
        title: 'You do not have enough credit.',
        status: 402,
        detail: 'Your current balance is 30, but that costs 50.',
        instance: '/account/12345/msgs/abc',
        balance: 30,
      },
      JSON.parse(JSON.stringify(problem)),
    );
  });
});

void describe('defaultErrorToProblemDetailsMapping', () => {
  void it('maps EmmettError status and message', () => {
    const problem = defaultErrorToProblemDetailsMapping(
      new EmmettError({ status: 404, message: 'Shopping cart not found' }),
    );

    assertDeepEqual(
      {
        type: 'about:blank',
        title: 'Not Found',
        status: 404,
        detail: 'Shopping cart not found',
      },
      { ...problem },
    );
  });

  void it('does not expose code, details and cause of the error', () => {
    const problem = defaultErrorToProblemDetailsMapping(
      new EmmettError({
        status: 409,
        message: 'Room is already booked',
        code: 'X',
        details: { a: 1 },
        cause: new Error('c'),
      }),
    );

    assertDeepEqual(
      {
        type: 'about:blank',
        title: 'Conflict',
        status: 409,
        detail: 'Room is already booked',
      },
      { ...problem },
    );
  });

  void it('uses statusCode when error has no status', () => {
    const error = Object.assign(new Error('Body is invalid'), {
      statusCode: 400,
    });

    const problem = defaultErrorToProblemDetailsMapping(error);

    assertEqual(400, problem.status);
    assertEqual('Body is invalid', problem.detail);
  });

  void it('uses statusCode of a plain object', () => {
    const problem = defaultErrorToProblemDetailsMapping({ statusCode: 400 });

    assertEqual(400, problem.status);
  });

  void it('uses the deprecated errorCode when error has no status and statusCode', () => {
    const problem = defaultErrorToProblemDetailsMapping({ errorCode: 412 });

    assertEqual(412, problem.status);
  });

  void it('prefers status over statusCode', () => {
    const problem = defaultErrorToProblemDetailsMapping({
      status: 409,
      statusCode: 400,
    });

    assertEqual(409, problem.status);
  });

  void it('uses 500 when status is out of the HTTP status range', () => {
    const problem = defaultErrorToProblemDetailsMapping(
      new EmmettError({ status: 600, message: 'Unknown' }),
    );

    assertEqual(500, problem.status);
    assertEqual('Unknown', problem.detail);
  });

  void it('uses 500 Internal Server Error for a value that is not an error', () => {
    const problem = defaultErrorToProblemDetailsMapping(42);

    assertDeepEqual(
      {
        type: 'about:blank',
        title: 'Internal Server Error',
        status: 500,
        detail: 'Internal Server Error',
      },
      { ...problem },
    );
  });

  void it('uses a string error as detail', () => {
    const problem = defaultErrorToProblemDetailsMapping('Something failed');

    assertEqual(500, problem.status);
    assertEqual('Something failed', problem.detail);
  });
});
