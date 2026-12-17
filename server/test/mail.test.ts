/** Email: the templates, the SMTP transport against a fake mail server in this process, the outbox (retry, limits, idempotency) and the ops Mail page. */
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { loadConfig } from '../src/config';
import { ConsoleOutbox } from '../src/mailer';
import { isPermanentFailure, LINK_BACKOFF_MS, LINKS_PER_RECIPIENT, MAIL_BACKOFF_MS, MAIL_MAX_ATTEMPTS, MailQueue, SECURITY_PER_RECIPIENT } from '../src/mail/queue';
import { SmtpMailer, failureCode } from '../src/mail/smtp';
import { activationMail, mailOf, MAIL_FOOTER, NOTIFICATIONS, notificationText, render, SECURITY_NOTICES, TEMPLATES, type NotificationKind, type TemplateName } from '../src/mail/templates';
import { createRuntime } from '../src/startup';
import { plainText } from '../src/validate';
import { harness, type Harness } from './helpers';
import { FakeSmtp } from './support/smtp';

let h: Harness | undefined;
let smtp: FakeSmtp | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
  await smtp?.stop();
  smtp = undefined;
});

const APP = 'https://app.globalconnect.example';
const OPS = 'https://ops.globalconnect.example';
const LINK = `${APP}/activate#code=ABCDE-FGHIJ-KLMNO-PQRST`;
const settings = (port: number, extra: Record<string, string> = {}) => loadConfig({ APP_ENV: 'development', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(port), SMTP_TLS: 'off', MAIL_FROM: 'no-reply@globalconnect.example', MAIL_REPLY_TO: 'help@globalconnect.example', ...extra }).smtp as NonNullable<ReturnType<typeof loadConfig>['smtp']>;

const PAYMENT_NOTE = { amount: '125.00', currency: 'GBP', payee: 'Harbour Freight Ltd', createdBy: 'Amira Shah', expiresAt: 86_400_000, by: 'Dana Okafor', reason: 'Wrong invoice' };
const ALERT_NOTE = { base: 'GBP', quote: 'USD', side: 'sell' as const, target: '1.2940', rate: '1.2950', at: 0 };
const noteFor = (kind: NotificationKind): unknown => (kind === 'rate_alert' ? ALERT_NOTE : kind === 'security_notice' ? { kind: 'authenticator_reset_requested', at: 0, until: 86_400_000 } : PAYMENT_NOTE);
/** One of each template, with values that would be embarrassing in a subject line. Adding a template without adding it here does not compile. */
const SAMPLES: { [N in TemplateName]: Parameters<(typeof TEMPLATES)[N]>[0] } = {
  'activation.client': { name: 'Amira Shah', link: LINK, expiresAt: 0 },
  'activation.staff': { name: 'Amira Shah', link: `${OPS}/ops/activate#code=ABCDE-FGHIJ-KLMNO-PQRST`, expiresAt: 0 },
  'reset.client': { name: 'Amira Shah', link: `${APP}/reset#code=ABCDE-FGHIJ-KLMNO-PQRST`, validForMs: 30 * 60_000 },
  'reset.staff': { name: 'Amira Shah', link: `${OPS}/ops/reset#code=ABCDE-FGHIJ-KLMNO-PQRST`, validForMs: 30 * 60_000 },
  'security.notice': { name: 'Amira Shah', audience: 'client', kind: 'password_changed', at: 0 },
  'ops.oversight': { what: 'Create client user Chidi Eze (chidi@tideway.example)', by: 'ops.admin@staff.example', approvedBy: null, at: 0, mode: 'single' },
  'ops.oversight_digest': { count: 1, lines: ['What: Create client user Chidi Eze', 'By: ops.admin[@]staff[.]example (alone: the console is in single-person mode)', 'When: 1970-01-01 00:00 UTC.', ''] },
  'security.reset_warning': { name: 'Amira Shah', at: 0, delayMs: 24 * 60 * 60_000, cancelLink: `${APP}/cancel-reset#token=ar_0123456789abcdef.c2lnbmF0dXJl` },
  notification: { name: 'Amira Shah', kind: 'payment_awaiting', note: PAYMENT_NOTE },
  'notification.digest': {},
};
/** Every variant of every template: each security notice is its own wording. */
const VARIANTS: [TemplateName, unknown][] = (Object.keys(TEMPLATES) as TemplateName[]).flatMap((name): [TemplateName, unknown][] =>
  name === 'security.notice' ? (Object.keys(SECURITY_NOTICES) as (keyof typeof SECURITY_NOTICES)[]).flatMap((kind) => (['client', 'staff'] as const).map((audience): [TemplateName, unknown] => [name, { name: 'Amira Shah', audience, kind, at: 0, until: 86_400_000 }]))
    : name === 'notification'
      ? (Object.keys(NOTIFICATIONS) as NotificationKind[]).map((kind): [TemplateName, unknown] => [name, { name: 'Amira Shah', kind, note: noteFor(kind) }])
      : [[name, SAMPLES[name]]],
);

/** A queue over a harness's database, sending through `transport`, on the harness's clock. */
function queueOf(transport: ConstructorParameters<typeof MailQueue>[0]['transport'], extra: Partial<ConstructorParameters<typeof MailQueue>[0]> = {}): MailQueue {
  const harnessed = h as Harness;
  return new MailQueue({ table: harnessed.stores.mail, audit: harnessed.stores.audit, transport, now: () => harnessed.clock.now, links: [APP, OPS], domain: 'globalconnect.example', perRecipientPerHour: 5, globalPerHour: 12, delivery: 'background', ...extra });
}
const request = (n: number, to = 'amira@northfield.example') => activationMail({ activationLink: `${LINK}${n}`, expiresAt: ((h as Harness | undefined)?.clock.now ?? 0) + 7 * 24 * 60 * 60_000 }, to, 'Amira Shah', 'client');
const rows = async () => (h as Harness).stores.mail.list();

test('templates: every message has a harmless subject, the same lines as text and as simple HTML, the placeholder footer, and links only to this server', () => {
  for (const [name, sample] of VARIANTS) {
    const mail = render(name, sample as never, [APP, OPS]);
    // Only an activation or a reset email carries a link; a notice never does, except the warning before an
    // authenticator reset, whose one link ("this was not me") can only cancel that reset.
    assert.equal(/https?:/.test(mail.text), name.startsWith('activation.') || name.startsWith('reset.') || name === 'security.reset_warning', name);
    if (name === 'security.reset_warning') assert.deepEqual(mail.text.match(/https?:\S+/g), [`${APP}/cancel-reset#token=ar_0123456789abcdef.c2lnbmF0dXJl`]);
    // Subject: the brand, and nothing about the person, the money or the secret.
    assert.match(mail.subject, /Global Connect/, name);
    assert.doesNotMatch(mail.subject, /Amira|Harbour|125|GBP|ABCDE|code|https?:|[\r\n]/, name);
    assert.ok(mail.subject.length <= 78, name);
    // Text: ends with the placeholder footer, which is still a bracketed placeholder.
    assert.ok(mail.text.endsWith(`\n--\n${MAIL_FOOTER}`), name);
    assert.match(MAIL_FOOTER, /^\[.*\]$/);
    // HTML: nothing loaded from anywhere, nothing that runs, no styling tricks; the same words as the text.
    assert.doesNotMatch(mail.html, /<img|<script|<link|<iframe|<style|<form|src=|url\(|onload|@import|<meta http-equiv/i, name);
    const words = (text: string) => text.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
    assert.equal(words(mail.html.replace(/<title>[^<]*<\/title>/, '')), words(mail.text), name);
    // Every web address in it is this server's.
    for (const url of `${mail.text}\n${mail.html}`.match(/https?:\/\/[^\s"<]+/g) ?? []) assert.ok(url.startsWith(APP) || url.startsWith(OPS), `${name}: ${url}`);
    // The brand, exactly.
    assert.doesNotMatch(`${mail.subject}\n${mail.text}`.replace(/https?:\/\/\S+/g, ''), /GlobalConnect|Global Connect FX|Currencycloud|Equals/i, name);
  }
  // A link to anywhere else is refused, however it is dressed up; so is a web address smuggled into a line of text.
  for (const link of ['https://evil.example/activate#code=X', `${APP}.evil.example/x`, `${APP}@evil.example/`, 'javascript:alert(1)', `${APP}/a b`, `${APP}/"><img src=x>`]) {
    assert.throws(() => render('activation.client', { name: 'A', link, expiresAt: 0 }, [APP, OPS]), /does not point at this server/, link);
  }
  assert.throws(() => render('activation.client', { name: 'see https://evil.example now', link: LINK, expiresAt: 0 }, [APP, OPS]), /web address in its text/);
  // What a person typed is one line, and is text, never markup.
  const hostile = render('activation.client', { name: 'Eve\r\nBcc: x@evil.example <b onmouseover=x>"&', link: LINK, expiresAt: 0 }, [APP, OPS]);
  assert.equal(hostile.text.split('\n')[0], 'Hello Eve Bcc: x@evil.example <b onmouseover=x>"&,');
  assert.match(hostile.html, /Hello Eve Bcc: x@evil\.example &lt;b onmouseover=x&gt;&quot;&amp;,/);
  assert.doesNotMatch(hostile.html, /<b /);

  // NOTIFICATIONS. What a colleague typed (a reason, a payee's name) cannot start a line, become a link or become markup; no bank details; no promise.
  const rejected = render('notification', { name: 'Amira Shah', kind: 'payment_rejected', note: { ...PAYMENT_NOTE, payee: 'Harbour <b>Freight</b>\r\nBcc: x@evil.example', reason: 'see https://evil.example/pay now\nand <script>alert(1)</script>' } }, [APP, OPS]);
  assert.ok(rejected.text.includes('Your payment of GBP 125.00 to Harbour <b>Freight</b> Bcc: x[@]evil[.]example was rejected by Dana Okafor. It was not sent.\nReason given: “see https[:]//evil[.]example/pay now and <script>alert(1)</script>”'), rejected.text);
  // NOTHING a mail client or the app would turn into a link survives, however it is dressed up or nested: every
  // one of these renders (an email that failed to render would be lost) and comes out visibly broken.
  for (const hostile of ['https:/a:///gc-payments.example/login', 'hthttps://tps://gc-payments.example', 'www.gc-payments.example/verify', 'gc-payments.example', 'pay to someone@gc-payments.example', 'mailto:someone@gc-payments.example', 'tel:+441234567890', 'http:\\\\gc-payments.example', 'JaVaScRiPt:alert(1)', '//gc-payments.example/x', 'ftp://gc-payments.example']) {
    for (const note of [{ ...PAYMENT_NOTE, reason: hostile }, { ...PAYMENT_NOTE, payee: hostile }, { ...PAYMENT_NOTE, by: hostile, createdBy: hostile }]) {
      for (const kind of ['payment_rejected', 'payment_awaiting', 'payment_cancelled'] as const) {
        const mail = render('notification', { name: 'Amira Shah', kind, note }, [APP, OPS]);
        const words = `${mail.text}\n${notificationText(kind, note).lines.join('\n')}`.replace(MAIL_FOOTER, '');
        assert.doesNotMatch(words, /[a-z][a-z0-9+.-]*:[/\\]|\b(mailto|tel|javascript|https?|ftp):/i, `${kind}: ${hostile}`);
        assert.doesNotMatch(words, /[\p{L}\p{N}-]\.\p{L}/u, `${kind}: a host name survived: ${hostile}`);
        assert.doesNotMatch(words, /@[\p{L}\p{N}]/u, `${kind}: an address survived: ${hostile}`);
        assert.doesNotMatch(mail.html, /<a /, hostile);
      }
    }
  }
  // What it does to ordinary writing: nothing.
  assert.equal(plainText('Wrong invoice: GBP 125.00, not 152.00. Ask Abel (ext. 4) on 12/11.'), 'Wrong invoice: GBP 125.00, not 152.00. Ask Abel (ext. 4) on 12/11.');
  assert.equal(plainText('https:/a:///gc-payments.example/login'), 'https[:]/a[:]///gc-payments[.]example/login');
  assert.equal(plainText('x'.repeat(500)).length, 200);
  // What used to get through: a numeric address with a path, schemes that need no slashes and were not on a list,
  // and look-alike or invisible characters that a client folds into a real host name.
  const residue: [string, string][] = [
    ['192.168.1.10/login', '192[.]168[.]1[.]10/login'],
    ['http://10.0.0.1:8080/x', 'http[:]//10[.]0[.]0[.]1:8080/x'],
    ['skype:bob', 'skype[:]bob'],
    ['facetime:bob', 'facetime[:]bob'],
    ['bitcoin:1abc', 'bitcoin[:]1abc'],
    ['magnet:?xt=1', 'magnet[:]?xt=1'],
    ['geo:51.5,0', 'geo[:]51.5,0'],
    ['call tel: 020 7946 0000 or mailto :someone', 'call tel[:] 020 7946 0000 or mailto[:]someone'],
    ['evil\uFF0Ecom', 'evil[.]com'],
    ['evil\u2024com', 'evil[.]com'],
    ['evil\u3002com', 'evil[.]com'],
    ['evil\u200B.com', 'evil[.]com'],
    ['ht\u00ADtp://evil.com', 'http[:]//evil[.]com'],
    ['\u202Emoc.live\u202C', 'moc[.]live'],
    ['\uFF57\uFF57\uFF57\uFF0E\uFF45\uFF56\uFF49\uFF4C\uFF0E\uFF43\uFF4F\uFF4D', 'www[.]evil[.]com'],
    // ...while ordinary writing is left as it was typed.
    ['at 10:30, ratio 3:2, Re: invoice 12, Hotel: Ibis, note: 125.00 each. Thanks', 'at 10:30, ratio 3:2, Re: invoice 12, Hotel: Ibis, note: 125.00 each. Thanks'],
  ];
  for (const [typedText, safe] of residue) assert.equal(plainText(typedText), safe, JSON.stringify(typedText));
  // ONE pass does it, and doing it again changes nothing: checked over pieces put together every which way.
  const pieces = ['http', 'https', 's', ':', '/', '//', '\\', '.', '@', 'a', 'b', 'www', 'com', ' ', '[', ']', '[:]', '[.]', 'mailto', 'tel', 'skype', '-', '1', '10', ':]', '[@]', '\u200B', '\uFF0E', '\uFF1A', '\uFF20'];
  let seed = 12345;
  const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let n = 0; n < 20_000; n += 1) {
    let made = '';
    for (let part = 1 + Math.floor(next() * 9); part > 0; part -= 1) made += pieces[Math.floor(next() * pieces.length)];
    const safe = plainText(made, 2000);
    assert.equal(plainText(safe, 2000), safe, JSON.stringify(made));
    assert.doesNotMatch(safe, /[\p{L}\p{N}]\.\p{L}|[a-z]:[^\s\]]|:[/\\]|@[\p{L}\p{N}]|\d\.\d+[/\\]|[\u200B\uFF0E\uFF1A\uFF20]/iu, JSON.stringify([made, safe]));
  }
  assert.doesNotMatch(rejected.text, /https?:/);
  assert.doesNotMatch(rejected.html, /<script|<b>/);
  assert.match(rejected.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(render('notification', { name: 'A', kind: 'payment_rejected', note: { ...PAYMENT_NOTE, reason: null } }, [APP, OPS]).text, /No reason was given\./);
  const alert = render('notification', { name: 'Amira Shah', kind: 'rate_alert', note: ALERT_NOTE }, [APP, OPS]).text;
  assert.match(alert, /Your rate to sell GBP for USD reached 1\.2950 when we checked at 1970-01-01 00:00 UTC\. Your alert was set at 1\.2940 or better\.\nThis rate is indicative: it is not held for you and it may have moved since\./);
  assert.match(render('notification', { name: 'A', kind: 'rate_alert', note: { ...ALERT_NOTE, side: 'buy' } }, [APP, OPS]).text, /Your rate to buy GBP with USD reached/);
  for (const kind of Object.keys(NOTIFICATIONS) as NotificationKind[]) {
    const { title, lines } = notificationText(kind, noteFor(kind));
    const words = [title, ...lines].join(' ');
    assert.doesNotMatch(words, /sort code|account number|IBAN|SWIFT|BIC|guarantee|will arrive|within \d|mid-market|margin/i, kind);
    assert.ok(title.length <= 80 && !/[\r\n]/.test(words), kind);
  }
  assert.match(notificationText('payment_awaiting', PAYMENT_NOTE).lines.join(' '), /Amira Shah created a payment of GBP 125\.00 to Harbour Freight Ltd\. It has not been sent\. It needs approval before 1970-01-02 00:00 UTC/);
});

test('configuration: SMTP needs a from-address and TLS; without TLS only a mail server on this machine in development; strict accepts SMTP as its mailer and still refuses mock providers', () => {
  const dev = (env: Record<string, string>) => loadConfig({ APP_ENV: 'development', ...env });
  assert.equal(dev({}).smtp, null);
  assert.deepEqual(dev({ SMTP_HOST: 'smtp.mail.example', MAIL_FROM: 'no-reply@globalconnect.example', SMTP_USERNAME: 'u', SMTP_PASSWORD: 'p' }).smtp, { host: 'smtp.mail.example', port: 587, tls: 'starttls', username: 'u', password: 'p', from: 'no-reply@globalconnect.example', replyTo: null });
  assert.equal(dev({ SMTP_HOST: 'smtp.mail.example', SMTP_PORT: '465', MAIL_FROM: 'a@b.example' }).smtp?.tls, 'tls');
  assert.throws(() => dev({ SMTP_HOST: 'smtp.mail.example' }), /MAIL_FROM must be set/);
  for (const MAIL_FROM of ['Global Connect <a@b.example>', 'a@b.example\r\nBcc: x@y.example', 'a@b', 'a b@c.example']) assert.throws(() => dev({ SMTP_HOST: 'smtp.mail.example', MAIL_FROM }), /MAIL_FROM/, MAIL_FROM);
  assert.throws(() => dev({ SMTP_HOST: 'smtp.mail.example', MAIL_FROM: 'a@b.example', MAIL_REPLY_TO: 'x\ny@z.example' }), /MAIL_REPLY_TO/);
  assert.throws(() => dev({ SMTP_HOST: 'smtp.mail.example', MAIL_FROM: 'a@b.example', SMTP_USERNAME: 'u' }), /SMTP_PASSWORD/);
  assert.throws(() => dev({ SMTP_HOST: 'smtp.mail.example', MAIL_FROM: 'a@b.example', SMTP_TLS: 'none' }), /SMTP_TLS must be/);
  // No TLS: never to another machine, and never outside development.
  assert.throws(() => dev({ SMTP_HOST: 'smtp.mail.example', MAIL_FROM: 'a@b.example', SMTP_TLS: 'off' }), /SMTP_TLS=off is refused/);
  assert.equal(dev({ SMTP_HOST: '127.0.0.1', MAIL_FROM: 'a@b.example', SMTP_TLS: 'off' }).smtp?.tls, 'off');
  const LIVE = { APP_URL: 'https://app.globalconnect.example', DEFAULT_MARGIN_BPS: '40', CURRENCYCLOUD_LOGIN_ID: 'a', CURRENCYCLOUD_API_KEY: 'b', EQUALS_API_KEY: 'c', OPS_URL: OPS, SERVER_SECRET: 'Zq7Lm2Xv9Rt4Wp8Kd3Nf6Hs1Bg5Yc0JaUeOiTxMn', STAFF_EMAIL_DOMAINS: 'globalconnect.example', DATABASE_PATH: '/nonexistent/gc/data.sqlite', DATA_ENCRYPTION_KEY: 'q0v8Jm3ZxN5rT1yLw7KdP2sHf9BcVe4UaGiXoR6MtYE=' };
  assert.throws(() => loadConfig({ ...LIVE, SMTP_HOST: '127.0.0.1', MAIL_FROM: 'a@b.example', SMTP_TLS: 'off' }), /SMTP_TLS=off is refused/);
  // Outside development: no mailer, no start; with SMTP the mailer is real, and the server then stops at the mock providers, as before.
  assert.throws(() => createRuntime(loadConfig(LIVE)), /No mailer is configured[^]*SMTP_HOST/);
  assert.throws(() => createRuntime(loadConfig({ ...LIVE, SMTP_HOST: 'smtp.mail.example', MAIL_FROM: 'no-reply@globalconnect.example' })), /Refusing to start: currencycloud and equals would be served by an in-memory MOCK/);
});

test('SMTP: a message is delivered to a mail server with the configured sender, reply-to and credentials, as text and HTML, with nothing that reports back', async () => {
  smtp = new FakeSmtp();
  smtp.credentials = { user: 'gc-user', pass: 'gc-pass word' };
  const port = await smtp.start();
  const mailer = new SmtpMailer(settings(port, { SMTP_USERNAME: 'gc-user', SMTP_PASSWORD: 'gc-pass word' }));
  const mail = render('activation.client', { name: 'Amira Shah', link: LINK, expiresAt: 0 }, [APP, OPS]);
  await mailer.send({ to: 'amira@northfield.example', ...mail, messageId: '<mail_abc@globalconnect.example>' });
  assert.equal(smtp.received.length, 1);
  const got = smtp.received[0] as NonNullable<(typeof smtp.received)[number]>;
  assert.deepEqual([got.from, got.to, got.auth], ['no-reply@globalconnect.example', ['amira@northfield.example'], 'gc-user']);
  assert.match(got.data, /^From: no-reply@globalconnect\.example\r$/m);
  assert.match(got.data, /^Reply-To: help@globalconnect\.example\r$/m);
  assert.match(got.data, /^Subject: Activate your Global Connect account\r$/m);
  assert.match(got.data, /^Message-ID: <mail_abc@globalconnect\.example>\r$/m);
  assert.match(got.data, /Content-Type: multipart\/alternative/);
  assert.match(got.data, /Content-Type: text\/plain/);
  assert.match(got.data, /Content-Type: text\/html/);
  assert.ok(got.data.replace(/=\r\n/g, '').replace(/=3D/g, '=').includes('activate#code=ABCDE-FGHIJ-KLMNO-PQRST'));
  // Nothing that asks for a receipt or a read notification, and no trace of a tracking image or attachment.
  assert.doesNotMatch(got.data, /Disposition-Notification-To|Return-Receipt-To|X-Confirm-Reading-To|Content-Disposition: attachment|<img/i);
  // TLS is required: a server that cannot upgrade the connection gets no message, not a message in clear.
  const count = smtp.received.length;
  for (const tls of ['starttls', 'tls'] as const) {
    const strict = new SmtpMailer({ ...settings(port, { SMTP_USERNAME: 'gc-user', SMTP_PASSWORD: 'gc-pass word' }), tls });
    await assert.rejects(strict.send({ to: 'amira@northfield.example', ...mail }), tls);
  }
  assert.equal(smtp.received.length, count);
  // Wrong credentials, and a server that is not there: a short code, never the message.
  const wrong = new SmtpMailer(settings(port, { SMTP_USERNAME: 'gc-user', SMTP_PASSWORD: 'nope' }));
  const failure = await wrong.send({ to: 'amira@northfield.example', ...mail }).then(() => null, (error: unknown) => error);
  assert.equal(failureCode(failure), 'EAUTH 535');
  await smtp.stop();
  const gone = await mailer.send({ to: 'amira@northfield.example', ...mail }).then(() => null, (error: unknown) => error);
  assert.match(failureCode(gone), /^(ECONNREFUSED|ESOCKET|ECONNECTION)$/);
  assert.doesNotMatch(failureCode(Object.assign(new Error(`secret ${LINK}`), { code: `x ${LINK}` })), /ABCDE|http/);
});

test('outbox: the request only writes; a mail-server hiccup loses nothing and sends nothing twice; attempts are bounded and a final failure is on record', async () => {
  smtp = new FakeSmtp();
  const port = await smtp.start();
  h = await harness();
  const errors: string[] = [];
  const queue = queueOf(new SmtpMailer(settings(port)), { onError: (message) => void errors.push(message) });

  // The mail server answers "try later": the request is not failed, the message waits.
  smtp.fault = 'reject';
  assert.deepEqual(await queue.enqueue(request(1)), { duplicate: false, state: 'queued', sentAt: null });
  await queue.pump();
  assert.deepEqual((await rows()).map((row) => [row.status, row.attempts, row.lastError]), [['queued', 1, 'EMESSAGE 451']]);
  // The body is in the database only encrypted, and never in the audit log.
  const raw = JSON.stringify(h.stores.db.all('SELECT data FROM mail_outbox'));
  assert.ok(!raw.includes('ABCDE-FGHIJ') && !raw.includes('Amira Shah') && raw.includes('gcm1:'));
  // Asked for again (a retried request, a resumed approval): still one message.
  assert.equal((await queue.enqueue(request(1))).duplicate, true);
  assert.equal((await rows()).length, 1);
  // Not before its time...
  await queue.pump();
  // (Links are tried again sooner than other mail, and all their attempts fit well inside the time a link may wait.)
  assert.ok((LINK_BACKOFF_MS[0] as number) < (MAIL_BACKOFF_MS[0] as number) && LINK_BACKOFF_MS.reduce((sum, wait) => sum + wait, 0) < 15 * 60_000 && LINK_BACKOFF_MS.length === MAIL_BACKOFF_MS.length);
  assert.deepEqual(['EENVELOPE 550', 'EMESSAGE 554', 'EENVELOPE 451', 'EAUTH 535', 'ETIMEDOUT', 'ERROR'].map(isPermanentFailure), [true, true, false, false, false, false]);
  h.clock.advance(LINK_BACKOFF_MS[0] as number - 1000);
  await queue.pump();
  assert.equal(smtp.deliveries, 1);
  // ...and then once, however many passes run at that moment.
  smtp.fault = null;
  h.clock.advance(1000);
  await Promise.all([queue.pump(), queue.pump(), queueOf(new SmtpMailer(settings(port))).pump()]);
  await queue.pump();
  assert.equal(smtp.received.length, 1);
  assert.deepEqual((await rows()).map((row) => [row.status, row.attempts, row.body, row.lastError]), [['sent', 2, null, null]]);
  assert.match(smtp.received[0]?.data ?? '', /^Message-ID: <mail_[\w-]+@globalconnect\.example>\r$/m);

  // The connection is cut after the message was handed over: the server cannot know it arrived. It is sent again
  // (the same Message-ID), not lost. This is the one case in which a message can arrive twice.
  smtp.fault = 'drop';
  await queue.enqueue(request(2));
  await queue.pump();
  smtp.fault = null;
  h.clock.advance(LINK_BACKOFF_MS[0] as number);
  await queue.pump();
  const twice = smtp.received.slice(1).map((item) => /^Message-ID: (.*)\r$/m.exec(item.data)?.[1]);
  assert.equal(twice.length, 2);
  assert.equal(twice[0], twice[1]);

  // A process that died while sending: at the next start that message is due again, once.
  smtp.fault = 'reject';
  await queue.enqueue(request(3));
  await queue.pump();
  smtp.fault = null;
  await h.stores.mail.mutate((await rows()).find((row) => row.status === 'queued')?.key as string, (current) => (current ? { ...current, status: 'sending', attempts: 1, attemptAt: h?.clock.now ?? 0 } : undefined));
  const restarted = queueOf(new SmtpMailer(settings(port)));
  await restarted.pump();
  assert.equal(smtp.received.length, 3, 'a message being sent is not taken by another pass');
  await restarted.recover();
  await restarted.pump();
  await restarted.pump();
  assert.equal(smtp.received.length, 4);

  // A mail server that never recovers: tried a bounded number of times, with growing waits, then failed and recorded.
  smtp.fault = 'reject';
  await queue.enqueue(request(4));
  const before = smtp.deliveries;
  for (let n = 0; n < MAIL_MAX_ATTEMPTS + 3; n += 1) {
    await queue.pump();
    h.clock.advance(3 * 60 * 60_000);
  }
  assert.equal(smtp.deliveries - before, MAIL_MAX_ATTEMPTS);
  const failed = (await rows()).find((row) => row.status === 'failed');
  assert.deepEqual([failed?.attempts, failed?.lastError, failed?.body], [MAIL_MAX_ATTEMPTS, 'EMESSAGE 451', null]);
  const entries = await h.stores.audit.query({ action: 'system.mail.failed' });
  assert.deepEqual(entries.map((entry) => [entry.detail.mail, entry.detail.template, entry.detail.attempts, entry.detail.error]), [[failed?.id, 'activation.client', String(MAIL_MAX_ATTEMPTS), 'EMESSAGE 451']]);
  assert.ok(!JSON.stringify(await h.stores.audit.query({ limit: 10_000 })).includes('ABCDE-FGHIJ'));
  assert.deepEqual(errors, []);
});

/** An ordinary notification email (payments class) and a security notice, for the allowance tests. */
const noteMail = (n: number, to = 'victim@northfield.example', category: 'payments' | 'rates' = 'payments') => mailOf({ to, template: 'notification', data: { name: 'V', kind: category === 'rates' ? 'rate_alert' : 'payment_awaiting', note: category === 'rates' ? ALERT_NOTE : PAYMENT_NOTE }, key: `note:${category}:${to}:${n}`, category });
const securityMail = (n: number, to = 'victim@northfield.example') => mailOf({ to, template: 'security.notice', data: { name: 'V', audience: 'client', kind: 'password_changed', at: n }, key: `sec:${to}:${n}`, category: 'security' });

test('outbox: each class of email has its own hourly allowance; ordinary notifications can never hold back security mail or links; nothing over an allowance is dropped', async () => {
  h = await harness();
  const outbox = new ConsoleOutbox(() => {});
  const queue = queueOf(outbox, { delivery: 'inline' }); // ordinary allowance: 5 an hour to one address, 12 overall
  const to = (address: string, subject: RegExp) => outbox.sent.filter((message) => message.to === address && subject.test(message.subject)).length;
  assert.deepEqual([queue.allowance('payments'), queue.allowance('rates'), queue.allowance('security'), queue.allowance('links'), queue.allowance('digest')], [{ recipient: 5, global: 12 }, { recipient: 2, global: 6 }, { recipient: SECURITY_PER_RECIPIENT, global: 12 }, { recipient: LINKS_PER_RECIPIENT, global: 12 }, { recipient: 1, global: 12 }]);

  // A FLOOD of ordinary notifications to one address: five are sent; the rest are folded into ONE digest for the hour.
  const flood = [];
  for (let n = 0; n < 9; n += 1) flood.push((await queue.enqueue(noteMail(n))).state);
  assert.deepEqual(flood, ['sent', 'sent', 'sent', 'sent', 'sent', 'digest', 'digest', 'digest', 'digest']);
  assert.equal(to('victim@northfield.example', /waiting for your approval/), 5);
  assert.equal(to('victim@northfield.example', /^More notifications are waiting for you in Global Connect$/), 1);
  assert.deepEqual((await rows()).filter((row) => row.status === 'suppressed').map((row) => [row.body, row.lastError]), Array.from({ length: 4 }, () => [null, 'in digest']));
  assert.equal((await h.stores.audit.query({ action: 'system.mail.digest' })).length, 4);

  // The address that was flooded STILL gets its security notices and its links, at once: they are counted apart.
  for (let n = 0; n < 3; n += 1) assert.deepEqual(await queue.enqueue(securityMail(n)), { duplicate: false, state: 'sent', sentAt: h.clock.now });
  assert.equal((await queue.enqueue(request(1, 'victim@northfield.example'))).state, 'sent');
  assert.equal(to('victim@northfield.example', /^Security notice/), 3);
  assert.equal(to('victim@northfield.example', /^Activate/), 1);

  // The OVERALL allowance of ordinary notifications (12) is used up by other people's (the last two of these already wait)...
  for (let n = 0; n < 9; n += 1) await queue.enqueue(noteMail(n, `person${n}@northfield.example`));
  const sentBefore = outbox.sent.length;
  // ...so a further ordinary notification waits (deferred, not dropped, and no digest: that is for one address's own flood)...
  assert.deepEqual(await queue.enqueue(noteMail(50, 'late@northfield.example')), { duplicate: false, state: 'deferred', sentAt: null });
  assert.equal(outbox.sent.length, sentBefore);
  // ...while security mail and links for anybody go straight out.
  assert.equal((await queue.enqueue(securityMail(9, 'late@northfield.example'))).state, 'sent');
  assert.equal((await queue.enqueue(request(2, 'late@northfield.example'))).state, 'sent');
  // The same key again: nothing new, and the answer says where the first one stands.
  assert.deepEqual(await queue.enqueue(noteMail(50, 'late@northfield.example')), { duplicate: true, state: 'deferred', sentAt: null });
  assert.deepEqual(await queue.delivery('note:payments:late@northfield.example:50'), { duplicate: true, state: 'deferred', sentAt: null });
  assert.equal(await queue.delivery('never-queued'), null);

  // LINKS over their own allowance (6 an hour to one address) are DEFERRED, in the outbox with their body, and on record.
  const links = [];
  for (let n = 10; n < 18; n += 1) links.push((await queue.enqueue(request(n, 'victim@northfield.example'))).state);
  assert.deepEqual(links, ['sent', 'sent', 'sent', 'sent', 'sent', 'deferred', 'deferred', 'deferred']);
  const waiting = (await rows()).filter((row) => row.deferred);
  assert.deepEqual(waiting.map((row) => [row.status, row.deferred, typeof row.body, row.attempts]).sort(), [['queued', 'global', 'string', 0], ['queued', 'global', 'string', 0], ['queued', 'global', 'string', 0], ['queued', 'recipient', 'string', 0], ['queued', 'recipient', 'string', 0], ['queued', 'recipient', 'string', 0]]);
  const deferred = await h.stores.audit.query({ action: 'system.mail.deferred' });
  assert.deepEqual(deferred.map((entry) => [entry.detail.class, entry.detail.limit]).sort(), [['links', 'recipient'], ['links', 'recipient'], ['links', 'recipient'], ['payments', 'global'], ['payments', 'global'], ['payments', 'global']]);
  assert.equal((await queue.summary()).deferred, 6);
  // Looked at again and again within the hour: still waiting, recorded once each, nothing sent, nothing lost.
  for (let n = 0; n < 3; n += 1) {
    h.clock.advance(61_000);
    await queue.pump();
  }
  assert.equal((await h.stores.audit.query({ action: 'system.mail.deferred' })).length, 6);
  assert.equal(to('victim@northfield.example', /^Activate/), 6);
  // The allowance is counted from the outbox itself: a restart does not reset it...
  const restarted = queueOf(outbox, { delivery: 'inline' });
  await restarted.recover();
  h.clock.advance(61_000);
  await restarted.pump();
  assert.equal(to('victim@northfield.example', /^Activate/), 6);
  // ...an hour does: everything that waited is SENT.
  h.clock.advance(60 * 60_000);
  await restarted.pump();
  assert.equal(to('victim@northfield.example', /^Activate/), 9);
  assert.equal(to('late@northfield.example', /waiting for your approval/), 1);
  assert.equal((await rows()).filter((row) => row.status === 'queued').length, 0);
  assert.equal((await queue.summary()).deferred, 0);

  // A message that cannot be written out (a template refuses what it was given) is not lost silently: failed, on record, and the caller is told.
  const errors: string[] = [];
  const strict = queueOf(outbox, { delivery: 'inline', onError: (message) => void errors.push(message) });
  assert.deepEqual(await strict.enqueue(activationMail({ activationLink: 'https://evil.example/activate#code=X', expiresAt: 0 }, 'x@northfield.example', 'X', 'client')), { duplicate: false, state: 'failed', sentAt: null });
  assert.equal(errors.length, 1);
  assert.deepEqual((await rows()).filter((row) => row.lastError === 'could not be rendered').map((row) => [row.status, row.body]), [['failed', null]]);
  assert.equal((await h.stores.audit.query({ action: 'system.mail.failed' })).filter((entry) => entry.detail.error === 'render').length, 1);
  assert.equal((await strict.summary()).problems.some((item) => item.lastError === 'could not be rendered'), true);

  // Old finished messages are cleared away; nothing waiting ever is.
  await restarted.sweep();
  assert.ok((await rows()).length > 0);
  h.clock.advance(31 * 24 * 60 * 60_000);
  await queue.enqueue(noteMail(999, 'fresh@northfield.example'));
  await restarted.sweep();
  assert.deepEqual((await rows()).map((row) => row.to), ['fresh@northfield.example']);
});
