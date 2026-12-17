import { create } from 'zustand';

export interface StepUpRequest {
  /** What the code is for, repeated from the review step. */
  summary: string;
  /** Exchange the code for permission. Rejects with a ProviderError if the code is not accepted. */
  authorize: (code: string) => Promise<void>;
  /**
   * Set on a phone registered for biometric sign-in: the phone's own check (Face ID, a fingerprint) can stand in
   * for the code. `run` resolves `ok: true` ONLY when the backend has given the permission; anything else, and
   * the code is asked for. `name`: what the phone calls it. `stillWanted` (given to `run`) says whether this
   * request is still the one on screen: if it is not, `run` sends nothing more and keeps no permission.
   */
  device?: { name: string; run: (stillWanted: () => boolean) => Promise<{ ok: true } | { ok: false; message: string }> };
}

interface StepUpState {
  current: (StepUpRequest & { id: number; resolve: (authorized: boolean) => void }) | null;
  /** `id`: settle only if THAT request is still the current one (a result that arrives late settles nothing else). */
  settle: (authorized: boolean, id?: number) => void;
}

/** Backs the authenticator-code dialog (see components/Overlays). */
export const useStepUpStore = create<StepUpState>((set, get) => ({
  current: null,
  settle: (authorized, id) => {
    const current = get().current;
    if (!current || (id !== undefined && current.id !== id)) return;
    set({ current: null });
    current.resolve(authorized);
  },
}));

let nextId = 0;

/** Ask for an authenticator code. Resolves true once a code was accepted, false if the person cancels. */
export function requestStepUpCode(request: StepUpRequest): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    useStepUpStore.getState().current?.resolve(false);
    nextId += 1;
    useStepUpStore.setState({ current: { ...request, id: nextId, resolve } });
  });
}
