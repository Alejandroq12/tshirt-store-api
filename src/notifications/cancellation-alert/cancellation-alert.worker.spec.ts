import { Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { Job } from 'bullmq';

import type { PrismaService } from '../../prisma/prisma.service';
import type { ManagerMailService } from '../manager-mail/manager-mail.service';
import {
  type CancellationAlertJob,
  SEND_CANCELLATION_ALERT_JOB,
} from './cancellation-alert.queue';
import { CancellationAlertWorker } from './cancellation-alert.worker';

const ORDER_ID = '22222222-2222-4222-8222-222222222222';

const job = (name = SEND_CANCELLATION_ALERT_JOB) =>
  ({
    id: `cancellation-alert-${ORDER_ID}`,
    name,
    attemptsMade: 1,
    data: { orderId: ORDER_ID },
  }) as Job<CancellationAlertJob>;

const dueOrder = {
  id: ORDER_ID,
  cancellationAlertDueAt: new Date() as Date | null,
  items: [
    {
      quantity: 2,
      productName: 'Classic Crew',
      size: 'M',
      color: 'Blue',
      skuCode: 'CREW-BLUE-M',
    },
    {
      quantity: 1,
      productName: 'Heavy Tee',
      size: 'S',
      color: 'White',
      skuCode: 'HEAVY-WHITE-S',
    },
  ],
};

describe('CancellationAlertWorker', () => {
  const findUnique = jest.fn();
  const executeRaw = jest.fn<Promise<number>, [Prisma.Sql]>();
  const send = jest.fn();
  const worker = new CancellationAlertWorker(
    {
      order: { findUnique },
      $executeRaw: executeRaw,
    } as unknown as PrismaService,
    { send } as unknown as ManagerMailService,
  );
  let logged: jest.SpyInstance;

  const expectCleared = () => {
    expect(executeRaw).toHaveBeenCalledTimes(1);
    const [query] = executeRaw.mock.calls[0];
    expect(query.strings.join('?')).toBe(
      'UPDATE orders SET cancellation_alert_due_at = NULL WHERE id = ?::uuid',
    );
    expect(query.values).toEqual([ORDER_ID]);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    findUnique.mockResolvedValue(dueOrder);
    executeRaw.mockResolvedValue(1);
    send.mockResolvedValue(null);
    logged = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('names the order and its lines, and clears the mark after the email', async () => {
    await worker.process(job());

    expect(send.mock.calls).toEqual([
      [
        {
          subject: 'Do not ship a cancelled order',
          text: [
            'The client cancelled an order that was being prepared. Do not ship it.',
            '',
            `Order: ${ORDER_ID}`,
            '2 x Classic Crew, M, Blue (CREW-BLUE-M)',
            '1 x Heavy Tee, S, White (HEAVY-WHITE-S)',
          ].join('\n'),
        },
      ],
    ]);
    expectCleared();
    expect(send.mock.invocationCallOrder[0]).toBeLessThan(
      executeRaw.mock.invocationCallOrder[0],
    );
    expect(logged).not.toHaveBeenCalled();
  });

  it.each([
    ['an order that no longer exists', null],
    [
      'an order with no alert due',
      { ...dueOrder, cancellationAlertDueAt: null },
    ],
  ])('sends nothing for %s', async (_case, stored) => {
    findUnique.mockResolvedValue(stored);

    await worker.process(job());

    expect(send).not.toHaveBeenCalled();
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('clears the mark with an error line when nobody can be told', async () => {
    send.mockResolvedValue('there are no managers');

    await worker.process(job());

    expectCleared();
    expect(logged.mock.calls).toEqual([
      [
        { orderId: ORDER_ID },
        'cancellation alert dropped: there are no managers',
      ],
    ]);
  });

  it('keeps the mark for a retry when the email fails', async () => {
    const failure = new Error('smtp is down');
    send.mockRejectedValue(failure);

    await expect(worker.process(job())).rejects.toBe(failure);

    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('retries only the database write after the email was sent', async () => {
    jest.useFakeTimers();
    executeRaw.mockRejectedValueOnce(new Error('database unavailable'));

    const processed = worker.process(job());
    await jest.advanceTimersByTimeAsync(250);
    await processed;
    jest.useRealTimers();

    expect(send).toHaveBeenCalledTimes(1);
    expect(executeRaw).toHaveBeenCalledTimes(2);
  });

  it('rejects a job it does not handle', async () => {
    await expect(worker.process(job('other'))).rejects.toThrow(
      'Unsupported cancellation alert job: other',
    );
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('logs a failed attempt and a worker error through the redacting logger', () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);

    worker.onFailed(job(), new Error('550 mia@example.com rejected'));
    worker.onError(new Error('connection lost'));

    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ job: SEND_CANCELLATION_ALERT_JOB }),
      'cancellation alert job failed',
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('mia@example.com');
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Error' }),
      'cancellation alert worker error',
    );
  });
});
