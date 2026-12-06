# EBICS Test Server

A local EBICS H005 (EBICS 3.0) bank server for testing your EBICS client. Run it,
point your client at it, and exercise key exchange, uploads, and downloads without
touching a real bank.

It ships with a web admin UI so you can manage subscribers, seed demo accounts, and
inspect every request and response.

## Features

- EBICS H005 protocol over a single `/ebics` endpoint
- Both EBICS subscriber models: **T** (transport only) and **TS** (transport and signature), chosen per subscriber
- Key exchange: INI, HIA, HPB, plus key management (HCA, HCS, PUB, SPR)
- Order info downloads: HEV, HPD, HKD, HTD, HAA, HAC
- Generic upload and download: BTU and BTD with BTF service parameters
- Payment processing: parses pain.001 credit transfers
- Statement generation: camt.053 and MT940
- XML signing and schema validation on both requests and responses
- Upload signature verification like a bank: every upload's A006 signature, `DataDigest` and signer are checked against the subscriber's INI key, for T and TS alike (`091301` signature verification failed, `091304` signer unknown, `091120` partner mismatch, `091111` unreadable signature file)
- Return codes follow EBICS 3.0 Annex 1: business-related codes (e.g. `091301`, `090003`, `090004`) are returned in the response body while the technical code stays `000000`
- SQLite storage that survives restarts
- Admin UI for subscribers, banking data, and a full protocol log

## Requirements

- Node.js 20, 22 or 24 (an `.nvmrc` pins 22; run `nvm use`). `better-sqlite3` is a native module and
  may have no prebuilt binary for the newest Node releases, which fails at start-up with
  "Could not locate the bindings file".
- pnpm

## Quick start

```bash
pnpm install
pnpm dev
```

The server starts on http://localhost:4150.

- EBICS endpoint: `POST http://localhost:4150/ebics`
- Health check: `GET http://localhost:4150/health`
- Admin API: `http://localhost:4150/api`

### Admin UI

The server serves the admin UI at `/admin` once it is built:

```bash
pnpm build:admin
pnpm dev
```

Then open http://localhost:4150/admin.

To develop the UI with hot reload, run it separately:

```bash
pnpm dev:admin
```

## Connecting a client

Use these defaults when you set up the bank connection in your EBICS client:

| Setting     | Value                          |
| ----------- | ------------------------------ |
| Host ID     | `TESTHOST`                     |
| URL         | `http://localhost:4150/ebics`  |
| EBICS version | H005 (EBICS 3.0)             |

Create a subscriber in the admin UI (or via `POST /api/subscribers`), run INI and HIA
from your client, then activate the subscriber in the admin UI before downloading the
bank keys with HPB.

To skip the activation step during local testing, start the server with
`EBICS_ALLOW_PREACTIVATION=true` so HPB works right after INI and HIA.

## EBICS T and TS subscribers

Every subscriber has an EBICS type, chosen when it is created (admin UI, or `ebicsType` in
`POST /api/subscribers`; default `TS`):

| | TS (transport and signature) | T (transport only) |
| --- | --- | --- |
| Key orders | `INI` (A005/A006 signature key) and `HIA` (X002 + E002) | the same: `INI` and `HIA` (EBICS 3.0 §4.4.1.1) |
| Ready for activation | after both `INI` and `HIA` | after both `INI` and `HIA` |
| `HPD` | advertises signature version `A006` | advertises `A006` too |
| Uploaded `pain.001` (BTU) | with a `SignatureFlag`: booked immediately, the bank-technical electronic signature is the approval; without it: held like T | no `SignatureFlag` (transport signature only): held as a pending payment until confirmed; a `SignatureFlag` is refused with `090003` (no bank-technical signing right) |

### Approving T payments

A T subscriber's signature is only a transport signature, so a real bank asks a user to approve uploaded payments in its web
app. Here the admin UI page **Payments** plays that role: it lists the pending payment files, and
**Confirm** books them (debiting the debtor account and crediting the creditor when it is held
here), **Reject** discards them. The same actions are available through the admin API:

| Endpoint | Purpose |
| --- | --- |
| `GET /api/payments[?status=PENDING\|CONFIRMED\|REJECTED]` | List payments |
| `GET /api/payments/:id` | One payment with its transfers |
| `POST /api/payments/:id/confirm` | Book the payment (`409` if already decided) |
| `POST /api/payments/:id/reject` | Discard the payment (`409` if already decided) |

Files are still validated when uploaded (unknown debtor account, malformed IBAN and so on bounce
immediately with the usual return code); only the booking waits for the approval.
Databases created before T support are migrated automatically and their subscribers stay `TS`.

## Demo data

Seed a demo bank, persons, accounts, and bookings with one call:

```bash
curl -X POST http://localhost:4150/api/banking/seed/demo
```

You can also trigger it from the admin UI.

## Configuration

All settings are read from the environment:

| Variable                   | Default          | Description                                  |
| -------------------------- | ---------------- | -------------------------------------------- |
| `PORT`                     | `4150`           | HTTP port                                    |
| `EBICS_HOST_ID`            | `TESTHOST`       | EBICS host ID                                |
| `EBICS_DB_PATH`            | `./ebics-test.db`| SQLite file, or `:memory:` for ephemeral runs |
| `EBICS_ALLOW_PREACTIVATION`| `false`          | Allow HPB before the subscriber is activated |
| `EBICS_STRICT_VALIDATION`  | `true`           | Reject uploads with malformed IBAN or BIC (returns `090004`); set `false` to relax |
| `EBICS_LOG_LEVEL`          | `info`           | Log level (`trace`..`fatal`, or `silent`)    |
| `EBICS_QUIET`              | `false`          | Shorthand for `silent` logging               |
| `EBICS_LOG_JSON`           | unset            | Force raw JSON logs (no pretty printing)      |

The server logs one concise line per EBICS exchange, plus highlights when money
moves and when anything fails. Logging uses pino, so set `EBICS_LOG_JSON=1` for
structured output you can ship or grep.

## Tests

```bash
pnpm test
pnpm typecheck
```

## Project layout

```
packages/
  server/    EBICS protocol, banking logic, admin API, SQLite store
  admin-ui/  SvelteKit admin interface
```

## License

MIT
