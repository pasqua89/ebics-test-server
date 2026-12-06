# Integration guide: connecting an EBICS client (tresorlik) to the test server

This guide is for the developer of an EBICS client service who wants to run it against this test server. It uses
**tresorlik** (the Spring Boot service on `http://localhost:8080`) as the worked example, but the EBICS parts apply to any
H005 (EBICS 3.0) client.

- [1. The big picture](#1-the-big-picture)
- [2. Set up both sides](#2-set-up-both-sides)
- [3. Flow A: onboarding a subscriber (T and TS)](#3-flow-a-onboarding-a-subscriber-t-and-ts)
- [4. Flow B: paying with EBICS T](#4-flow-b-paying-with-ebics-t)
- [5. Flow C: paying with EBICS TS](#5-flow-c-paying-with-ebics-ts)
- [6. Flow D: downloading statements](#6-flow-d-downloading-statements)
- [7. Test data: accounts, balances, custom downloads](#7-test-data-accounts-balances-custom-downloads)
- [8. What the server checks (the rules your client must follow)](#8-what-the-server-checks-the-rules-your-client-must-follow)
- [9. Return codes and how they reach tresorlik](#9-return-codes-and-how-they-reach-tresorlik)
- [10. Failure scenarios you can trigger on purpose](#10-failure-scenarios-you-can-trigger-on-purpose)
- [11. Admin API reference](#11-admin-api-reference)
- [12. Debugging](#12-debugging)
- [13. Integration checklist](#13-integration-checklist)
- [14. Differences from a real bank](#14-differences-from-a-real-bank)

---

## 1. The big picture

Two programs talk to each other, and **you play two roles**: the customer (tresorlik) and the bank operator (the admin
API of the test server).

```
 ┌────────────┐  EBICS H005 (XML over HTTP POST)   ┌────────────────────┐
 │  tresorlik │ ─────────────────────────────────► │  ebics-test-server │
 │  :8080     │ ◄───────────────────────────────── │  :4150             │
 │ (customer) │        POST /ebics                 │  (the "bank")      │
 └────────────┘                                    └────────────────────┘
       ▲                                                     ▲
       │ REST /v1/... (you, via Bruno/curl)                  │ REST /api/... (you, as bank operator)
```

| Side | Base URL | What it is for |
| --- | --- | --- |
| tresorlik REST API | `http://localhost:8080/v1` | Customer actions: create a connection, send INI/HIA, pay, download statements |
| Test server EBICS endpoint | `http://localhost:4150/ebics` | The EBICS wire protocol. tresorlik calls this itself. You never call it by hand. |
| Test server admin API | `http://localhost:4150/api` | Bank-operator actions: create/activate subscribers, approve T payments, seed accounts, inspect logs |
| Test server admin UI | `http://localhost:4150/admin` | Same as the admin API, as a web UI (after `pnpm build:admin`) |

Everything the real bank does **outside** EBICS (creating your contract, activating you after it checked your letter,
approving a T payment in its web app) is an admin-API call here.

### T versus TS in one table

Both subscriber types are onboarded the same way and sign every upload. They differ in what the signature means.

| | EBICS T | EBICS TS |
| --- | --- | --- |
| Keys | X002, E002 **and A006** | X002, E002 and A006 |
| Key orders | `INI` + `HIA` | `INI` + `HIA` |
| Upload (BTU) carries | `SignatureData` + `DataDigest` (transport signature) | `SignatureData` + `DataDigest` (electronic signature) |
| `SignatureFlag` in BTU | **absent** (a flag is refused with `090003`) | **present** |
| What the bank does with a payment | Holds it until a user approves it **outside EBICS** (here: admin API/UI) | Books it immediately |
| tresorlik payment state after submit | `SUBMITTED` (accepted, **not** paid) | `SUBMITTED` (booked) |

A TS upload **without** `SignatureFlag` is treated like T: held for approval.

---

## 2. Set up both sides

### 2.1 Test server

```bash
cd ebics-test-server
pnpm install
pnpm start            # or: pnpm dev (restarts on change)
curl http://localhost:4150/health      # {"status":"ok"}
```

Notes:
- Node 20, 22 or 24 (`.nvmrc` pins 22). `better-sqlite3` is a native module; `pnpm-workspace.yaml` must allow its build
  (`allowBuilds`), already set.
- Default Host ID is `TESTHOST`, SQLite file `./ebics-test.db` (relative to where you start it, i.e. `packages/server/`).

Useful environment variables (set before `pnpm start`):

| Variable | Default | Use it to |
| --- | --- | --- |
| `EBICS_HOST_ID` | `TESTHOST` | Change the Host ID |
| `EBICS_DB_PATH` | `./ebics-test.db` | Use another DB, or `:memory:` for a clean run each start |
| `EBICS_ALLOW_PREACTIVATION` | `false` | Allow HPB before you activate the subscriber (skips the activation step) |
| `EBICS_STRICT_VALIDATION` | `true` | `false` stops rejecting malformed IBAN/BIC in uploads (`090004`) |
| `PORT` | `4150` | Change the HTTP port |

Start over completely: `curl -X POST http://localhost:4150/api/reset` (wipes subscribers, accounts, logs; regenerates the
bank keys). After a reset every client connection must be redone, because the bank keys changed.

### 2.2 tresorlik

tresorlik needs PostgreSQL (see its `run.sh`). Start it against the **real** bank client, not the mock:

```bash
cd tresorlik
./run.sh            # real EBICS client against whatever bank_url you give it
# ./run.sh --local  # NOT this: profile "local" uses a mock bank client and never talks to the server
```

Point a connection at the server with `bank_url = http://localhost:4150/ebics`. tresorlik accepts `http://` for local
servers (production banks must be `https://`). tresorlik uses a single default tenant and no authentication, so the REST
calls below need no credentials.

The Bruno collection in `tresorlik/bruno/` has one request per step below; its environment already points at
`bankUrl = http://localhost:4150/ebics`, `hostId = TESTHOST`.

### 2.3 The identifiers

| Field | Rule | Example |
| --- | --- | --- |
| `host_id` | Must equal the server's Host ID | `TESTHOST` |
| `partner_id` | The customer. Any value `[a-zA-Z0-9,=]{1,35}`, chosen by you | `ACME` |
| `user_id` | The subscriber. Same pattern. One partner can have several users. | `USER1` |
| `connection_id` | tresorlik's own UUID, chosen by the caller (PUT is idempotent) | any UUID |

The server must know `partner_id`/`user_id` **before** the client sends INI, or it answers `091003 EBICS_USER_UNKNOWN`.

---

## 3. Flow A: onboarding a subscriber (T and TS)

The sequence is identical for T and TS. Only the `ebicsType` you choose changes.

```mermaid
sequenceDiagram
    autonumber
    participant Op as You (bank operator)
    participant S as Test server
    participant T as tresorlik
    participant C as You (customer)

    Op->>S: POST /api/subscribers {partnerId,userId,ebicsType}
    C->>T: PUT /v1/connections/{id}
    C->>T: POST .../keys
    Note over T: generates X002, E002, A006
    C->>T: POST .../ini
    T->>S: INI (A006 certificate)
    C->>T: POST .../hia
    T->>S: HIA (X002 + E002 certificates)
    C->>T: GET .../initialization-letter?format=csv
    Note over C,Op: real life: letter with key fingerprints goes to the bank
    Op->>S: POST /api/subscribers/{p}/{u}/activate
    C->>T: POST .../activation/check
    T->>S: HPB
    S-->>T: bank's X002 + E002 certificates
    C->>T: GET .../bank-keys
    Note over C: compare fingerprints with the bank's published values
    C->>T: POST .../bank-keys/confirm
    Note over T: connection ACTIVE
```

### Step by step

**1. Bank operator: create the subscriber** (the contract exists at the bank)

```bash
curl -X POST http://localhost:4150/api/subscribers \
  -H 'Content-Type: application/json' \
  -d '{"partnerId":"ACME","userId":"USER1","ebicsType":"T"}'
# 201 {"partnerId":"ACME","userId":"USER1","ebicsType":"T","state":"NEW",...}
# 409 if it already exists, 400 if ebicsType is not "T" or "TS"
```

**2. Customer: create the connection** (nothing is sent to the bank yet)

```bash
CID=$(uuidgen)
curl -X PUT http://localhost:8080/v1/connections/$CID \
  -H 'Content-Type: application/json' \
  -d '{"name":"ACME test","bank_url":"http://localhost:4150/ebics","host_id":"TESTHOST",
       "partner_id":"ACME","user_id":"USER1","ebics_type":"T"}'
# 201 first time, 200 on replay with the same body
```

**3. Generate the keys.** tresorlik creates three RSA keys with self-signed certificates: X002 (authentication), E002
(encryption), A006 (signature). Private keys never leave tresorlik.

```bash
curl -X POST http://localhost:8080/v1/connections/$CID/keys
# 201 {"connection_id":...,"state":"KEYS_GENERATED","keys":[{"type":"X002",...,"fingerprint_sha256":"..."},
#                                                           {"type":"E002",...},{"type":"A006",...}]}
```

**4. Send INI** (the A006 signature key). Allowed only from `KEYS_GENERATED`.

```bash
curl -X POST http://localhost:8080/v1/connections/$CID/ini        # 202, state INI_ACCEPTED
```

**5. Send HIA** (the X002 and E002 keys). Allowed only from `INI_ACCEPTED`. The server moves the subscriber to
`INITIALIZED` once it has both.

```bash
curl -X POST http://localhost:8080/v1/connections/$CID/hia        # 202, state AWAITING_BANK_ACTIVATION
```

**6. (Optional) Initialization letter.** A real bank wants the key fingerprints on paper or by email. The test server does
not read it, but tresorlik can generate it.

```bash
curl "http://localhost:8080/v1/connections/$CID/initialization-letter?format=csv"   # or format=pdf
```

**7. Bank operator: activate.** This stands for the bank checking your letter and releasing the subscriber. Allowed only
once both INI and HIA arrived (`400` otherwise). It also **creates a demo account** for the partner (see section 7).

```bash
curl -X POST http://localhost:4150/api/subscribers/ACME/USER1/activate    # state READY
```

(With `EBICS_ALLOW_PREACTIVATION=true` you can skip this step.)

**8. Customer: check the activation (HPB).** If the bank has not activated yet the server answers `091004`; tresorlik treats
that as "not yet" and changes nothing, so you can call this repeatedly.

```bash
curl -X POST http://localhost:8080/v1/connections/$CID/activation/check
# 200 {"state":"AWAITING_BANK_ACTIVATION"}  -> not activated yet
# 200 {"state":"BANK_KEYS_PENDING_VERIFICATION"} -> bank keys downloaded, awaiting your confirmation
```

**9. Verify the bank keys.** HPB only *delivers* the bank's keys; anyone between you and the bank could have swapped
them. In real life you compare the fingerprints with what the bank published through another channel. Here the "bank
letter" is the server's host page.

```bash
curl http://localhost:8080/v1/connections/$CID/bank-keys          # keys with fingerprint_sha256 (hex)
# Compare with the server (SHA-256 over the certificate's DER bytes):
curl -s http://localhost:4150/api/host | node -e '
  const j=JSON.parse(require("fs").readFileSync(0,"utf8"));
  const c=require("crypto");
  for (const k of ["authenticationCertificate","encryptionCertificate"]) {
    const der=Buffer.from(j.bankKeys[k].replace(/-----[^-]+-----|\s/g,""),"base64");
    console.log(k, c.createHash("sha256").update(der).digest("hex"));
  }'
```

The admin UI's host page (`/admin/host`) shows the bank certificates as well.

**10. Confirm.**

```bash
curl -X POST http://localhost:8080/v1/connections/$CID/bank-keys/confirm   # 200, state ACTIVE
```

### Connection states in tresorlik

```
CREATED → KEYS_GENERATED → INI_SENT → INI_ACCEPTED → HIA_SENT → AWAITING_BANK_ACTIVATION
        → BANK_KEYS_PENDING_VERIFICATION → ACTIVE          (FAILED or REVOKED are terminal)
```

- `INI_SENT` and `HIA_SENT` are claimed **before** the bank is called. A connection stuck there has an unknown outcome
  (timeout during the call). tresorlik never retries INI/HIA automatically, because a second INI to a real bank changes the
  subscriber state.
- A bank error during INI or HIA moves the connection to `FAILED` (HTTP 502). Create a new connection (and a new
  subscriber on the server, because the old one is already `INITIALIZED` or partially initialised).

### Subscriber states on the server

`NEW → PARTIALLY_INITIALIZED_INI / _HIA → INITIALIZED → READY` (after activation). Also `SUSPENDED`, via
`POST /api/subscribers/:p/:u/suspend` and `/reactivate`.

---

## 4. Flow B: paying with EBICS T

Prerequisite: an `ACTIVE` connection whose `ebics_type` is `T`, and an account that holds money (section 7).

```mermaid
sequenceDiagram
    autonumber
    participant C as You (customer)
    participant T as tresorlik
    participant S as Test server
    participant Op as You (bank operator)

    C->>T: PUT .../payments/{pid}
    C->>T: POST .../payments/{pid}/submit
    T->>S: BTU init (no SignatureFlag) + transfer
    S-->>T: OK (order accepted, held)
    Note over S: pending payment, no money moved
    Op->>S: GET /api/payments?status=PENDING
    Op->>S: POST /api/payments/{id}/confirm
    Note over S: booked: debtor debited, creditor credited if held here
    C->>T: GET .../statements
    T->>S: BTD (camt.053)
    S-->>T: statement with the booking
```

**1. Create the payment** (stored in tresorlik only):

```bash
PID=$(uuidgen)
curl -X PUT http://localhost:8080/v1/connections/$CID/payments/$PID \
  -H 'Content-Type: application/json' \
  -d '{"debtor_name":"ACME GmbH","debtor_iban":"<IBAN of the partner account>",
       "creditor_name":"Jane Doe","creditor_iban":"GB82WEST12345698765432",
       "amount":10.00,"end_to_end_id":"INV-42","remittance_information":"Invoice 42",
       "requested_execution_date":"2026-12-10"}'
# 201 {"state":"CREATED",...}
```

`debtor_iban` must be an account the partner may use (section 7). IBANs must be upper case, no spaces, mod-97 valid.

**2. Submit (BTU).** tresorlik generates a pain.001, signs it (A006), encrypts it and uploads it in two EBICS messages.

```bash
curl -X POST http://localhost:8080/v1/connections/$CID/payments/$PID/submit
# 202 {"state":"SUBMITTED","bank_order_id":...,"bank_transaction_id":...}
```

`SUBMITTED` means **the bank accepted the file**. On T the money has not moved. A failed call marks the payment
`FAILED` (final, 502); create a new payment with a new id after checking the bank. tresorlik never retries a BTU, because the
bank may already hold the order.

**3. Bank operator: approve or reject** (the stand-in for the bank's web app):

```bash
curl "http://localhost:4150/api/payments?status=PENDING"
# [{"id":1,"partnerId":"ACME","userId":"USER1","status":"PENDING","totalCents":1000,"instructions":[...]}]
curl -X POST http://localhost:4150/api/payments/1/confirm      # books it; 409 if already decided
curl -X POST http://localhost:4150/api/payments/1/reject       # discards it; 409 if already decided
```

**4. Customer: see the result.** tresorlik has no per-payment status call to the bank. The booking shows up in the next
statement download (Flow D).

---

## 5. Flow C: paying with EBICS TS

Same calls as Flow B, but the connection was created with `"ebics_type":"TS"`. tresorlik now adds `<SignatureFlag/>` to the
BTU, so the bank treats the A006 signature as a bank-technical electronic signature.

- After `POST .../submit` the server verifies the signature and **books the payment immediately**. There is nothing to
  approve; `GET /api/payments?status=PENDING` stays empty.
- The statement shows the booking right away.

Verify the difference quickly: submit the same payment on a T and on a TS connection and check
`GET /api/payments?status=PENDING` after each.

---

## 6. Flow D: downloading statements

```bash
curl "http://localhost:8080/v1/connections/$CID/statements?from_date=2026-12-01&to_date=2026-12-31" -o statement.xml
# 200 camt.053 XML (exactly as the bank sent it, may contain several accounts)
# 204 no statement data
# 409 connection not ACTIVE, 400 only one of from_date/to_date, 502 bank error
```

Under the hood tresorlik does a **BTD** download in three phases: *initialisation* (the bank returns a transaction id, key
and the first segment), *transfer* (further segments, if any), *receipt* (tresorlik acknowledges only after it decrypted
the data). Never retried automatically.

What the server returns:
1. If you seeded content for that service with `POST /api/download-data` (section 7), it returns that content verbatim.
2. Otherwise, for service **`EOP`** (or `STA`) with message **`camt.053`** (or `mt940`), it generates statements for **all
   accounts the partner may use**, for the requested date range (default: last 30 days).
3. Otherwise there is no data and tresorlik answers `204`.

---

## 7. Test data: accounts, balances, custom downloads

On **activation** the server creates, if the partner has none yet, a person `"<partnerId> / <userId>"` and one EUR account
`"Konto <userId>"` with a valid German-style IBAN, and grants the partner access to it. Its balance starts at 0.

```bash
# find the account (and its IBAN) for the partner
curl http://localhost:4150/api/banking/partners/ACME/accounts
# [{"id":1,"iban":"DE81100200300000000001","currentBalanceCents":0,...}]

# put money on it (amountCents, valueDate required)
curl -X POST http://localhost:4150/api/banking/accounts/1/bookings -H 'Content-Type: application/json' \
  -d '{"amountCents":1000000,"valueDate":"2026-12-01","counterpartyName":"Opening","remittanceInfo":"Initial funding"}'

# a creditor account held by this bank (gets credited when the payment is booked)
curl -X POST http://localhost:4150/api/banking/persons -H 'Content-Type: application/json' -d '{"name":"Bob","country":"DE"}'
curl -X POST http://localhost:4150/api/banking/accounts -H 'Content-Type: application/json' -d '{"personId":2,"name":"Bob Konto"}'
```

More helpers:

| Need | Call |
| --- | --- |
| Demo bank, two people, funded accounts | `POST /api/banking/seed/demo` |
| Give a partner access to another account | `POST /api/banking/partners/:partnerId/accounts/:accountId` |
| See an account's bookings / a statement | `GET /api/banking/accounts/:id/bookings`, `GET /api/banking/accounts/:id/statement` |
| Serve fixed content for a BTD service | `POST /api/download-data` with `{"serviceName":"EOP","msgName":"camt.053","content":"<xml…/>","contentType":"text"}` (`"base64"` for binary) |

A payment's debtor must be an account the partner may use, otherwise the upload is rejected (see section 10).

---

## 8. What the server checks (the rules your client must follow)

These are the rules a real bank enforces. A client that breaks them fails here the same way it would fail at the bank.

### 8.1 Transport
- `POST /ebics`, XML body. The server **always answers HTTP 200** with XML; errors are inside the XML.
- Every request is validated against the **H005 XSD**; a violation gives `091010 EBICS_INVALID_XML` with the validator's
  message in `ReportText`. The first thing to read when you get `091010`.
- Root elements: `ebicsHEVRequest` (HEV), `ebicsUnsecuredRequest` (INI, HIA), `ebicsNoPubKeyDigestsRequest` (HPB),
  `ebicsRequest` (everything else).
- `HostID` must match (`091011` otherwise). Unknown subscriber `091003`; wrong subscriber state `091004`.

### 8.2 Authentication signature (X002)
Every `ebicsRequest` (and HPB) carries an `AuthSignature` over the elements marked `authenticate="true"`, signed with the
subscriber's **X002 key**. A bad signature gives `061001 EBICS_AUTHENTICATION_FAILED`.

### 8.3 Replay protection
Each request has a `Nonce` and a `Timestamp`. The timestamp must be within **6 hours** of the server clock, and a nonce can
only be used once (`091103 EBICS_TX_MESSAGE_REPLAY`). Generate a fresh random nonce per request.

### 8.4 Encryption (E002)
Order data is zlib-compressed, padded (ANSI X9.23), encrypted with **AES-128-CBC and a zero IV** under a random
transaction key, and the key is wrapped with the **bank's E002 public key (RSA, PKCS#1 v1.5)**. The same transaction key
encrypts the `SignatureData`. Segment size limit is 1 MB per segment (`091009`).

### 8.5 Upload signature (A006), every BTU, T and TS
In the BTU initialisation the body must contain, in this order: `DataEncryptionInfo`, `SignatureData`, `DataDigest`.

| Element | Content |
| --- | --- |
| `SignatureData` | base64( AES-128-CBC( zlib( `UserSignatureData` XML ) ) ) under the transaction key. The XML holds one `OrderSignatureData` with `SignatureVersion=A006`, `SignatureValue`, `PartnerID`, `UserID`. |
| `DataDigest` | base64( SHA-256( order data **with CR, LF and 0x1A bytes removed** ) ), attribute `SignatureVersion="A006"` |
| `SignatureValue` | RSASSA-PSS (SHA-256, MGF1-SHA-256, salt length 32) over that same 32-byte hash, with the subscriber's A006 key |

The server checks all of it when the last segment arrives. A failure ends the transaction, nothing is stored or booked:

| Problem | Code | Class |
| --- | --- | --- |
| `SignatureData` cannot be decrypted/parsed | `091111` | business |
| Signature names another **PartnerID** than the request | `091120` | technical |
| Signature names another **UserID**, or the subscriber has no A006 key | `091304` | business |
| Wrong signature version, `DataDigest` is not the hash of the delivered data, or the signature does not verify | `091301` | business |

### 8.6 `SignatureFlag` (inside `BTUOrderParams`, after `Service`)
- **Absent** → the signature is only a transport signature. The payment is **held** for approval outside EBICS (T and TS).
- **Present**, TS subscriber → bank-technical signature, the payment is **booked** at once.
- **Present**, T subscriber → refused with `090003` (a T contract has no right to sign bank-technically).

### 8.7 Order data validation (pain.001)
The file is parsed on upload. A malformed IBAN or BIC → `090004` (set `EBICS_STRICT_VALIDATION=false` to relax). A debtor
account that is unknown, or not accessible for the partner → `091302`. These are returned in the **upload's last
transfer response**.

---

## 9. Return codes and how they reach tresorlik

Every EBICS response carries two codes:

| Where | Meaning | Examples |
| --- | --- | --- |
| `header/mutable/ReturnCode` | **Technical** result of the message | `000000`, `061001`, `091010`, `091011`, `091103` |
| `body/ReturnCode` | **Business** result of the order | `000000`, `090003`, `090004`, `091301`, `091302` |

Per EBICS 3.0 Annex 1, a business error leaves the technical code at `000000` and puts the code in the body. tresorlik
reads both, so a failed call comes back as HTTP **502** with the code in `detail`, for example
`business return code 091302 EBICS_ACCOUNT_AUTHORISATION_FAILED (...)` or
`technical return code 091010 EBICS_INVALID_XML (Element ...)`.

Rule of thumb when a call fails:
1. `technical return code ...` → the **message** was wrong (schema, signature, replay, subscriber state). Fix the client.
2. `business return code ...` → the message was fine, the **order** was refused (account, signature, format). Fix the data.

---

## 10. Failure scenarios you can trigger on purpose

| Scenario | How | Server answer | tresorlik result |
| --- | --- | --- | --- |
| HPB before activation | Skip step 7, call `activation/check` | `091004` | `200`, state stays `AWAITING_BANK_ACTIVATION` |
| Unknown subscriber | Use a `user_id` not created on the server | `091003` | `502` on INI |
| Wrong Host ID | Connection with another `host_id` | `091011` | `502` |
| INI/HIA twice | Replay on the same subscriber | `091004` | `502`, connection `FAILED` |
| Unknown debtor account | `debtor_iban` that the partner does not own | `091302` (business) | `502`, payment `FAILED` |
| Malformed IBAN or BIC in the file | Bypass tresorlik's own validation | `090004` (business) | `502`, payment `FAILED` |
| T with `SignatureFlag` | Force the flag on a T connection | `090003` (business) | `502`, payment `FAILED` |
| Bad signature / changed order | Corrupt `SignatureValue` or the data after signing | `091301` (business) | `502`, payment `FAILED` |
| Replay | Resend an identical request (same Nonce) | `091103` | `502` |
| Empty statements | Subscriber with no bookings in range / no data | no data | `204` |
| Subscriber suspended | `POST /api/subscribers/:p/:u/suspend` | `091004` | `502` |

---

## 11. Admin API reference

Base `http://localhost:4150/api`, JSON in and out.

**Subscribers**

| Method + path | Purpose |
| --- | --- |
| `POST /subscribers` | Create `{partnerId, userId, ebicsType?}` (`"T"` or `"TS"`, default `"TS"`). `409` if it exists. |
| `GET /subscribers`, `GET /subscribers/:p/:u` | List / read (state, type, certificates) |
| `POST /subscribers/:p/:u/activate` | `INITIALIZED` → `READY`. `400` before both INI and HIA. Creates the demo account. |
| `POST /subscribers/:p/:u/suspend`, `/reactivate` | Block / unblock the subscriber |
| `DELETE /subscribers/:p/:u` | Remove |

**T payments**: `GET /payments[?status=PENDING|CONFIRMED|REJECTED]`, `GET /payments/:id`, `POST /payments/:id/confirm`,
`POST /payments/:id/reject` (`409` if already decided).

**Bank and host**: `GET /host` (Host ID and bank certificates), `POST /host {hostId}` (new host and new bank keys),
`GET/POST /banking/bank` (`{blz, name, bic}`), `GET /stats`.

**Banking data**: persons `GET/POST /banking/persons`, `GET/PATCH/DELETE /banking/persons/:id`; accounts
`GET/POST /banking/accounts`, `GET/PATCH/DELETE /banking/accounts/:id`; partner access
`GET /banking/partners/:partnerId/accounts`, `POST|DELETE /banking/partners/:partnerId/accounts/:accountId`; bookings
`GET/POST /banking/accounts/:id/bookings`, `DELETE .../bookings/:bookingId`; `GET /banking/accounts/:id/statement`;
`POST /banking/seed/demo`.

**Downloads and uploads**: `POST/GET /download-data` (serve fixed BTD content), `GET /uploaded-orders`,
`GET /uploaded-orders/:id` (what tresorlik uploaded, decrypted).

**Logs**: `GET /activity`, `GET /protocol-log?limit=&offset=`, `GET /protocol-log/:id`,
`GET /protocol-log/:id/request`, `GET /protocol-log/:id/response`.

**Reset**: `POST /reset`.

---

## 12. Debugging

1. **Protocol log first.** Every EBICS exchange is stored with the full request and response XML:
   ```bash
   curl "http://localhost:4150/api/protocol-log?limit=5"          # newest exchanges (sizes only)
   curl http://localhost:4150/api/protocol-log/12/request          # what tresorlik sent
   curl http://localhost:4150/api/protocol-log/12/response         # what the server answered
   ```
   The response's `header/mutable/ReturnCode` and `body/ReturnCode` plus `ReportText` explain nearly everything.
2. **Uploaded orders.** `GET /api/uploaded-orders` shows the decrypted pain.001 the server received, which proves
   encryption and compression are right even when processing failed.
3. **Server console** prints one line per exchange and highlights money movements and failures
   (`EBICS_LOG_LEVEL=debug` for more).
4. **`091010` on a request you believe is right**: the `ReportText` contains the XSD validator message, for example
   `Element '{urn:org:ebics:H005}DataTransfer': Missing child element(s)`. Compare element order with section 8.5.
5. **`061001` authentication failed**: the `AuthSignature` does not verify against the X002 certificate sent in HIA.
   Usually a canonicalisation mistake, or keys regenerated after HIA.
6. **After `POST /api/reset` or `POST /api/host`**, the bank keys change: old connections can no longer decrypt or trust
   the server. Create new connections.

---

## 13. Integration checklist

Run these in order against a fresh server (`POST /api/reset`) and tick them off.

**Onboarding**
- [ ] T connection: create, keys (3 keys listed), INI, HIA, activate on server, `activation/check` →
      `BANK_KEYS_PENDING_VERIFICATION`, fingerprints equal the server's, `confirm` → `ACTIVE`
- [ ] TS connection: same sequence with `ebics_type: TS`
- [ ] `activation/check` before activation leaves the state unchanged and does not error
- [ ] A second connection for another user of the same partner works

**Payments**
- [ ] T: submit → `SUBMITTED`; server shows one `PENDING` payment, balance unchanged
- [ ] T: confirm → balance debited, booking appears in the statement
- [ ] T: reject → nothing booked
- [ ] TS: submit → booked immediately, no pending payment
- [ ] Unknown debtor IBAN → 502 with `091302`, payment `FAILED`
- [ ] Re-submitting a `SUBMITTED` payment returns it unchanged and sends nothing

**Statements**
- [ ] Statement for a range with bookings → camt.053 containing them
- [ ] Range with none → `204`
- [ ] Statement via `POST /api/download-data` seeded content comes back verbatim

**Robustness**
- [ ] Bad signature (tamper in a test) → `091301`, not stored
- [ ] Server down during submit → payment ends `FAILED`/unknown, no automatic retry
- [ ] 502 `detail` carries the EBICS code for both technical and business errors

---

## 14. Differences from a real bank

Know these when you read a green test result:

- **No VEU** (distributed signatures): orders needing several signers are not supported. `requestEDS` on the flag is treated
  as a plain flag, a single TS signature is always enough.
- **Only A006** signatures; **no A005**. HPD advertises A006.
- **Certificates are not validated against a CA.** Self-signed certificates are accepted for T and TS alike; real TS
  contracts often require a CA-issued certificate.
- **No pre-validation and no recovery**: HPD advertises both as unsupported.
- **TS without `SignatureFlag`** is held for approval. A real bank may instead reject it (`090003`) depending on its
  contract; the server picks "hold".
- **No duplicate-upload control** (`091122` exists but is not enforced; the Annex makes it optional).
- **Activation and T approval** are admin-API calls here; real banks do these in their own tools, often with a letter or
  email in between.
- **Return codes** follow the EBICS 3.0 Annex 1 table (technical in the header, business in the body).

For an end-to-end rehearsal before a real bank, finish with a run against the bank's own test environment: banks differ in
what their contract allows (signature classes, order types, account rules), and no simulator replaces that.
