/**
 * Who issues a statement: Global Connect's own name and contact details, as they are printed at the top of one.
 * The ONE place they are written. The server puts them in every statement it makes; the app and the ops console
 * print what the statement carries.
 */
export const ISSUER = {
  name: 'Global Connect',
  addressLines: ['35/37 Ludgate Hill', 'London, United Kingdom, EC4M 7JN'],
  phone: '+44 203 667 3000',
  email: 'info@globalconnect.co.uk',
} as const;
