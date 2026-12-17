import { generateKeyPairSync, sign, verify } from 'crypto';

import { isLowS, lowS } from '@/device/lowS';

const N = BigInt('0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551');
const sOf = (signature: Uint8Array) => BigInt(`0x${Buffer.from(signature.subarray(32)).toString('hex')}`);

describe('lowS: the one form of a signature the server accepts', () => {
  it('leaves a low-S signature alone, turns a high-S one into its low-S twin, and both still verify against the same key and message', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    let high = 0;
    for (let n = 0; n < 200; n += 1) {
      const message = Buffer.from(`Global Connect device check v1\nchallenge: ${n}`);
      const raw = new Uint8Array(sign('sha256', message, { key: privateKey, dsaEncoding: 'ieee-p1363' }));
      const normal = lowS(raw);
      expect(isLowS(normal)).toBe(true);
      expect(sOf(normal) <= N / 2n).toBe(true);
      expect(verify('sha256', message, { key: publicKey, dsaEncoding: 'ieee-p1363' }, normal)).toBe(true);
      // r is never touched.
      expect(Buffer.from(normal.subarray(0, 32))).toEqual(Buffer.from(raw.subarray(0, 32)));
      if (sOf(raw) > N / 2n) {
        high += 1;
        expect(sOf(normal)).toBe(N - sOf(raw));
        expect(raw).not.toEqual(normal);
      } else expect(normal).toBe(raw);
      // Normalising twice changes nothing more.
      expect(lowS(normal)).toBe(normal);
    }
    // About half of what a key makes is high-S: the normalising above was really exercised.
    expect(high).toBeGreaterThan(40);
  });

  it('gets the edges right: exactly n/2 stays, n/2 + 1 becomes n/2, and what is not a signature is passed through', () => {
    const half = N / 2n;
    const make = (s: bigint) => new Uint8Array(Buffer.concat([Buffer.alloc(32, 7), Buffer.from(s.toString(16).padStart(64, '0'), 'hex')]));
    expect(sOf(lowS(make(half)))).toBe(half);
    expect(sOf(lowS(make(half + 1n)))).toBe(half);
    expect(sOf(lowS(make(N - 1n)))).toBe(1n);
    expect(sOf(lowS(make(1n)))).toBe(1n);
    // Borrows across many bytes.
    expect(sOf(lowS(make(BigInt('0xFFFFFFFF00000000FFFFFFFFFFFFFFFF00000000000000000000000000000001'))))).toBe(N - BigInt('0xFFFFFFFF00000000FFFFFFFFFFFFFFFF00000000000000000000000000000001'));
    const short = new Uint8Array(63);
    expect(lowS(short)).toBe(short);
  });
});
