import { Big } from 'big.js';

import { changeLabel, countUpText, countUpValue, easeOutCubic } from '@/lib/countUp';
import { formatMoney } from '@/lib/money';

const STEPS = Array.from({ length: 57 }, (_, index) => index / 56);

describe('the count-up of a balance', () => {
  it('ENDS ON EXACTLY the formatted true value, for awkward decimals', () => {
    const cases: [string, string, string][] = [
      ['13218.32', '18960.42', 'EUR'],
      ['0.10', '0.30', 'GBP'], // 0.1 + 0.2 in floats is 0.30000000000000004
      ['1.005', '2.675', 'GBP'], // values a float cannot hold exactly
      ['99999999999.98', '99999999999.99', 'USD'],
      ['12250.00', '7250.00', 'GBP'], // downwards
      ['0', '1234567.891', 'KWD'], // three decimals
      ['-250.10', '100.05', 'GBP'], // through zero
    ];
    for (const [from, to, currency] of cases) {
      expect(countUpText(from, to, currency, 1)).toBe(formatMoney(to, currency));
      expect(countUpText(from, to, currency, 1.7)).toBe(formatMoney(to, currency));
      expect(countUpValue(from, to, currency, 1)).toBe(to);
      expect(countUpText(from, to, currency, 0)).toBe(formatMoney(from, currency));
    }
  });

  it('a currency with NO decimals (JPY) never shows a fraction on the way, and ends exactly', () => {
    for (const t of STEPS) {
      const value = countUpValue('1000', '1500001', 'JPY', t);
      expect(value).toMatch(/^\d+$/);
      expect(countUpText('1000', '1500001', 'JPY', t)).not.toContain('.');
    }
    expect(countUpText('1000', '1500001', 'JPY', 1)).toBe('¥1,500,001');
    expect(countUpText('1000', '1500001', 'JPY', 1)).toBe(formatMoney('1500001', 'JPY'));
  });

  it('every figure on the way is between the two real values, in the currency’s own decimals, and never goes backwards', () => {
    for (const [from, to, currency, decimals] of [
      ['13218.32', '18960.42', 'EUR', 2],
      ['12250.00', '7250.00', 'GBP', 2],
      ['0.001', '0.999', 'KWD', 3],
    ] as const) {
      const [low, high] = new Big(from).lt(to) ? [from, to] : [to, from];
      let previous = new Big(from);
      for (const t of STEPS) {
        const value = countUpValue(from, to, currency, t);
        expect(value).toMatch(new RegExp(`^-?\\d+\\.\\d{${decimals}}$`));
        expect(new Big(value).gte(low) && new Big(value).lte(high)).toBe(true);
        expect(new Big(from).lt(to) ? new Big(value).gte(previous) : new Big(value).lte(previous)).toBe(true);
        previous = new Big(value);
      }
    }
  });

  it('eases out: most of the way early, settling at the end', () => {
    expect(easeOutCubic(0)).toBe(0);
    expect(easeOutCubic(1)).toBe(1);
    expect(easeOutCubic(0.5)).toBeGreaterThan(0.8);
    expect(easeOutCubic(-3)).toBe(0);
    expect(easeOutCubic(9)).toBe(1);
  });

  it('a value that is not a number is shown as the app shows such a value, not computed with', () => {
    expect(countUpText('abc', '10.00', 'GBP', 0.5)).toBe('£10.00');
    expect(countUpText('10.00', 'abc', 'GBP', 0.5)).toBe(formatMoney('abc', 'GBP'));
  });

  it('the change chip: "+€5,742.10" for a balance that grew, a minus for one that fell, nothing when it did not change', () => {
    expect(changeLabel('13218.32', '18960.42', 'EUR')).toEqual({ text: '+€5,742.10', grew: true });
    expect(changeLabel('12250.00', '7250.00', 'GBP')).toEqual({ text: formatMoney('-5000', 'GBP'), grew: false });
    expect(changeLabel('0.10', '0.30', 'GBP')).toEqual({ text: '+£0.20', grew: true });
    expect(changeLabel('100', '100.00', 'GBP')).toBeNull();
    expect(changeLabel('abc', '1', 'GBP')).toBeNull();
  });
});
