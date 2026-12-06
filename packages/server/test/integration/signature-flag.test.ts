import { describe, it, expect, beforeEach } from 'vitest';
import { createTestApp, postEbics, HOST_ID, PARTNER_ID, USER_ID } from '../helpers/test-server.js';
import {
  generateTestClientKeys,
  buildIniRequest,
  buildHiaRequest,
  buildHpbRequest,
  buildEbicsUploadInitRequest,
  buildEbicsUploadTransferRequest,
  encryptUploadContent,
  type BankCerts,
  type TestClientKeys,
} from '../helpers/test-client.js';
import { parseXml, xpathString } from '../../src/protocol/xml-parser.js';
import { extractPublicKeyFromCertBase64 } from '../../src/protocol/xml-signature.js';
import type { EbicsType } from '../../src/store/types.js';

const FOREIGN_IBAN = 'GB82WEST12345698765432';

function pain001(debtorIban: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.09">
  <CstmrCdtTrfInitn>
    <GrpHdr><MsgId>MSG-F</MsgId><CreDtTm>2025-06-01T10:00:00</CreDtTm><NbOfTxs>1</NbOfTxs><CtrlSum>10.00</CtrlSum></GrpHdr>
    <PmtInf>
      <PmtInfId>PMT-F</PmtInfId><PmtMtd>TRF</PmtMtd><NbOfTxs>1</NbOfTxs><CtrlSum>10.00</CtrlSum>
      <DbtrAcct><Id><IBAN>${debtorIban}</IBAN></Id></DbtrAcct>
      <CdtTrfTxInf>
        <PmtId><EndToEndId>E2E-F-001</EndToEndId></PmtId>
        <Amt><InstdAmt Ccy="EUR">10.00</InstdAmt></Amt>
        <Cdtr><Nm>Carol</Nm></Cdtr>
        <CdtrAcct><Id><IBAN>${FOREIGN_IBAN}</IBAN></Id></CdtrAcct>
        <RmtInf><Ustrd>Invoice</Ustrd></RmtInf>
      </CdtTrfTxInf>
    </PmtInf>
  </CstmrCdtTrfInitn>
</Document>`;
}

describe.each<EbicsType>(['TS', 'T'])('SignatureFlag (EBICS %s subscriber)', (ebicsType) => {
  let app: ReturnType<typeof createTestApp>['app'];
  let store: ReturnType<typeof createTestApp>['store'];
  let clientKeys: TestClientKeys;
  let bankCerts: BankCerts;
  let aliceIban: string;
  let aliceBalance: number;

  beforeEach(async () => {
    const test = createTestApp();
    app = test.app;
    store = test.store;
    clientKeys = generateTestClientKeys();

    store.createSubscriber(PARTNER_ID, USER_ID, ebicsType);
    await postEbics(app, buildIniRequest(HOST_ID, PARTNER_ID, USER_ID, clientKeys));
    await postEbics(app, buildHiaRequest(HOST_ID, PARTNER_ID, USER_ID, clientKeys));
    await app.request(`/api/subscribers/${PARTNER_ID}/${USER_ID}/activate`, { method: 'POST' });
    await postEbics(app, buildHpbRequest(HOST_ID, PARTNER_ID, USER_ID, clientKeys));
    const host = store.getHostConfig()!;
    bankCerts = { authCertPem: host.bankKeys.authenticationCertificate, encCertPem: host.bankKeys.encryptionCertificate };

    const alice = store.listAccountsForPartner(PARTNER_ID)[0];
    aliceIban = alice.iban;
    store.createBooking({ accountId: alice.id, amountCents: 1000000, currency: 'EUR', valueDate: '2025-01-01', bookingDate: '2025-01-01', transactionCode: 'NTRF' });
    aliceBalance = store.getAccount(alice.id)!.currentBalanceCents;
  });

  /** One-segment pain.001 BTU; returns the body of the last Transfer response. */
  async function uploadPayment(signatureFlag: boolean): Promise<string> {
    const enc = encryptUploadContent(
      pain001(aliceIban),
      extractPublicKeyFromCertBase64(store.getHostConfig()!.bankKeys.encryptionCertificate.replace(/-----[^-]+-----/g, '').replace(/\s/g, '')),
      PARTNER_ID,
      USER_ID,
      clientKeys.signatureKeyPair.privateKey,
    );
    const init = await postEbics(
      app,
      buildEbicsUploadInitRequest(HOST_ID, PARTNER_ID, USER_ID, clientKeys, bankCerts, 'SCT', 'pain.001', enc, signatureFlag),
    );
    const txId = xpathString('//ebics:TransactionID/text()', parseXml(await init.text()))!;
    return (await postEbics(app, buildEbicsUploadTransferRequest(HOST_ID, clientKeys, txId, 1, true, enc.segments[0]))).text();
  }

  const balance = () => store.getAccount(store.listAccountsForPartner(PARTNER_ID)[0].id)!.currentBalanceCents;

  it('holds the payment for authorisation outside EBICS when there is no SignatureFlag', async () => {
    const body = await uploadPayment(false);

    expect(xpathString('//ebics:body/ebics:ReturnCode/text()', parseXml(body))).toBe('000000');
    expect(store.listPendingPayments('PENDING')).toHaveLength(1);
    expect(balance()).toBe(aliceBalance);
  });

  if (ebicsType === 'TS') {
    it('books the payment at once when the SignatureFlag announces a bank-technical signature', async () => {
      const body = await uploadPayment(true);

      expect(xpathString('//ebics:body/ebics:ReturnCode/text()', parseXml(body))).toBe('000000');
      expect(store.listPendingPayments('PENDING')).toHaveLength(0);
      expect(balance()).toBe(aliceBalance - 1000);
    });
  } else {
    it('refuses a SignatureFlag: a T contract has no bank-technical signing right (090003, business code)', async () => {
      const doc = parseXml(await uploadPayment(true));

      // Annex 1: 090003 is a business-related code, so the technical code stays EBICS_OK
      expect(xpathString('//ebics:header/ebics:mutable/ebics:ReturnCode/text()', doc)).toBe('000000');
      expect(xpathString('//ebics:body/ebics:ReturnCode/text()', doc)).toBe('090003');
      expect(store.listUploadedOrders()).toHaveLength(0);
      expect(store.listPendingPayments('PENDING')).toHaveLength(0);
      expect(balance()).toBe(aliceBalance);
    });
  }
});
