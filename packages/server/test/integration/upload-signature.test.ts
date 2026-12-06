import { describe, it, expect, beforeEach } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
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
  type UploadSigningOptions,
} from '../helpers/test-client.js';
import { parseXml, xpathString } from '../../src/protocol/xml-parser.js';
import { extractPublicKeyFromCertBase64 } from '../../src/protocol/xml-signature.js';
import type { EbicsType } from '../../src/store/types.js';

const CONTENT = 'order data\r\nwith two lines';

function bankEncPubKey(store: ReturnType<typeof createTestApp>['store']): string {
  const cert = store.getHostConfig()!.bankKeys.encryptionCertificate.replace(/-----[^-]+-----/g, '').replace(/\s/g, '');
  return extractPublicKeyFromCertBase64(cert);
}

describe.each<EbicsType>(['TS', 'T'])('Upload signature verification (EBICS %s subscriber)', (ebicsType) => {
  let app: ReturnType<typeof createTestApp>['app'];
  let store: ReturnType<typeof createTestApp>['store'];
  let clientKeys: TestClientKeys;
  let bankCerts: BankCerts;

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
  });

  /** Runs a one-segment BTU and returns the body of the (last) Transfer response. */
  async function upload(signingKeyPem: string, options: UploadSigningOptions = {}): Promise<string> {
    const enc = encryptUploadContent(CONTENT, bankEncPubKey(store), PARTNER_ID, USER_ID, signingKeyPem, options);
    const init = await postEbics(
      app,
      buildEbicsUploadInitRequest(HOST_ID, PARTNER_ID, USER_ID, clientKeys, bankCerts, 'SCT', 'pain.001', enc),
    );
    const txId = xpathString('//ebics:TransactionID/text()', parseXml(await init.text()))!;
    const transfer = await postEbics(app, buildEbicsUploadTransferRequest(HOST_ID, clientKeys, txId, 1, true, enc.segments[0]));
    return transfer.text();
  }

  it('accepts a correctly signed upload', async () => {
    const body = await upload(clientKeys.signatureKeyPair.privateKey);
    expect(body).toContain('000000');
    expect(store.listUploadedOrders()).toHaveLength(1);
  });

  it('hashes the order data without CR, LF and 0x1A', async () => {
    // signed with different line endings than delivered: the hash is the same
    const body = await upload(clientKeys.signatureKeyPair.privateKey, { signedContent: 'order datawith two lines' });
    expect(body).toContain('000000');
    expect(store.listUploadedOrders()).toHaveLength(1);
  });

  it('rejects a signature made with another key (EBICS_SIGNATURE_VERIFICATION_FAILED)', async () => {
    const otherKey = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    }).privateKey;

    const body = await upload(otherKey);

    // Annex 1: 091301 is a business-related code, so it sits in the body and the technical code stays EBICS_OK
    const doc = parseXml(body);
    expect(xpathString('//ebics:body/ebics:ReturnCode/text()', doc)).toBe('091301');
    expect(xpathString('//ebics:header/ebics:mutable/ebics:ReturnCode/text()', doc)).toBe('000000');
    expect(store.listUploadedOrders()).toHaveLength(0);
  });

  it('rejects an order that changed after it was signed', async () => {
    const body = await upload(clientKeys.signatureKeyPair.privateKey, {
      signedContent: 'a different order',
      dataDigest: undefined,
    });

    expect(body).toContain('091301');
    expect(store.listUploadedOrders()).toHaveLength(0);
  });

  it('rejects a DataDigest that is not the hash of the order data', async () => {
    const body = await upload(clientKeys.signatureKeyPair.privateKey, {
      dataDigest: Buffer.alloc(32, 1).toString('base64'),
    });

    expect(body).toContain('091301');
    expect(store.listUploadedOrders()).toHaveLength(0);
  });

  it('rejects a signature that names another signer (EBICS_SIGNER_UNKNOWN)', async () => {
    const body = await upload(clientKeys.signatureKeyPair.privateKey, { signerUserId: 'SOMEONE-ELSE' });

    expect(body).toContain('091304');
    expect(store.listUploadedOrders()).toHaveLength(0);
  });

  it('rejects a signature that names another partner (EBICS_PARTNER_ID_MISMATCH, a technical code)', async () => {
    const doc = parseXml(await upload(clientKeys.signatureKeyPair.privateKey, { signerPartnerId: 'OTHER-PARTNER' }));

    expect(xpathString('//ebics:header/ebics:mutable/ebics:ReturnCode/text()', doc)).toBe('091120');
    expect(store.listUploadedOrders()).toHaveLength(0);
  });

  it('ends the transaction on failure: no pending payment, no stored order', async () => {
    await upload(generateTestClientKeys().signatureKeyPair.privateKey);

    expect(store.listUploadedOrders()).toHaveLength(0);
    expect(store.listPendingPayments('PENDING')).toHaveLength(0);
  });
});
