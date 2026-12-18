import type { Statement } from '@/api/types';
import { buildStatement } from '@/statements/build';

/**
 * Getting a statement out of the app, with the native modules replaced by stand-ins that record what they were
 * asked (there is no phone here). What this shows is the wrapper: that a module whose native half is missing is
 * never loaded and the answer is "unavailable"; and, where they are there, what is printed and what is shared.
 * It does not show a real PDF.
 */
const STATEMENT = (): Statement =>
  buildStatement({
    reference: 'GC-ST-20261218-ABCDEFGH',
    generatedAt: '2026-12-18T09:30:00.000Z',
    period: { from: '2026-11-17', to: '2026-12-17' },
    issuer: { name: 'Global Connect', addressLines: ['35/37 Ludgate Hill'], phone: '+44 203 667 3000', email: 'info@globalconnect.co.uk' },
    holder: { name: 'Northfield <Trading> Ltd', addressLines: [], accountNumber: null, sortCode: null, iban: null, bic: null },
    disclosure: '[REGULATORY DISCLOSURE]',
    ledger: { currency: 'EUR', openingBalance: '10.00', entries: [] },
  });

const print = { printToFileAsync: jest.fn(async (_options: { html: string }) => ({ uri: 'file:///cache/Print/abc.pdf' })), printAsync: jest.fn(async () => undefined) };
const sharing = { isAvailableAsync: jest.fn(async () => true), shareAsync: jest.fn(async () => undefined) };
const files: { uri: string; written?: string; moved?: string }[] = [];
class File {
  uri: string;
  exists = false;
  constructor(...parts: (string | { uri: string })[]) {
    this.uri = parts.map((part) => (typeof part === 'string' ? part : part.uri)).join('/');
    files.push(this);
  }
  delete = jest.fn();
  create = jest.fn();
  write(text: string) {
    (files.find((file) => file === (this as unknown)) as { written?: string }).written = text;
  }
  move(to: File) {
    (files.find((file) => file === (this as unknown)) as { moved?: string }).moved = to.uri;
  }
  async base64() {
    return 'TE9HTw==';
  }
}
const fileSystem = { File, Paths: { cache: { uri: 'file:///cache' } } };
const asset = { Asset: { fromModule: jest.fn(() => ({ downloadAsync: async () => ({ localUri: 'file:///cache/logo.png' }) })) } };

const wronglyLoaded: string[] = [];

function load(platform: string, present: string[]) {
  jest.resetModules();
  jest.doMock('react-native', () => ({ Platform: { OS: platform } }));
  jest.doMock('expo', () => ({ requireOptionalNativeModule: (name: string) => (present.includes(name) ? {} : null) }));
  const missing = (name: string) => () => {
    // (Recorded as well as thrown: a try/catch in the code would hide the throw, but in a build without the
    // module the mere attempt is what raises the red screen.)
    wronglyLoaded.push(name);
    throw new Error(`${name} was loaded although its native half is missing`);
  };
  jest.doMock('expo-print', present.includes('ExpoPrint') ? () => print : missing('expo-print'));
  jest.doMock('expo-sharing', present.includes('ExpoSharing') ? () => sharing : missing('expo-sharing'));
  jest.doMock('expo-file-system', present.includes('FileSystem') ? () => fileSystem : missing('expo-file-system'));
  jest.doMock('expo-asset', present.includes('ExpoAsset') ? () => asset : missing('expo-asset'));
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded afresh for each case
  return (require('@/statements/output') as typeof import('@/statements/output')).getStatementOutput();
}

afterEach(() => {
  for (const name of ['react-native', 'expo', 'expo-print', 'expo-sharing', 'expo-file-system', 'expo-asset']) jest.dontMock(name);
  jest.clearAllMocks();
  files.length = 0;
  wronglyLoaded.length = 0;
});

describe('getting a statement out of the app (native modules stood in for)', () => {
  it('with every module in the build: the PDF is printed on the device from the one template, with the logo embedded, given a proper name and handed to the share sheet as a PDF', async () => {
    const output = load('ios', ['ExpoPrint', 'ExpoSharing', 'FileSystem', 'ExpoAsset']);
    expect(output.canPdf()).toBe(true);
    expect(await output.pdf([STATEMENT()])).toBe('done');
    const html = print.printToFileAsync.mock.calls[0]?.[0].html as string;
    expect(html).toContain('<h1>Statement</h1>');
    expect(html).toContain('Northfield &lt;Trading&gt; Ltd');
    expect(html).toContain('<img class="logo" src="data:image/png;base64,TE9HTw==" alt="Global Connect">');
    expect(html).not.toMatch(/src="(?!data:)/);
    expect(files.find((file) => file.moved)?.moved).toBe('file:///cache/global-connect-statement-eur-2026-11-17-to-2026-12-17.pdf');
    expect(sharing.shareAsync).toHaveBeenCalledWith('file:///cache/global-connect-statement-eur-2026-11-17-to-2026-12-17.pdf', { mimeType: 'application/pdf', UTI: 'com.adobe.pdf', dialogTitle: 'Statement' });
    expect(print.printAsync).not.toHaveBeenCalled();
  });

  it('the spreadsheet is written to a file under its name, byte-order mark and all, and shared as CSV', async () => {
    const output = load('android', ['ExpoPrint', 'ExpoSharing', 'FileSystem', 'ExpoAsset']);
    expect(await output.csv('\uFEFF"a","b"\r\n', 'global-connect-statement-eur.csv')).toBe('done');
    expect(files.find((file) => file.written !== undefined)).toMatchObject({ uri: 'file:///cache/global-connect-statement-eur.csv', written: '\uFEFF"a","b"\r\n' });
    expect(sharing.shareAsync).toHaveBeenCalledWith('file:///cache/global-connect-statement-eur.csv', { mimeType: 'text/csv', UTI: 'public.comma-separated-values-text', dialogTitle: 'Statement' });
  });

  it('A MODULE THAT IS NOT IN THE BUILD IS NEVER LOADED: the answer is "unavailable", and nothing throws', async () => {
    for (const present of [[], ['ExpoSharing', 'FileSystem'], ['ExpoPrint', 'FileSystem']] as string[][]) {
      const output = load('ios', present);
      expect(output.canPdf()).toBe(false);
      expect(await output.pdf([STATEMENT()])).toBe('unavailable');
    }
    for (const present of [[], ['ExpoSharing'], ['FileSystem', 'ExpoPrint']] as string[][]) expect(await load('ios', present).csv('x', 'x.csv')).toBe('unavailable');
    expect(print.printToFileAsync).not.toHaveBeenCalled();
    expect(sharing.shareAsync).not.toHaveBeenCalled();
  });

  it('without the file or asset module the PDF is still made: no logo (the name is printed) and the name the printer gave it', async () => {
    const output = load('ios', ['ExpoPrint', 'ExpoSharing']);
    expect(await output.pdf([STATEMENT()])).toBe('done');
    const html = print.printToFileAsync.mock.calls[0]?.[0].html as string;
    expect(html).not.toContain('<img');
    expect(html).toContain('<div class="brand">Global Connect</div>');
    expect(wronglyLoaded).toEqual([]);
    expect(sharing.shareAsync).toHaveBeenCalledWith('file:///cache/Print/abc.pdf', expect.objectContaining({ mimeType: 'application/pdf' }));
  });

  it('where the phone has no share sheet the PDF goes to the system’s print dialog; a failure to print is an error, not a success', async () => {
    const output = load('android', ['ExpoPrint', 'ExpoSharing', 'FileSystem', 'ExpoAsset']);
    sharing.isAvailableAsync.mockResolvedValueOnce(false);
    expect(await output.pdf([STATEMENT()])).toBe('done');
    expect(print.printAsync).toHaveBeenCalledWith({ uri: 'file:///cache/global-connect-statement-eur-2026-11-17-to-2026-12-17.pdf' });
    expect(sharing.shareAsync).not.toHaveBeenCalled();
    print.printToFileAsync.mockRejectedValueOnce(new Error('the printer failed'));
    await expect(output.pdf([STATEMENT()])).rejects.toThrow('the printer failed');
  });

  it('on the web: the same document is put in a frame of its own and printed by the browser; the spreadsheet is downloaded under its name; no native module is touched', async () => {
    const output = load('web', []);
    jest.useFakeTimers();
    const appended: Record<string, unknown>[] = [];
    const printed = jest.fn();
    const clicked = jest.fn();
    const element = () => {
      const attributes: Record<string, string> = {};
      const node: Record<string, unknown> = { style: {}, attributes, setAttribute: (name: string, value: string) => (attributes[name] = value), click: clicked, contentWindow: { focus: jest.fn(), print: printed }, onload: null };
      return node;
    };
    const browser = globalThis as Record<string, unknown>;
    const before = { document: browser.document, URL: browser.URL, Blob: browser.Blob };
    browser.document = {
      createElement: element,
      body: {
        appendChild: (node: Record<string, unknown>) => {
          appended.push(node);
          (node.onload as (() => void) | null)?.();
        },
        removeChild: jest.fn(),
      },
    };
    const blobs: { parts: string[]; type: string }[] = [];
    browser.Blob = class {
      constructor(parts: string[], options: { type: string }) {
        blobs.push({ parts, type: options.type });
      }
    };
    browser.URL = { createObjectURL: () => 'blob:statement', revokeObjectURL: jest.fn() };
    try {
      expect(output.canPdf()).toBe(true);
      expect(await output.pdf([STATEMENT()])).toBe('done');
      const frame = appended[0] as { attributes: Record<string, string> };
      expect(frame.attributes.srcdoc).toContain('<h1>Statement</h1>');
      expect(frame.attributes.srcdoc).toContain('Northfield &lt;Trading&gt; Ltd');
      expect(printed).toHaveBeenCalledTimes(1);
      expect(await output.csv('\uFEFF"a"\r\n', 'statement.csv')).toBe('done');
      expect(blobs).toEqual([{ parts: ['\uFEFF"a"\r\n'], type: 'text/csv;charset=utf-8' }]);
      expect((appended[1] as { attributes: Record<string, string> }).attributes).toEqual({ href: 'blob:statement', download: 'statement.csv' });
      expect(clicked).toHaveBeenCalledTimes(1);
    } finally {
      // (The frame is taken away a minute later: that timer is run here, and the clock put back.)
      jest.runOnlyPendingTimers();
      jest.useRealTimers();
      Object.assign(browser, before);
    }
    expect(print.printToFileAsync).not.toHaveBeenCalled();
  });
});
