import { describe, it, expect, beforeEach } from 'vitest';
import { createTestApp, postEbics, HOST_ID, PARTNER_ID, USER_ID } from '../helpers/test-server.js';
import {
  generateTestClientKeys,
  buildIniRequest,
  buildHiaRequest,
  buildHpbRequest,
  buildEbicsDownloadInitRequest,
  buildEbicsUploadInitRequest,
  buildEbicsUploadTransferRequest,
  buildEbicsReceiptRequest,
  decryptDownloadResponse,
  encryptUploadContent,
  type BankCerts,
  type TestClientKeys,
} from '../helpers/test-client.js';
import { parseXml, xpathString } from '../../src/protocol/xml-parser.js';
import { calculateIban } from '../../src/banking/iban.js';
import { extractPublicKeyFromCertBase64 } from '../../src/protocol/xml-signature.js';
import { SubscriberState } from '../../src/store/types.js';
import type { SqliteStore } from '../../src/store/sqlite-store.js';

function bankCertsOf(store: SqliteStore): BankCerts {
  const hostConfig = store.getHostConfig()!;
  return {
    authCertPem: hostConfig.bankKeys.authenticationCertificate,
    encCertPem: hostConfig.bankKeys.encryptionCertificate,
  };
}

function bankEncPubKey(store: SqliteStore): string {
  const certB64 = store.getHostConfig()!.bankKeys.encryptionCertificate
    .replace(/-----BEGIN CERTIFICATE-----/g, '')
    .replace(/-----END CERTIFICATE-----/g, '')
    .replace(/\s/g, '');
  return extractPublicKeyFromCertBase64(certB64);
}

function pain001(debtorIban: string, creditorIban: string, amount: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.09">
  <CstmrCdtTrfInitn>
    <GrpHdr><MsgId>MSG-T</MsgId><CreDtTm>2025-06-01T10:00:00</CreDtTm><NbOfTxs>1</NbOfTxs><CtrlSum>${amount}</CtrlSum></GrpHdr>
    <PmtInf>
      <PmtInfId>PMT-T</PmtInfId><PmtMtd>TRF</PmtMtd><NbOfTxs>1</NbOfTxs><CtrlSum>${amount}</CtrlSum>
      <DbtrAcct><Id><IBAN>${debtorIban}</IBAN></Id></DbtrAcct>
      <CdtTrfTxInf>
        <PmtId><EndToEndId>E2E-T-001</EndToEndId></PmtId>
        <Amt><InstdAmt Ccy="EUR">${amount}</InstdAmt></Amt>
        <Cdtr><Nm>Bob</Nm></Cdtr>
        <CdtrAcct><Id><IBAN>${creditorIban}</IBAN></Id></CdtrAcct>
        <RmtInf><Ustrd>Invoice 42</Ustrd></RmtInf>
      </CdtTrfTxInf>
    </PmtInf>
  </CstmrCdtTrfInitn>
</Document>`;
}

describe('EBICS T subscribers', () => {
  let app: ReturnType<typeof createTestApp>['app'];
  let store: ReturnType<typeof createTestApp>['store'];
  let clientKeys: TestClientKeys;

  beforeEach(() => {
    const test = createTestApp();
    app = test.app;
    store = test.store;
    clientKeys = generateTestClientKeys();
  });

  async function activate() {
    return app.request(`/api/subscribers/${PARTNER_ID}/${USER_ID}/activate`, { method: 'POST' });
  }

  describe('onboarding', () => {
    it('defaults to TS and accepts an explicit type through the admin API', async () => {
      const ts = await app.request('/api/subscribers', {
        method: 'POST',
        body: JSON.stringify({ partnerId: 'P-TS', userId: 'U1' }),
      });
      expect((await ts.json()).ebicsType).toBe('TS');

      const t = await app.request('/api/subscribers', {
        method: 'POST',
        body: JSON.stringify({ partnerId: 'P-T', userId: 'U1', ebicsType: 'T' }),
      });
      expect(t.status).toBe(201);
      expect((await t.json()).ebicsType).toBe('T');

      const bad = await app.request('/api/subscribers', {
        method: 'POST',
        body: JSON.stringify({ partnerId: 'P-X', userId: 'U1', ebicsType: 'TX' }),
      });
      expect(bad.status).toBe(400);
    });

    it('is initialized by INI and HIA like TS, then activates and serves HPB', async () => {
      store.createSubscriber(PARTNER_ID, USER_ID, 'T');

      const ini = await postEbics(app, buildIniRequest(HOST_ID, PARTNER_ID, USER_ID, clientKeys));
      expect(await ini.text()).toContain('000000');
      expect(store.getSubscriber(PARTNER_ID, USER_ID)!.state).toBe(SubscriberState.PARTIALLY_INITIALIZED_INI);

      const hia = await postEbics(app, buildHiaRequest(HOST_ID, PARTNER_ID, USER_ID, clientKeys));
      expect(await hia.text()).toContain('000000');
      expect(store.getSubscriber(PARTNER_ID, USER_ID)!.state).toBe(SubscriberState.INITIALIZED);

      expect((await activate()).status).toBe(200);

      const hpb = await postEbics(app, buildHpbRequest(HOST_ID, PARTNER_ID, USER_ID, clientKeys));
      expect(await hpb.text()).toContain('000000');
    });

    it('cannot be activated by HIA alone: the A006 transport-signature key is still missing', async () => {
      store.createSubscriber(PARTNER_ID, USER_ID, 'T');

      await postEbics(app, buildHiaRequest(HOST_ID, PARTNER_ID, USER_ID, clientKeys));
      expect(store.getSubscriber(PARTNER_ID, USER_ID)!.state).toBe(SubscriberState.PARTIALLY_INITIALIZED_HIA);
      expect((await activate()).status).toBe(400);
    });

    it('keeps TS requiring INI and HIA (HIA alone cannot be activated)', async () => {
      store.createSubscriber(PARTNER_ID, USER_ID, 'TS');

      await postEbics(app, buildHiaRequest(HOST_ID, PARTNER_ID, USER_ID, clientKeys));
      expect(store.getSubscriber(PARTNER_ID, USER_ID)!.state).toBe(SubscriberState.PARTIALLY_INITIALIZED_HIA);
      expect((await activate()).status).toBe(400);
    });
  });

  describe('HPD', () => {
    async function hpdFor(ebicsType: 'T' | 'TS'): Promise<string> {
      store.createSubscriber(PARTNER_ID, USER_ID, ebicsType);
      await postEbics(app, buildIniRequest(HOST_ID, PARTNER_ID, USER_ID, clientKeys));
      await postEbics(app, buildHiaRequest(HOST_ID, PARTNER_ID, USER_ID, clientKeys));
      await activate();
      await postEbics(app, buildHpbRequest(HOST_ID, PARTNER_ID, USER_ID, clientKeys));

      const res = await postEbics(
        app,
        buildEbicsDownloadInitRequest(HOST_ID, PARTNER_ID, USER_ID, clientKeys, bankCertsOf(store), 'HPD'),
      );
      return decryptDownloadResponse(await res.text(), clientKeys.encKeyPair.privateKey).orderData;
    }

    it('advertises X002, E002 and A006 to a T subscriber (its uploads carry a transport signature)', async () => {
      const orderData = await hpdFor('T');
      expect(orderData).toContain('X002');
      expect(orderData).toContain('E002');
      expect(orderData).toContain('A006');
    });

    it('advertises A006 to a TS subscriber', async () => {
      expect(await hpdFor('TS')).toContain('A006');
    });
  });

  describe('payment approval', () => {
    let aliceIban: string;
    let aliceId: number;
    let bobIban: string;
    let bobId: number;

    async function setupReadyT() {
      store.createSubscriber(PARTNER_ID, USER_ID, 'T');
      await postEbics(app, buildIniRequest(HOST_ID, PARTNER_ID, USER_ID, clientKeys));
      await postEbics(app, buildHiaRequest(HOST_ID, PARTNER_ID, USER_ID, clientKeys));
      await activate();
      await postEbics(app, buildHpbRequest(HOST_ID, PARTNER_ID, USER_ID, clientKeys));

      const alice = store.listAccountsForPartner(PARTNER_ID)[0];
      aliceIban = alice.iban;
      aliceId = alice.id;
      store.createBooking({ accountId: aliceId, amountCents: 1000000, currency: 'EUR', valueDate: '2025-01-01', bookingDate: '2025-01-01', transactionCode: 'NTRF' });

      const bob = store.createPerson({ name: 'Bob', country: 'DE' });
      const bobAccNum = store.getNextAccountSequence().toString().padStart(10, '0');
      bobIban = calculateIban('10020030', bobAccNum);
      bobId = store.createAccount({ personId: bob.id, iban: bobIban, accountNumber: bobAccNum, currency: 'EUR', name: 'Bob Konto' }).id;
    }

    async function uploadPain001(amount: string): Promise<string> {
      const enc = encryptUploadContent(pain001(aliceIban, bobIban, amount), bankEncPubKey(store), PARTNER_ID, USER_ID, clientKeys.signatureKeyPair.privateKey);
      const initRes = await postEbics(
        app,
        buildEbicsUploadInitRequest(HOST_ID, PARTNER_ID, USER_ID, clientKeys, bankCertsOf(store), 'SCT', 'pain.001', enc),
      );
      const txId = xpathString('//ebics:TransactionID/text()', parseXml(await initRes.text()))!;
      const transfer = await postEbics(app, buildEbicsUploadTransferRequest(HOST_ID, clientKeys, txId, 1, true, enc.segments[0]));
      const body = await transfer.text();
      await postEbics(app, buildEbicsReceiptRequest(HOST_ID, clientKeys, txId));
      return body;
    }

    beforeEach(setupReadyT);

    it('holds an uploaded payment as pending without moving money', async () => {
      expect(await uploadPain001('500.00')).toContain('000000');

      const pending = store.listPendingPayments('PENDING');
      expect(pending).toHaveLength(1);
      expect(pending[0].totalCents).toBe(50000);
      expect(pending[0].instructions[0]).toMatchObject({ debtorIban: aliceIban, creditorIban: bobIban, amountCents: 50000, endToEndId: 'E2E-T-001' });

      expect(store.getAccount(aliceId)!.currentBalanceCents).toBe(1000000);
      expect(store.getAccount(bobId)!.currentBalanceCents).toBe(0);

      const listed = await (await app.request('/api/payments?status=PENDING')).json();
      expect(listed).toHaveLength(1);
    });

    it('books the payment once it is confirmed, and only once', async () => {
      await uploadPain001('500.00');
      const id = store.listPendingPayments()[0].id;

      const confirm = await app.request(`/api/payments/${id}/confirm`, { method: 'POST' });
      expect(confirm.status).toBe(200);
      expect((await confirm.json()).status).toBe('CONFIRMED');

      expect(store.getAccount(aliceId)!.currentBalanceCents).toBe(1000000 - 50000);
      expect(store.getAccount(bobId)!.currentBalanceCents).toBe(50000);

      const again = await app.request(`/api/payments/${id}/confirm`, { method: 'POST' });
      expect(again.status).toBe(409);
      expect(store.getAccount(aliceId)!.currentBalanceCents).toBe(1000000 - 50000);
    });

    it('books nothing when the payment is rejected', async () => {
      await uploadPain001('500.00');
      const id = store.listPendingPayments()[0].id;

      const reject = await app.request(`/api/payments/${id}/reject`, { method: 'POST' });
      expect((await reject.json()).status).toBe('REJECTED');
      expect(store.getAccount(aliceId)!.currentBalanceCents).toBe(1000000);

      expect((await app.request(`/api/payments/${id}/confirm`, { method: 'POST' })).status).toBe(409);
      expect((await app.request('/api/payments/9999/confirm', { method: 'POST' })).status).toBe(404);
    });

    it('still bounces an invalid file at upload time instead of queueing it', async () => {
      const foreign = calculateIban('10020030', '9999999999');
      const enc = encryptUploadContent(pain001(foreign, bobIban, '10.00'), bankEncPubKey(store), PARTNER_ID, USER_ID, clientKeys.signatureKeyPair.privateKey);
      const initRes = await postEbics(
        app,
        buildEbicsUploadInitRequest(HOST_ID, PARTNER_ID, USER_ID, clientKeys, bankCertsOf(store), 'SCT', 'pain.001', enc),
      );
      const txId = xpathString('//ebics:TransactionID/text()', parseXml(await initRes.text()))!;
      const transfer = await postEbics(app, buildEbicsUploadTransferRequest(HOST_ID, clientKeys, txId, 1, true, enc.segments[0]));

      expect(await transfer.text()).toContain('091302');
      expect(store.listPendingPayments()).toHaveLength(0);
    });
  });
});
