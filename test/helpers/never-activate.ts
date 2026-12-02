import { neverActivate, setNeverActivate } from "../../src/util/activation";

// The policy is process-wide state; a test sets it for one body and always puts the previous value back.
const under = async <T>(on: boolean, fn: () => Promise<T>): Promise<T> => {
  const before = neverActivate();
  setNeverActivate(on);
  try {
    return await fn();
  } finally {
    setNeverActivate(before);
  }
};

export const underNeverActivate = <T>(fn: () => Promise<T>): Promise<T> => under(true, fn);

// This fork's escape hatch: /browser-background off.
export const withBackgroundOff = <T>(fn: () => Promise<T>): Promise<T> => under(false, fn);
