import { accountCountryCode, countryName, routeCountries } from '@/lib/route';

describe('the route of a payment', () => {
  it('names the two countries when both are known and different', () => {
    expect(routeCountries('GB', 'DE')).toEqual({ from: 'United Kingdom', to: 'Germany' });
    expect(routeCountries('gb', ' de ')).toEqual({ from: 'United Kingdom', to: 'Germany' });
  });

  it('is NOT shown when a country is missing, is not one the app knows, or both ends are the same country', () => {
    expect(routeCountries(null, 'DE')).toBeNull();
    expect(routeCountries('GB', null)).toBeNull();
    expect(routeCountries(undefined, undefined)).toBeNull();
    expect(routeCountries('', 'DE')).toBeNull();
    expect(routeCountries('GB', 'ZZ')).toBeNull();
    expect(routeCountries('XX', 'DE')).toBeNull();
    expect(routeCountries('GB', 'GB')).toBeNull();
    expect(routeCountries('gb', 'GB')).toBeNull();
  });

  it('the account’s country comes from its own details, and is not guessed', () => {
    expect(accountCountryCode({ iban: 'DE89 3704 0044 0532 0130 00', sortCode: null, accountNumber: null })).toBe('DE');
    expect(accountCountryCode({ iban: 'gb00smpl00000000000000', sortCode: null, accountNumber: null })).toBe('GB');
    expect(accountCountryCode({ iban: null, sortCode: '000000', accountNumber: '00000000' })).toBe('GB');
    expect(accountCountryCode({ iban: null, sortCode: null, accountNumber: '12345678' })).toBeNull();
    expect(accountCountryCode({ iban: 'not an iban', sortCode: null, accountNumber: null })).toBeNull();
    expect(accountCountryCode(null)).toBeNull();
    expect(accountCountryCode(undefined)).toBeNull();
  });

  it('a country code the app has no name for has no name', () => {
    expect(countryName('GB')).toBe('United Kingdom');
    expect(countryName('ZZ')).toBeNull();
    expect(countryName(null)).toBeNull();
  });
});
