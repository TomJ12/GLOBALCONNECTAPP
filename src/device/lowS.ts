/**
 * ONE FORM OF A SIGNATURE. For an ECDSA signature (r, s) over a message, (r, n - s) is valid too (n: the order of
 * the P-256 group). The phone's secure hardware returns either; neither iOS nor Android promises which. The
 * Global Connect server accepts only the one with the smaller s ("low-S"), so that a signature has a single
 * accepted form. This puts what the hardware returned into that form before it is sent: s is replaced by n - s
 * when it is above n / 2. It changes nothing about what was signed or by which key.
 */
const N = [0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xbc, 0xe6, 0xfa, 0xad, 0xa7, 0x17, 0x9e, 0x84, 0xf3, 0xb9, 0xca, 0xc2, 0xfc, 0x63, 0x25, 0x51];
/** n / 2, rounded down. */
const HALF = [0x7f, 0xff, 0xff, 0xff, 0x80, 0x00, 0x00, 0x00, 0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xde, 0x73, 0x7d, 0x56, 0xd3, 0x8b, 0xcf, 0x42, 0x79, 0xdc, 0xe5, 0x61, 0x7e, 0x31, 0x92, 0xa8];

/** Whether the 32-byte big-endian number `a` is greater than `b`. */
function greater(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  for (let index = 0; index < 32; index += 1) {
    const [x, y] = [a[index] ?? 0, b[index] ?? 0];
    if (x !== y) return x > y;
  }
  return false;
}

/** A raw 64-byte signature (r then s) with s in its lower half. Anything that is not 64 bytes is returned as it is (the server refuses it). */
export function lowS(signature: Uint8Array): Uint8Array {
  if (signature.length !== 64) return signature;
  const s = signature.subarray(32);
  if (!greater(s, HALF)) return signature;
  const out = new Uint8Array(signature);
  // n - s, byte by byte from the right, with borrow. (s is below n for any signature the hardware makes.)
  let borrow = 0;
  for (let index = 31; index >= 0; index -= 1) {
    let byte = (N[index] ?? 0) - (s[index] ?? 0) - borrow;
    borrow = byte < 0 ? 1 : 0;
    if (byte < 0) byte += 256;
    out[32 + index] = byte;
  }
  return out;
}

/** Whether s is in its lower half (for tests). */
export const isLowS = (signature: Uint8Array): boolean => signature.length === 64 && !greater(signature.subarray(32), HALF);
