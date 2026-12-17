import fs from 'fs';
import path from 'path';

import { disclosures } from '@/config/disclosures';

const SRC = path.resolve(__dirname, '..');
/** Provider names may appear in adapter code and tests, never in anything that renders. */
const UI_DIRS = ['app', 'components', 'screens', 'config', 'state', 'hooks', 'lib', 'theme', 'alerts'];
const PROVIDER_NAMES = /currency\s?cloud|equals|ibanfirst|sciopay|gc partners|barclays|universe money|visa\b/i;

function filesUnder(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : filesUnder(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

describe('compliance guards', () => {
  it('never names a provider in UI code', () => {
    const offenders: string[] = [];
    for (const dir of UI_DIRS) {
      for (const file of filesUnder(path.join(SRC, dir))) {
        fs.readFileSync(file, 'utf8')
          .split('\n')
          .forEach((line, index) => {
            if (PROVIDER_NAMES.test(line)) offenders.push(`${path.relative(SRC, file)}:${index + 1}`);
          });
      }
    }
    expect(offenders).toEqual([]);
  });

  it('keeps every disclosure as a bracketed placeholder', () => {
    for (const value of Object.values(disclosures)) {
      expect(value).toMatch(/^\[[^\[\]]+\]$/);
    }
  });

  it('does not hard-code fee, timing, rate or regulatory claims anywhere in UI code', () => {
    const claims =
      /\b(no fees?|free of charge|instantly|same[- ]day|within \d+ (minutes|hours|days)|FCA|regulated by|authorised by|safeguard|live rates?|real[- ]time|guaranteed|best rate|mid[- ]market|secure|encrypted)/i;
    const offenders: string[] = [];
    for (const dir of UI_DIRS) {
      // config/disclosures.ts is where such wording lives, as bracketed placeholders checked above.
      for (const file of filesUnder(path.join(SRC, dir)).filter((name) => !name.endsWith(path.join('config', 'disclosures.ts')))) {
        fs.readFileSync(file, 'utf8')
          .split('\n')
          .forEach((line, index) => {
            // Only text a customer could see: skip comment lines.
            // `secureTextEntry` is the platform's name for a password field, not wording a customer sees.
            if (!/^\s*(\/\/|\*|\/\*)/.test(line) && claims.test(line.replace(/secureTextEntry/g, ''))) offenders.push(`${path.relative(SRC, file)}:${index + 1}`);
          });
      }
    }
    expect(offenders).toEqual([]);
  });

  /*
   * The owner reversed the earlier "no biometrics" rule: biometric sign-in is wanted, as a CHOICE beside the
   * authenticator code, in the server-tied form (a key in the phone's secure hardware, registered with the
   * server, answering the server's single-use questions). What stays out is the earlier form: a check that only
   * unlocks the app, or a stored secret released by a biometric.
   */
  it('keeps biometric sign-in to the device-key form: no app-unlock check and no stored secret', () => {
    const root = path.resolve(SRC, '..');
    const files = filesUnder(SRC).concat(['package.json', 'app.json'].map((name) => path.join(root, name)));
    const read = (file: string) => fs.readFileSync(file, 'utf8');
    const offendersOf = (banned: RegExp, allowed: (file: string) => boolean = () => false) =>
      files
        .filter((file) => !file.endsWith('compliance.test.ts') && !allowed(path.relative(root, file)))
        .filter((file) => banned.test(read(file)))
        .map((file) => path.relative(root, file));

    // No secret kept on the phone for a biometric to release, no passcode fallback, no "unlock".
    expect(offendersOf(/quick unlock|secure-store|deviceCredential|authenticateAsync|devicePasscode/i)).toEqual([]);
    // The two native modules are reached from ONE file (and named in the two manifests).
    expect(offendersOf(/expo-local-authentication|expo-secure-environment/, (file) => ['package.json', 'app.json', 'src/device/nativeDeviceKeyStore.ts'].includes(file))).toEqual([]);
    // The wording by the phone's own name for it comes from one place.
    expect(offendersOf(/Touch ID/, (file) => file.startsWith('src/device/') || file.includes('__tests__'))).toEqual([]);
    // The iOS usage text is there, and makes no claim.
    const usage = JSON.stringify(JSON.parse(read(path.join(root, 'app.json'))).expo.plugins);
    expect(usage).toContain('faceIDPermission');
    expect(usage).not.toMatch(/secure|safe|protect|encrypt|bank-grade/i);
  });
});
