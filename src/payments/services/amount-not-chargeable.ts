import { PROBLEM_TYPE, ProblemException } from '../../common/problems';

// The caller has to change the total; sending the same one again cannot work.
export const amountNotChargeable = (): ProblemException =>
  new ProblemException({
    type: PROBLEM_TYPE.AMOUNT_NOT_CHARGEABLE,
    title: 'Amount cannot be charged',
    status: 409,
  });
