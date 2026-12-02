import { jobFailureLog } from './job-failure';

describe('jobFailureLog', () => {
  const job = { id: 'job-1', name: 'send-stock-notification', attemptsMade: 5 };

  it('names the job, its attempts and the error class', () => {
    expect(jobFailureLog(job, new TypeError('boom'))).toEqual({
      jobId: 'job-1',
      job: 'send-stock-notification',
      attemptsMade: 5,
      error: 'TypeError',
    });
  });

  it('keeps an SMTP code and response code but never the message', () => {
    const rejected = Object.assign(
      new Error('550 5.1.1 <ana@example.com>: Recipient address rejected'),
      { code: 'EENVELOPE', responseCode: 550 },
    );

    const logged = jobFailureLog(job, rejected);

    expect(logged).toMatchObject({ code: 'EENVELOPE', responseCode: 550 });
    expect(JSON.stringify(logged)).not.toContain('ana@example.com');
  });

  it('describes a failure that BullMQ reports without a job', () => {
    expect(jobFailureLog(undefined, new Error('lost'))).toEqual({
      jobId: undefined,
      job: undefined,
      attemptsMade: undefined,
      error: 'Error',
    });
  });
});
