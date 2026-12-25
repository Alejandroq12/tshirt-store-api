import type { AppAction, AppSubjects } from './ability.types';

// Apart from the decorator and the guard: the decorator applies the guard, and
// the guard reads the metadata the decorator stores.
export const REQUIRED_ABILITIES = 'casl:required-abilities';

export interface RequiredAbility {
  action: AppAction;
  subject: AppSubjects;
}
