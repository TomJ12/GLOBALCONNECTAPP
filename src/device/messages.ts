/**
 * WHAT A PHONE SIGNS. The backend writes the text; these are the same formats, so that the phone can CHECK what it
 * is about to put its owner's face or fingerprint to: that a step-up question really names the action and the
 * exact payload (the amount and the payee) the app means to authorise, and not something else.
 */
import { canonicalJson } from '@/api/canonical';
import type { StepUpAction } from '@/api/types';
import { sha256Hex } from '@/lib/sha256';

/** The text a new phone signs to show it holds the key it registers; bound to the single-use permission the registration is made with. */
export const enrolmentMessage = (input: { publicKey: string; name: string; platform: string }, stepUpToken: string): string =>
  ['Global Connect device enrolment v1', `key: ${input.publicKey}`, `name: ${input.name}`, `platform: ${input.platform}`, `permission: ${sha256Hex(stepUpToken)}`].join('\n');

const lineOf = (message: string, name: string): string | null => {
  const prefix = `${name}: `;
  const line = message.split('\n').find((item) => item.startsWith(prefix));
  return line ? line.slice(prefix.length) : null;
};

/** The hash of a payload as the backend names it in a question. */
export const payloadHash = (payload: unknown): string => sha256Hex(canonicalJson(payload));

/** Whether this is a sign-in question for this phone. */
export function isSignInQuestion(message: string, deviceId: string): boolean {
  return message.startsWith('Global Connect device check v1\n') && lineOf(message, 'purpose') === 'sign_in' && lineOf(message, 'device') === deviceId;
}

/** Whether this is a step-up question for this phone, for exactly this action and this payload. */
export function isStepUpQuestion(message: string, deviceId: string, action: StepUpAction, payload: unknown): boolean {
  return (
    message.startsWith('Global Connect device check v1\n') &&
    lineOf(message, 'purpose') === 'step_up' &&
    lineOf(message, 'device') === deviceId &&
    lineOf(message, 'action') === action &&
    lineOf(message, 'payload') === payloadHash(payload)
  );
}
