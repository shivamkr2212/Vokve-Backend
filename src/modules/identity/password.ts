import { isPasswordHash } from '../../lib/passwords.js';
import type { UserDoc } from './models.js';

/** Whether the account has a password. Google, Apple and deleted accounts carry strings that never are one. */
export const hasPassword = (user: Pick<UserDoc, 'passwordHash'>) => isPasswordHash(user.passwordHash);
