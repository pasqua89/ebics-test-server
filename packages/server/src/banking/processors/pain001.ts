import type { AppStore, PaymentInstruction } from '../../store/types.js';
import { parseXml, xpathSelect, xpathString } from '../../protocol/xml-parser.js';
import { logMoney, logError } from '../../logger.js';
import { validateOrderData, validateOrderingAccount } from '../validation.js';

/** Validate and book a pain.001 immediately (EBICS TS: the electronic signature is the approval). */
export function processPain001(rawContent: string, store: AppStore, partnerId: string): void {
  bookPayments(parsePain001(rawContent, store, partnerId), store);
}

/**
 * Validate a pain.001 and extract its credit transfers without booking anything.
 * Throws the same OrderDataError / OrderAuthError as an immediate booking would.
 */
export function parsePain001(rawContent: string, store: AppStore, partnerId: string): PaymentInstruction[] {
  const doc = parseXml(rawContent);
  validateOrderData(doc as unknown as Node);

  const pmtInfs = xpathSelect('//pain:PmtInf', doc, {
    pain: 'urn:iso:std:iso:20022:tech:xsd:pain.001.001.09',
  });

  if (!Array.isArray(pmtInfs) || pmtInfs.length === 0) {
    const pmtInfsV3 = xpathSelect('//pain:PmtInf', doc, {
      pain: 'urn:iso:std:iso:20022:tech:xsd:pain.001.001.03',
    });
    if (Array.isArray(pmtInfsV3) && pmtInfsV3.length > 0) {
      return collectInstructions(pmtInfsV3 as Node[], store, partnerId, 'urn:iso:std:iso:20022:tech:xsd:pain.001.001.03');
    }
    return [];
  }

  return collectInstructions(pmtInfs as Node[], store, partnerId, 'urn:iso:std:iso:20022:tech:xsd:pain.001.001.09');
}

/** Book previously parsed credit transfers (debit the debtor, credit the creditor when held here). */
export function bookPayments(instructions: PaymentInstruction[], store: AppStore): void {
  for (const instruction of instructions) {
    try {
      bookInstruction(instruction, store);
    } catch (err) {
      // skip individual failed transactions, but make the failure visible
      logError('pain.001 transaction', err);
    }
  }
}

function collectInstructions(pmtInfs: Node[], store: AppStore, partnerId: string, ns: string): PaymentInstruction[] {
  const instructions: PaymentInstruction[] = [];
  for (const pmtInf of pmtInfs) {
    // The debtor is the ordering party for a credit transfer — it must be an
    // account held here that the uploading partner may draw on.
    const debtorIban = extractText(pmtInf, 'pain:DbtrAcct/pain:Id/pain:IBAN', ns);
    validateOrderingAccount(store, partnerId, debtorIban, 'debtor');

    const txInfs = xpathSelect('pain:CdtTrfTxInf', pmtInf as any, { pain: ns });
    if (!Array.isArray(txInfs)) continue;

    for (const txInf of txInfs) {
      const instruction = readInstruction(txInf as Node, debtorIban, ns);
      if (instruction) instructions.push(instruction);
    }
  }
  return instructions;
}

function readInstruction(txInf: Node, debtorIban: string | undefined, ns: string): PaymentInstruction | undefined {
  const amountStr = extractText(txInf, 'pain:Amt/pain:InstdAmt', ns);
  if (!amountStr) return undefined;

  const amountCents = Math.round(parseFloat(amountStr) * 100);
  if (isNaN(amountCents) || amountCents <= 0) return undefined;

  return {
    debtorIban,
    creditorName: extractText(txInf, 'pain:Cdtr/pain:Nm', ns),
    creditorIban: extractText(txInf, 'pain:CdtrAcct/pain:Id/pain:IBAN', ns),
    creditorBic: extractText(txInf, 'pain:CdtrAgt/pain:FinInstnId/pain:BICFI', ns),
    amountCents,
    endToEndId: extractText(txInf, 'pain:PmtId/pain:EndToEndId', ns),
    remittanceInfo: extractText(txInf, 'pain:RmtInf/pain:Ustrd', ns),
  };
}

function bookInstruction(instruction: PaymentInstruction, store: AppStore): void {
  const { debtorIban, creditorName, creditorIban, creditorBic, amountCents, endToEndId, remittanceInfo } = instruction;
  const debtorAccount = debtorIban ? store.getAccountByIban(debtorIban) : undefined;
  const today = new Date().toISOString().slice(0, 10);

  const debtorName = debtorAccount ? store.getPerson(debtorAccount.personId)?.name : undefined;

  if (debtorAccount) {
    store.createBooking({
      accountId: debtorAccount.id,
      amountCents: -amountCents,
      currency: debtorAccount.currency,
      valueDate: today,
      bookingDate: today,
      counterpartyName: creditorName,
      counterpartyIban: creditorIban,
      counterpartyBic: creditorBic,
      remittanceInfo,
      endToEndId,
      transactionCode: 'NTRF',
    });
  }

  const creditorAccount = creditorIban ? store.getAccountByIban(creditorIban) : undefined;
  if (creditorAccount) {
    store.createBooking({
      accountId: creditorAccount.id,
      amountCents: amountCents,
      currency: creditorAccount.currency,
      valueDate: today,
      bookingDate: today,
      counterpartyName: debtorName,
      counterpartyIban: debtorIban,
      remittanceInfo,
      endToEndId,
      transactionCode: 'NTRF',
    });
  }

  const currency = debtorAccount?.currency ?? creditorAccount?.currency ?? 'EUR';
  logMoney({
    amountCents,
    currency,
    from: debtorName ?? debtorIban,
    to: creditorName,
    toIban: creditorIban,
    remittance: remittanceInfo,
    internal: Boolean(debtorAccount || creditorAccount),
  });
}

function extractText(node: Node, xpath: string, ns: string): string | undefined {
  const result = xpathSelect(xpath + '/text()', node as any, { pain: ns });
  if (Array.isArray(result) && result.length > 0) {
    return (result[0] as any).nodeValue ?? undefined;
  }
  return undefined;
}
