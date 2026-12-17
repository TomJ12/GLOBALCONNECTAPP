import { createHash, randomBytes } from 'crypto';

import { base64Url, sha256Hex, utf8Bytes } from '@/lib/sha256';

describe('sha256 (the app’s own, checked against Node’s)', () => {
  it('matches the published test vectors', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
  });

  it('matches Node for every length across the block boundaries, and for text outside ASCII', () => {
    for (let length = 0; length <= 200; length += 1) {
      const text = 'a'.repeat(length);
      expect(sha256Hex(text)).toBe(createHash('sha256').update(text).digest('hex'));
    }
    for (const text of ['£1,250.00 to Café Zoë', '支付 ₩ 💷', 'line\nbreak\ttab', '\u{1F600}'.repeat(40)]) {
      expect(sha256Hex(text)).toBe(createHash('sha256').update(text, 'utf8').digest('hex'));
      expect(Buffer.from(utf8Bytes(text)).toString('utf8')).toBe(text);
    }
  });

  it('writes bytes as unpadded base64url, as the server reads them', () => {
    for (let length = 0; length <= 70; length += 1) {
      const bytes = randomBytes(length);
      expect(base64Url(new Uint8Array(bytes))).toBe(bytes.toString('base64url'));
    }
    expect(base64Url(new Uint8Array([0xfb, 0xff, 0xfe]))).toBe('-__-');
  });
});
