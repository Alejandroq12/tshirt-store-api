export const PASSWORD_CHANGED_QUEUE = 'password-changed-emails';
export const SEND_PASSWORD_CHANGED_JOB = 'send-password-changed';

// Only the user id: the worker reads the address when it sends, so Redis holds
// neither an email address nor a token.
export interface PasswordChangedJob {
  userId: string;
}
