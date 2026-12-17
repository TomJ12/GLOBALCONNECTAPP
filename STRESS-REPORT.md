# Stress report (branch `stress-tests`, against commit 8a2576a)

Concurrency and failure tests for the server, in `server/test/stress.*.test.ts` (shared helpers in
`server/test/support/stress.ts`). No production code was changed. A test that exposes a real fault is kept and
marked `todo` (it runs, fails, and does not fail the suite); each is listed under "Faults".

This is a rewrite: the first version of this branch was lost before it was pushed. The areas, the faults and
their test names are the same; "What differs from the first version" is at the end.

## Status after the fix round (branch `fix-round`)

All five faults and the reset-link note are fixed. The 16 `todo` tests are ordinary tests and pass (80 of 80).
Three tests were adjusted to the fixes, and the test names below no longer carry `TODO`:

- `FAULT P2: two simultaneous sends ... refused as a duplicate` was rewritten (now `FAULT P2: three sweeps at
  once send a payment once; and when the provider refuses that one request although the payment exists under
  its key, the payment is not called failed`): two sends of one payment can no longer be at the provider at
  the same moment, so the original staging is impossible. The mock gained the outcome `refused_applied`.
- `payee edited before the approval's check of it`: a payment stopped by the new check at the send already
  has a send key, so the assertion that a `payee_changed` payment has none was removed (it is still never at
  the provider).
- `one signed confirmation submitted 12 times at once`: sending a client activation link now asks for the
  password, and of twelve password checks at once some are answered 429 before they reach the confirmation;
  the test accepts 409 or 429 for the eleven that are not carried out.

The rest of this report is as it was written against 8a2576a.

## Summary

All 8 areas are covered. 80 stress tests in 8 files: 64 pass, 16 are `todo` (expected failures: 15 reproduce
the 5 faults P1, P2, O2, A1, O1; 1 reproduces the reset-link note R1, which is not counted as a fault). Areas 2
(conversions), 5 (audit log), 6 (mail outbox) and 8 (tenant isolation) held everywhere they were pushed.
Severity: P1 medium, P2 medium, O2 medium; A1 and O1 low as shipped (they need a store whose operations yield;
on such a store they would be high).

How races are made: the server is one process on synchronous SQLite, so requests interleave only at awaits. A
competing request is started k turns of the event loop into the other and k is swept. The provider mocks are
subclassed (in the test support file) to be slow, lose answers, time out, answer 500, refuse, or hang.

Two store modes:
- `latency`: every store operation takes a turn of the event loop (the harness's `storeLatency`, the model the
  existing race tests use).
- `inline`: the shipped in-process SQLite, where a request yields only at real I/O (password hashing, a provider
  call, mail).

Limits:
- One process, mock providers, `app.inject`: no real sockets, no real SMTP, no real provider behaviour, no second
  server process on one database (the server forbids it).
- A crash between the mail server accepting a message and that being recorded (documented at-least-once) is not
  tested.
- The client app (`src/`) was not touched or tested.
- `README.md` states a server test count (284); it was not edited.

## Areas

### 1. Payments (`stress.payments.test.ts`), both providers
- Same payment x24 at once under one key (held): one held payment, one provider payment after approval. HELD.
- Same payment x20 at once under one key with no approval rule, provider slow: debited once. HELD.
- 30 different payments at once, then 90 simultaneous approvals: 30 provider payments, balance exact. HELD.
- Approve/reject/cancel at the same instant (rule 1 and 2), swept: one outcome, replies agree with it. HELD.
- Approval against the 48h expiry (clock passes the expiry at every store operation of the approval; exact to
  +-1 ms), against the expiry sweep, and against cancellation: never sent after expiry, never two endings. HELD.
- Approval against a rule change 1 -> 2: sends only if committed under the old rule. HELD.
- Payee edited before the approval's check: blocked. HELD.
- Payee edited after the approval's check and before the send: FAULT P1.

### 2. Conversions (`stress.conversions.test.ts`), both providers
- One quote x25 at once under one key (provider slow): one conversion. Under 25 different keys: one wins, the rest
  get `quote_expired`. HELD.
- 40 conversions at once wanting more than the balance: no overdraft, refusals are `insufficient_funds`, balances
  and the revenue records equal the sum of the booked ones exactly. HELD.
- 200 small conversions both ways at once: each booked once, both balances exact to the penny. HELD.
- Booking whose answer is lost / never arrives / 500, then 10 simultaneous retries and look-ups by key: one
  conversion, no record left open. HELD.

### 3. Auth (`stress.auth.test.ts`), every test in both store modes
- 60 wrong passwords at once: exactly 5 checked, the rest locked, right password then locked. HELD.
- 60 wrong authenticator codes at once over 12 challenges: exactly 5 checked. HELD.
- One authenticator code on 12 challenges at once: one session. HELD. (In `latency` some of the others are
  answered `locked` instead of `code_reused`, because attempts are counted before they are checked; the owner is
  not left locked beyond the first lock term.)
- One recovery code on 12 challenges at once: one session, code spent. HELD.
- One step-up permission presented 15 times at once (approval; direct payment; 15 different payments): used once,
  one provider payment. HELD.
- One password-reset link completed 4 times at once with 4 valid second factors and 4 passwords: one takes
  effect, and it is the one that was answered 200. HELD.
- One invitation, 4 passwords set at once then all confirmations at once; and one right code x12 at once: one
  activation, password and authenticator key belong to the same request. HELD.
- Wrong codes sent alongside an already-used code: FAULT A1 (`latency` only; `inline` holds).
- One reset link completed 10 times at once with 10 valid second factors: NOTE R1 (`latency` only; `inline`
  holds).

### 4. Ops console (`stress.ops.test.ts`)
- One signed confirmation submitted 12 times at once (client activation link; new member of staff with the
  password): carried out once, the rest get 409; an altered field is refused. HELD.
- Two-person mode: one confirmation x10 makes one request; two approvals, a rejection and the requester's
  cancellation of it at once, swept: one decision accepted, margin changed exactly when the request ends
  approved, one audit entry per change. HELD.
- Four staff changing one company's margin at once from the same margin, swept: one wins, others 409 "changed by
  somebody else", audit entries form a from->to chain. HELD.
- Four ops admins changing one person's role at once: consistent. HELD.
- The only two ops admins demote / disable each other at once: FAULT O1 (`latency` only; `inline` holds).
- A member of staff disabled while their confirmed action is in flight: FAULT O2 (both modes).

### 5. Audit log (`stress.audit.test.ts`)
- 4,000 entries appended at once with the log archived every 60 entries, chain checked while writing: sequence
  1..N with no gap or repeat, each entry's previous-hash is its predecessor's hash, signed count matches, an
  earlier checkpoint still verifies. HELD.
- 600 transactions carrying audit entries, a fifth of them rolled back after their first entry was written,
  interleaved with plain appends: state and log agree, nothing from a rolled-back transaction remains. HELD.
- Real traffic at once on a database file (30 payments, 30 refused, 30 conversions, 30 wrong step-up codes,
  company switches; then approve and reject of every payment at once), then a restart and more writes: one chain
  throughout; each payment's entries end in exactly one of sent / rejected. HELD.

### 6. Mail outbox (`stress.mail.test.ts`)
- 150 messages each queued 4 times at once, queue pumped 200 times at once against a slow mail server that fails
  every third attempt, then retried across the back-off: each message accepted exactly once, never handed over
  twice at the same moment, none left. HELD.
- A mail server that never succeeds, pumped by 8 at once across every retry: exactly 6 attempts each, then failed,
  one audit entry each. HELD.
- Through the server: 12 payments created at once then approved at once with the notification scan running
  alongside: each approver gets "waiting for approval" once per payment; the creator gets "sent" once (and the
  separate "approved, being sent" notification at most once). HELD.

### 7. Provider trouble and restarts (`stress.provider.test.ts`), both providers
- 30 payments approved at once while each provider request to make a payment is slow / answer lost / never
  arrives / times out (applied or not) / 500, with 60 reads going on: reads all succeed; every approval is
  answered truthfully ("processing" only when confirmed, otherwise "unknown" and shown as "checking"); after
  sweeps (two at once) and people asking again, every payment is `sent`, at the provider exactly once, balance
  exact. HELD.
- No approval rule: 24 direct payments through the same trouble, each retried twice at once under its key until
  answered: one provider payment per key, never told "failed for good". HELD.
- Provider failing during the approval's own reads (payee, balance), at each read: nothing recorded, the same
  approval works afterwards; a failure inside the send itself leaves it "checking" and the sweep sends it. HELD.
- Server stopped with 20 sends in flight (answer never comes, request applied or not; crash before the provider
  is asked; answer lost), database reopened, start-up sweep with people asking again: each sent exactly once,
  unapproved payment untouched, balance exact, audit verifies. HELD.
- Sweep and people asking again about one unanswered send at the same moment: FAULT P2.
- Payee edited while an approved payment waits to be re-sent: FAULT P1 (second half).

### 8. Tenant isolation under load (`stress.isolation.test.ts`)
- Four companies, two per provider (so two tenants share a provider platform, credentials, adapter registry and
  rate cache), provider mocks acting on any id (`enforceOwnership: false`), every provider call slow. About 500
  interleaved requests: every read endpoint six times per company; new payments; and each company trying every
  other's held payment (approve/reject/cancel), idempotency key, conversion key, quote, payee and company id with
  its own valid session and step-up permissions; plus a person in two companies switching between them 20 times.
  No answer held another company's marker (name, payee, payment id, key, reference, quote, conversion, person);
  balances and client rates were each company's own every time; every cross-company attempt was refused with the
  answer an id that never existed gets; nothing was sent; held payments and quotes untouched; provider calls
  carried only the scopes of the four companies; audit entries about a company were made by its own people. HELD.

## Faults

### P1 (medium): a payee edited between the approval's check and the send is paid at the edited details
- Tests: `stress payments, provider A|B: TODO FAULT P1: payee edited after the approval’s check and before the send: the payment must not be sent to the edited details`
  and `stress provider, provider A|B: TODO FAULT P1: a payee edited while an approved payment is waiting to be re-sent: the re-send does not pay the edited details unseen`.
- Where: `server/src/payments/held.ts`, `HeldPayments.approve` (digest read, then `listBalances`, then the
  transaction) and `HeldPayments.send` / `settle` (pay by payee id; no digest check at send, including every
  later re-send of a payment left in `sending`).
- What happens: the approver's request reads the payee's digest, and the payment is then sent by payee id. An edit
  of the payee's bank details at the provider that lands in between is not seen: the provider pays the new
  details. The approver is told "processing"; the payment ends `sent`; nothing is flagged (`mismatchOf` compares
  amount, currency and payee id only). The window is a few awaits wide in one request, but lasts as long as the
  payment stays in `sending` after an unanswered first send (ten minutes in the second test).

### P2 (medium): one payment can be sent to the provider twice at the same moment; a refusal of one of the two is taken as final
- Tests: `stress provider, provider A|B: TODO FAULT P2 (latency|inline): a payment whose send went unanswered is not asked for twice at the same moment by the sweep and by people asking again`
  and `stress provider, provider A|B: TODO FAULT P2: two simultaneous sends of one payment, one of them refused by the provider as a duplicate: the payment the provider made is not called failed`.
- Where: `server/src/payments/held.ts`, `HeldPayments.send`: `this.inFlight.has(record.id)` is checked, then
  `await beforeSend`, `await stores.payments.update(...)`, and only then `this.inFlight.add(record.id)`.
  `settle`, `sweep` and `forDecision` have the same check-before-await shape.
- What happens: the provider receives two simultaneous requests to make the same payment under the same key.
  With the mocks (which treat them as one) the result is one payment and two "started" attempts. If the provider
  refuses the second as a duplicate and no earlier attempt is on record (server stopped between approval and
  first send), the refusal is treated as the answer to "the first and only attempt": the payment is marked
  `failed`, the creator is notified that it failed, and the provider has made it. A creator who then pays again
  has paid twice. Whether either real provider refuses a simultaneous duplicate was not verified.
- Reach: reproduces with the shipped SQLite when the two callers start in the same turn of the event loop (two
  sweeps, as in the test); for callers on different turns it needs their provider look-ups to complete together.

### O2 (medium): a member of staff who is disabled mid-request still has the action carried out
- Test: `stress ops (latency|inline): TODO FAULT O2: a member of staff disabled while their confirmed action is in flight does not get it carried out`.
- Where: `server/src/ops/console.ts`, `post` (the session and role are read once, when the request arrives) and
  `action` -> `def.apply` (uses `ctx.user` as read then). The password check in `confirm`
  (`OpsAuthService.confirmPassword`, scrypt, queued one at a time for staff) takes real time in between.
- What happens: staff member B presses Confirm on a high-impact action; before B's password check finishes B is
  disabled and signed out (by a colleague, or by break-glass because B's account is compromised). B's action is
  still carried out (answered 303, another admin demoted in the test), and audited in B's name after B was
  disabled. Reproduces on the shipped SQLite.

### A1 (low as shipped; high on any store that yields): the lockout counter is wiped by a racing "code already used" request
- Test: `stress auth (latency): TODO FAULT A1: wrong codes sent alongside an already-used code are still counted and still lock`
  (its `inline` twin, without the prefix, passes).
- Where: `server/src/auth/lockout.ts`, `Lockout.forgive`, called from `AuthService.verifyUserTotp`
  (`server/src/auth/service.ts`). `forgive` writes back the counter values read when ITS request began; failures
  counted by other requests in between, and a lock they started, are overwritten.
- What happens: someone who has the password and one just-used authenticator code (recognised as "used" for up to
  90 seconds) sends it together with wrong guesses. In the test 24 wrong codes were checked against a threshold
  of 5 and the account was never locked. The owner sees no lock and no "account locked" notice. The same
  `forgive` path guards step-up codes; that was not tested.

### O1 (low as shipped; high on any store that yields): the last active ops admin can be removed by two simultaneous removals
- Tests: `stress ops (latency): TODO FAULT O1: the only two ops admins demote each other at the same moment: an active ops admin is always left`
  and `... disable each other ...` (the `inline` twins, without the prefix, pass).
- Where: `server/src/ops/console.ts`, `assertStaffRemovalAllowed` (reads the list of admins) and the `staff.role` /
  `staff.disable` actions' separate `stores.ops.users.update`.
- What happens: both requests see the other admin still in place; both go through (both answered 303). No active
  ops admin is left: nobody can manage staff or companies or give admin approvals until the operator runs
  `create-ops-admin` or break-glass.
- Reach: staff passwords are hashed one at a time, which keeps the two requests a step apart; the test closes
  that step with a busy event loop and one request from a new network.

## Note, not counted as a fault

### R1: one reset link, 10 simultaneous valid completions
- Test: `stress auth (latency): TODO NOTE R1: one password-reset link completed 10 times at once with 10 valid second factors still resets the password, once`
  (its `inline` twin passes; so does the 4-at-once test in both modes).
- Where: `server/src/auth/service.ts`, `AuthService.passwordResetComplete` with `Lockout.begin`: every attempt is
  counted before its code is checked, and a request turned away as locked is counted against the link.
- What happens: the fifth simultaneous attempt starts a lock; the five turned away as "locked" withdraw the link;
  the five let through have spent their recovery codes and find the link gone. Nobody's password is reset.
  Needs ten valid second factors for one account at the same moment, which no real person produces.

## What differs from the first version
- The reset-link note now has its own expected-failure test (`TODO NOTE R1`); the first version only described
  it. That is the 16th `todo` and, with its `inline` twin, two more tests (80 instead of 78).
- Fault-reproducing tests come first in each file.
- Nothing else is meant to differ: same areas, same scenarios, same fault test names.
