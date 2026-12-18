/**
 * GETTING A STATEMENT OUT OF THE APP: as a PDF (made ON THE DEVICE from the statement, by the one HTML template;
 * the server makes no PDF) or as a spreadsheet (the CSV the backend made). Everything that touches the phone or
 * the browser is behind `StatementOutput`, so the screen is tested without either.
 *
 * ON A PHONE: `expo-print` turns the document into a PDF file, `expo-file-system` gives it a proper name (and
 * writes the CSV), and `expo-sharing` opens the phone's own share sheet, from which it is saved to Files, sent
 * or printed. All three are standard Expo modules and are in Expo Go.
 * ON THE WEB: the same document is opened in the browser's print view (from which "Save as PDF" is one choice),
 * and the spreadsheet is downloaded as a file.
 *
 * A NATIVE MODULE THAT IS NOT IN THE BUILD must not bring the app down. Each one's native half is looked for
 * first, with Expo's own check that returns null instead of throwing (a `require` of a module whose native half
 * is missing raises a red screen before any try/catch sees it); the library is loaded only when it is there.
 * Where one is missing the answer is `unavailable`, and the screen says so.
 */
import { requireOptionalNativeModule } from 'expo';
import { Platform } from 'react-native';

import type { Statement } from '@/api/types';

import { statementFileName, statementHtml } from './template';

export type OutputResult = 'done' | 'unavailable';
export interface StatementOutput {
  /** Whether a PDF can be made here at all (asked before the choice is offered as working). */
  canPdf(): boolean;
  /** Makes the PDF and hands it to the person (share sheet, or the browser's print view). Rejects if that fails. */
  pdf(statements: Statement[]): Promise<OutputResult>;
  /** Hands over the spreadsheet under this file name. */
  csv(csv: string, fileName: string): Promise<OutputResult>;
}

function load<T>(get: () => T): T | null {
  try {
    return get();
  } catch {
    return null;
  }
}
const hasNative = (name: string): boolean => load(() => requireOptionalNativeModule(name)) != null;

/** The logo, embedded (a `data:` URI), or null if it cannot be read: the document then prints the name instead. */
async function nativeLogo(): Promise<string | null> {
  if (!hasNative('ExpoAsset') || !hasNative('FileSystem')) return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- deliberate: loaded only when its native half is there
    const { Asset } = require('expo-asset') as typeof import('expo-asset');
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- deliberate: loaded only when its native half is there
    const { File } = require('expo-file-system') as typeof import('expo-file-system');
    // (The bundled image.)
    const asset = await Asset.fromModule(require('../../assets/images/logo-mark-navy.png') as number).downloadAsync();
    if (!asset.localUri) return null;
    return `data:image/png;base64,${await new File(asset.localUri).base64()}`;
  } catch {
    return null;
  }
}

const nativeOutput: StatementOutput = {
  canPdf: () => hasNative('ExpoPrint') && hasNative('ExpoSharing'),
  async pdf(statements) {
    if (!hasNative('ExpoPrint') || !hasNative('ExpoSharing')) return 'unavailable';
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- deliberate: loaded only when its native half is there
    const Print = require('expo-print') as typeof import('expo-print');
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- deliberate: loaded only when its native half is there
    const Sharing = require('expo-sharing') as typeof import('expo-sharing');
    const made = await Print.printToFileAsync({ html: statementHtml(statements, { logo: await nativeLogo() }) });
    let uri = made.uri;
    // A proper file name, where the file system is there to give it one (the PDF is the same either way).
    if (hasNative('FileSystem')) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports -- deliberate: loaded only when its native half is there
        const { File, Paths } = require('expo-file-system') as typeof import('expo-file-system');
        const named = new File(Paths.cache, statementFileName(statements, 'pdf'));
        if (named.exists) named.delete();
        new File(made.uri).move(named);
        uri = named.uri;
      } catch {
        uri = made.uri;
      }
    }
    if (!(await Sharing.isAvailableAsync())) {
      // No share sheet on this device: the system's own print dialog, which can also save.
      await Print.printAsync({ uri });
      return 'done';
    }
    await Sharing.shareAsync(uri, { mimeType: 'application/pdf', UTI: 'com.adobe.pdf', dialogTitle: 'Statement' });
    return 'done';
  },
  async csv(csv, fileName) {
    if (!hasNative('FileSystem') || !hasNative('ExpoSharing')) return 'unavailable';
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- deliberate: loaded only when its native half is there
    const { File, Paths } = require('expo-file-system') as typeof import('expo-file-system');
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- deliberate: loaded only when its native half is there
    const Sharing = require('expo-sharing') as typeof import('expo-sharing');
    if (!(await Sharing.isAvailableAsync())) return 'unavailable';
    const file = new File(Paths.cache, fileName);
    if (file.exists) file.delete();
    file.create();
    file.write(csv);
    await Sharing.shareAsync(file.uri, { mimeType: 'text/csv', UTI: 'public.comma-separated-values-text', dialogTitle: 'Statement' });
    return 'done';
  },
};

interface BrowserDocument {
  body: { appendChild(node: unknown): void; removeChild(node: unknown): void };
  createElement(tag: string): Record<string, unknown> & { style: Record<string, string>; setAttribute(name: string, value: string): void; click?: () => void; contentWindow?: { focus(): void; print(): void } | null; onload?: (() => void) | null };
}
interface BrowserGlobals {
  document?: BrowserDocument;
  URL?: { createObjectURL(blob: unknown): string; revokeObjectURL(url: string): void };
  Blob?: new (parts: string[], options: { type: string }) => unknown;
  fetch?: (url: string) => Promise<{ blob(): Promise<unknown> }>;
  FileReader?: new () => { result: unknown; onload: (() => void) | null; onerror: (() => void) | null; readAsDataURL(blob: unknown): void };
}

/** On the web the bundled image is a URL: it is read once and embedded, so the document loads nothing. */
async function webLogo(browser: BrowserGlobals): Promise<string | null> {
  try {
    // (The bundled image.)
    const source = require('../../assets/images/logo-mark-navy.png') as string | { uri?: string; default?: string };
    const url = typeof source === 'string' ? source : (source.uri ?? source.default);
    if (!url || !browser.fetch || !browser.FileReader) return null;
    const blob = await (await browser.fetch(url)).blob();
    const Reader = browser.FileReader;
    return await new Promise<string | null>((resolve) => {
      const reader = new Reader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

const webOutput: StatementOutput = {
  canPdf: () => (globalThis as BrowserGlobals).document !== undefined,
  async pdf(statements) {
    const browser = globalThis as BrowserGlobals;
    const page = browser.document;
    if (!page) return 'unavailable';
    // The same document, in a frame of its own that is never shown, printed by the browser: the print view opens
    // on the statement and nothing else, and "Save as PDF" is one of its choices.
    const frame = page.createElement('iframe');
    frame.setAttribute('title', 'Statement');
    frame.setAttribute('aria-hidden', 'true');
    Object.assign(frame.style, { position: 'fixed', right: '0', bottom: '0', width: '0', height: '0', border: '0' });
    const html = statementHtml(statements, { logo: await webLogo(browser) });
    await new Promise<void>((resolve) => {
      frame.onload = () => resolve();
      frame.setAttribute('srcdoc', html);
      page.body.appendChild(frame);
      // (A browser that never says the frame has loaded is not waited for for ever.)
      setTimeout(resolve, 1500);
    });
    frame.contentWindow?.focus();
    frame.contentWindow?.print();
    // The frame is taken away once the print view has had time to read it.
    setTimeout(() => page.body.removeChild(frame), 60_000);
    return 'done';
  },
  async csv(csv, fileName) {
    const browser = globalThis as BrowserGlobals;
    if (!browser.document || !browser.URL || !browser.Blob) return 'unavailable';
    const url = browser.URL.createObjectURL(new browser.Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const link = browser.document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', fileName);
    browser.document.body.appendChild(link);
    link.click?.();
    browser.document.body.removeChild(link);
    browser.URL.revokeObjectURL(url);
    return 'done';
  },
};

let installed: StatementOutput | null = null;
export function getStatementOutput(): StatementOutput {
  return installed ?? (Platform.OS === 'web' ? webOutput : nativeOutput);
}
/** Tests: install a stand-in, or pass null for the device's own. */
export function setStatementOutput(output: StatementOutput | null): void {
  installed = output;
}
