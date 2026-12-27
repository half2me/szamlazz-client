import { create, convert } from 'xmlbuilder2'
import type {
  InvoiceOptions,
  InvoiceQuery,
  LineItem,
  QueriedInvoice,
  QueryOptions,
  ReverseInvoiceOptions,
  CorrectionInvoiceOptions,
  KeyAuth,
  CredentialAuth,
  InvoiceItemResponse,
  Receipt,
  ReceiptEmail,
  ReceiptLineItem,
  ReceiptOptions,
  ReceiptQuery,
  ReceiptQueryOptions,
  ReverseReceiptOptions,
} from './types.js'
import { isSzamlazzError, parseError, SzamlazzErrorCategory, SzamlazzErrorCode } from './errors.js'
import { decodeAccountUrl } from './account-url.js'
import { decodeQueriedInvoice } from './query.js'
import { assertReceiptSent, decodeReceipt } from './receipt.js'
import { textOf } from './xml.js'

const toDateStr = (date: Date) => date.toLocaleDateString('sv-SE', { timeZone: 'Europe/Budapest' })

/** Raw Számla Agent reply. Errors can arrive in the body, in the headers, or in both. */
interface AgentResponse {
  body: string
  headers: Headers
}

const INVOICE_QUERY_IDENTIFIERS = ['invoiceNumber', 'orderNumber', 'externalId'] as const
const RECEIPT_QUERY_IDENTIFIERS = ['receiptNumber', 'orderNumber', 'callId'] as const

/**
 * Rejects a lookup that names no document, or more than one.
 *
 * This has to be checked rather than left to the type, because getting it wrong
 * fails in the worst possible direction: szamlazz.hu answers a request with no
 * usable selector with a "not found"-style error, which {@link Client.findInvoice}
 * and {@link Client.findReceipt} read as "no such document". An empty or
 * ambiguous query would therefore come back as a confident `null` — and a caller
 * looking a document up to avoid issuing a duplicate would take that as
 * permission to issue one.
 *
 * @throws {TypeError} which is deliberately not a `SzamlazzError`: nothing was sent, and the caller's own code is what needs fixing.
 */
const assertOneIdentifier = (method: string, keys: readonly string[], query: Record<string, unknown>): void => {
  const named = keys.filter((key) => query[key] !== undefined && query[key] !== null)

  if (named.length !== 1) {
    throw new TypeError(
      `${method} needs exactly one of ${keys.join(', ')}, ` +
        (named.length ? `but was given ${named.join(' and ')}` : 'but was given none'),
    )
  }

  const [key] = named
  const value = query[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${method} was given an empty ${key}`)
  }
}

/** Receipt numbers are required by every receipt operation that takes one; catch an empty one before sending. */
const assertReceiptNumber = (method: string, receiptNumber: string): void => {
  if (typeof receiptNumber !== 'string' || receiptNumber.trim() === '') {
    throw new TypeError(`${method} was given an empty receipt number`)
  }
}

/** Namespace attributes for a receipt request root. Each receipt operation has its own namespace and XSD. */
const receiptNamespace = (root: string, xsd: string) => ({
  '@xmlns': `http://www.szamlazz.hu/${root}`,
  '@xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
  '@xsi:schemaLocation': `http://www.szamlazz.hu/${root} https://www.szamlazz.hu/szamla/docs/xsds/${xsd}/${root}.xsd`,
})

export class Client {
  // ECMAScript-private so the credentials never show up when a client is logged or serialized.
  readonly #key?: string
  readonly #username?: string
  readonly #password?: string

  readonly apiUrl = 'https://www.szamlazz.hu/szamla/'

  constructor(auth: KeyAuth | CredentialAuth) {
    if ('key' in auth) {
      this.#key = auth.key
    } else {
      this.#username = auth.username
      this.#password = auth.password
    }
  }

  /**
   * @throws {SzamlazzError} when szamlazz.hu reported an error code, so callers can
   *   branch on {@link SzamlazzError.code} / {@link SzamlazzError.category}.
   */
  private decodeResponse({ body, headers }: AgentResponse, preview = false): InvoiceItemResponse {
    const error = parseError(body, headers)
    if (error) throw error

    // Decode Response
    try {
      const obj: any = convert(body, { format: 'object' })

      const number = textOf(obj.xmlszamlavalasz?.szamlaszam) ?? ''
      if (!number && !preview) throw new Error('the reply names no document')

      const decoded: InvoiceItemResponse = {
        invoice: {
          number,
          ...decodeAccountUrl(textOf(obj.xmlszamlavalasz?.vevoifiokurl)),
        },
        net: Number(obj.xmlszamlavalasz?.szamlanetto),
        gross: Number(obj.xmlszamlavalasz?.szamlabrutto),
        receivables: Number(obj.xmlszamlavalasz?.kintlevoseg),
      }

      if (obj.xmlszamlavalasz?.pdf) {
        decoded.pdf = Buffer.from(obj.xmlszamlavalasz?.pdf, 'base64')
      }

      return decoded
    } catch (e) {
      throw new Error(`Could not decode the szamlazz.hu reply: ${body}`, { cause: e })
    }
  }

  private async sendRequest(type: string, content: object): Promise<AgentResponse> {
    // Build XML
    const doc = create({ encoding: 'UTF-8' }, content)
    const xml = doc.end({ prettyPrint: false })

    // Build Request
    const form = new FormData()
    form.append(type, new Blob([xml], { type: 'application/xml' }), type)

    // Send Request
    const response = await fetch(this.apiUrl, { method: 'POST', body: form })
    return { body: await response.text(), headers: response.headers }
  }

  private authAttributes() {
    return {
      szamlaagentkulcs: this.#key,
      felhasznalo: this.#username,
      jelszo: this.#password,
    }
  }

  /**
   * Credentials in the order the receipt schemas list them. Two of those schemas
   * (storno, send) are `xs:sequence`, where order matters, unlike the invoice ones.
   */
  private receiptAuth() {
    return {
      felhasznalo: this.#username,
      jelszo: this.#password,
      szamlaagentkulcs: this.#key,
    }
  }

  /** Sends a receipt request and decodes the `<xmlnyugtavalasz>` reply shared by create, storno and query. */
  private async receiptRequest(type: string, doc: object): Promise<Receipt> {
    const { body, headers } = await this.sendRequest(type, doc)
    const error = parseError(body, headers)
    if (error) throw error
    return decodeReceipt(body)
  }

  async generateInvoice(options: InvoiceOptions, items: Array<LineItem> = []): Promise<InvoiceItemResponse> {
    return this.issueInvoice(options, items)
  }

  private async issueInvoice(
    options: InvoiceOptions,
    items: Array<LineItem>,
    correctedInvoiceNumber?: string,
  ): Promise<InvoiceItemResponse> {
    const doc = {
      xmlszamla: {
        '@xmlns': 'http://www.szamlazz.hu/xmlszamla',
        '@xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
        '@xsi:schemaLocation':
          'http://www.szamlazz.hu/xmlszamla https://www.szamlazz.hu/szamla/docs/xsds/agent/xmlszamla.xsd',
        beallitasok: {
          ...this.authAttributes(),
          eszamla: options.eInvoice,
          szamlaLetoltes: options.downloadPDF ?? false,
          valaszVerzio: 2,
          szamlaKulsoAzon: options.externalId,
        },
        // The schema is an xs:sequence: szamlazz.hu refuses a field out of place with code 57.
        fejlec: {
          keltDatum: toDateStr(options.issueDate),
          teljesitesDatum: toDateStr(options.completionDate),
          fizetesiHataridoDatum: toDateStr(options.dueDate),
          fizmod: options.paymentMethod,
          penznem: options.currency,
          szamlaNyelve: options.language,
          megjegyzes: options.comment,
          rendelesSzam: options.orderNumber,
          helyesbitoszamla: correctedInvoiceNumber ? true : undefined,
          helyesbitettSzamlaszam: correctedInvoiceNumber,
          szamlaszamElotag: options.prefix,
          fizetve: options.settled,
          szamlaSablon: options.template,
          elonezetpdf: options.previewOnly,
        },
        elado: {
          bank: options.payee?.bankName,
          bankszamlaszam: options.payee?.bankAccountNumber,
          emailReplyto: options.email?.replyTo,
          emailTargy: options.email?.subject,
          emailSzoveg: options.email?.content,
        },
        vevo: {
          nev: options.customer.name,
          orszag: options.customer.country,
          irsz: options.customer.zip,
          telepules: options.customer.city,
          cim: options.customer.address,
          email: options.customer.email,
          sendEmail: options.sendEmail,
          adoszam: options.customer.taxNumber,
          azonosito: options.customer.id,
          telefonszam: options.customer.phone,
          megjegyzes: options.customer.comment,
        },
        tetelek: {
          tetel: items.map((i) => ({
            megnevezes: i.name,
            azonosito: i.id,
            mennyiseg: i.amount,
            mennyisegiEgyseg: i.amountName,
            nettoEgysegar: i.netUnitPrice,
            afakulcs: i.vatRate,
            nettoErtek: i.netAmount,
            afaErtek: i.taxAmount,
            bruttoErtek: i.grossAmount,
            megjegyzes: i.comment,
          })),
        },
      },
    }
    return this.decodeResponse(await this.sendRequest('action-xmlagentxmlfile', doc), options.previewOnly)
  }

  /**
   * Creates a correction invoice (helyesbítő számla) for an existing invoice.
   *
   * Unlike a reversal/storno, the original invoice stays valid; the original
   * and the correction invoice are valid together. The `items` must describe
   * the correction deltas — typically the original line items with negated
   * amounts, followed by the corrected line items. Partner details, payment
   * method and currency cannot be changed by a correction invoice, so it takes
   * no `customer`: the partner is the original invoice's.
   *
   * Each call produces a brand-new invoice with its own number — nothing is
   * edited in place — and that number is returned in the response.
   *
   * `invoice` must always be the ORIGINAL invoice number, even when applying
   * several corrections. A correction invoice is not itself correctable: the
   * API rejects an attempt to correct a correction (error 222, "a helyesbítő
   * számla által hivatkozott számla nem helyesbíthető"). The same original may
   * be corrected repeatedly, and the original plus all of its corrections are
   * jointly valid:
   *
   * ```ts
   * const inv = await client.generateInvoice(opts, items)          // E-001
   * const c1  = await client.correctInvoice(inv.invoice.number, opts, deltas) // → E-002, refs E-001
   * const c2  = await client.correctInvoice(inv.invoice.number, opts, more)   // → E-003, refs E-001
   * ```
   *
   * To "reverse" a corrected invoice, issue one more correction (again against
   * the original) whose deltas negate the current net state — storno via
   * {@link reverseInvoice} is not allowed once an invoice has been corrected.
   *
   * @param invoice The number of the ORIGINAL invoice being corrected — never a
   *   previous correction invoice.
   */
  async correctInvoice(
    invoice: string,
    options: CorrectionInvoiceOptions,
    items: Array<LineItem> = [],
  ): Promise<InvoiceItemResponse> {
    // szamlazz.hu requires the customer block on a correction but takes only the email from it.
    const { customerEmail, ...rest } = options
    const customer = { name: '', zip: '', city: '', address: '', email: customerEmail }
    return this.issueInvoice({ ...rest, customer }, items, invoice)
  }

  /**
   * Creates a reversal/storno invoice that fully voids an existing invoice.
   *
   * Note: an invoice that has already been corrected — and any correction
   * invoice in its chain — cannot be stornoed; szamlazz.hu rejects the request.
   * Use {@link correctInvoice} with negated deltas to undo a correction instead.
   *
   * szamlazz.hu does not check `eInvoice` against the original: it issues a paper
   * storno for an e-invoice, and the other way round, without an error. Take it from
   * {@link findInvoice} when the original's format is not known for certain.
   */
  async reverseInvoice(invoice: string, options: ReverseInvoiceOptions): Promise<InvoiceItemResponse> {
    const doc = {
      xmlszamlast: {
        '@xmlns': 'http://www.szamlazz.hu/xmlszamlast',
        '@xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
        '@xsi:schemaLocation':
          'http://www.szamlazz.hu/xmlszamlast https://www.szamlazz.hu/szamla/docs/xsds/agent/xmlszamlast.xsd',
        beallitasok: {
          ...this.authAttributes(),
          eszamla: options.eInvoice,
          szamlaLetoltes: options.downloadPDF ?? false,
          valaszVerzio: 2,
        },
        fejlec: {
          szamlaszam: invoice,
          keltDatum: toDateStr(options.issueDate),
          teljesitesDatum: toDateStr(options.completionDate),
        },
        vevo: options.customerEmail ? { email: options.customerEmail } : undefined,
      },
    }

    return this.decodeResponse(await this.sendRequest('action-szamla_agent_st', doc))
  }

  /**
   * Validates the credentials by querying an invoice number that cannot exist.
   *
   * Returns `true` when szamlazz.hu accepted the credentials (it answers with
   * {@link SzamlazzErrorCode.MissingData} because the invoice is not found) and
   * `false` when it rejected them.
   *
   * Anything else — an unpaid subscription ({@link SzamlazzErrorCode.SubscriptionProblem}),
   * maintenance, a blocked account — is thrown as a {@link SzamlazzError} rather
   * than reported as bad credentials, since those need a different response from
   * the caller.
   *
   * @throws {SzamlazzError} when the request failed for a reason unrelated to the credentials.
   */
  async testConnection(): Promise<boolean> {
    try {
      // A `null` result means szamlazz.hu looked the invoice up and did not find
      // it, which it can only do once it has accepted the credentials.
      await this.findInvoice({ invoiceNumber: 'NEMLETEZIKSOHANEMISFOG' })
      return true
    } catch (e) {
      if (isSzamlazzError(e) && e.category === SzamlazzErrorCategory.Authentication) return false
      throw e
    }
  }

  /**
   * Looks up a document szamlazz.hu has already issued.
   *
   * Identify it by its invoice number, by the `orderNumber` given to
   * {@link generateInvoice}, or by the `externalId` — the latter two only find
   * the document if they were set when it was created. Where several documents
   * share an order number, szamlazz.hu returns the most recent one.
   *
   * **Returns `null` when no such document exists** instead of throwing.
   * szamlazz.hu reports a missing document with
   * {@link SzamlazzErrorCode.MissingData}, the same code it uses for a request
   * that left out a required field, and this client is the only layer that
   * knows a lookup was what it sent — so callers would otherwise all have to
   * special-case code 7 to ask a question whose negative answer is not an
   * error. Every other failure still throws.
   *
   * The response carries no link to the document: the customer-account URL that
   * {@link generateInvoice} derives `pdfUrl` from is only handed out when the
   * document is created. Pass `{ pdf: true }` to get the PDF bytes inline instead.
   *
   * Only documents issued through szamlazz.hu itself can be retrieved this way.
   *
   * @throws {SzamlazzError} when the request failed for any reason other than the document not existing.
   * @throws {TypeError} when `query` names no document or more than one — that would otherwise
   *   come back from szamlazz.hu as code 7 and be reported as a confident "not found".
   */
  async findInvoice(query: InvoiceQuery, options: QueryOptions = {}): Promise<QueriedInvoice | null> {
    assertOneIdentifier('findInvoice', INVOICE_QUERY_IDENTIFIERS, query)

    const doc = {
      xmlszamlaxml: {
        '@xmlns': 'http://www.szamlazz.hu/xmlszamlaxml',
        '@xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
        '@xsi:schemaLocation':
          'http://www.szamlazz.hu/xmlszamlaxml https://www.szamlazz.hu/szamla/docs/xsds/agentxml/xmlszamlaxml.xsd',
        ...this.authAttributes(),
        szamlaszam: query.invoiceNumber,
        rendelesSzam: query.orderNumber,
        pdf: options.pdf ?? false,
        szamlaKulsoAzon: query.externalId,
      },
    }

    const { body, headers } = await this.sendRequest('action-szamla_agent_xml', doc)
    const error = parseError(body, headers)

    if (error) {
      if (error.code === SzamlazzErrorCode.MissingData) return null
      throw error
    }

    return decodeQueriedInvoice(body)
  }

  /**
   * Issues a receipt (nyugta).
   *
   * Set {@link ReceiptOptions.callId} to make this safe to retry: szamlazz.hu
   * refuses a second receipt with a call id it has already seen, throwing
   * {@link SzamlazzErrorCode.DuplicateReceiptCallId} (338) rather than issuing a
   * duplicate. On that error the receipt from the earlier attempt exists — fetch
   * it with `findReceipt({ callId })`.
   *
   * HUF amounts are checked strictly: see {@link ReceiptLineItem}.
   *
   * @returns the receipt as szamlazz.hu recorded it, including its number and totals,
   *   and the PDF when {@link ReceiptOptions.downloadPDF} was set.
   * @throws {SzamlazzError} when szamlazz.hu refused the receipt.
   */
  async createReceipt(options: ReceiptOptions, items: Array<ReceiptLineItem>): Promise<Receipt> {
    const doc = {
      xmlnyugtacreate: {
        ...receiptNamespace('xmlnyugtacreate', 'nyugtacreate'),
        beallitasok: {
          ...this.receiptAuth(),
          pdfLetoltes: options.downloadPDF ?? false,
        },
        fejlec: {
          hivasAzonosito: options.callId,
          elotag: options.prefix,
          fizmod: options.paymentMethod,
          penznem: options.currency,
          devizabank: options.exchangeBank,
          devizaarf: options.exchangeRate,
          megjegyzes: options.comment,
          pdfSablon: options.template,
          fokonyvVevo: options.customerLedgerId,
          rendelesSzam: options.orderNumber,
        },
        tetelek: {
          tetel: items.map((i) => ({
            megnevezes: i.name,
            azonosito: i.id,
            mennyiseg: i.amount,
            mennyisegiEgyseg: i.amountName,
            nettoEgysegar: i.netUnitPrice,
            afakulcs: i.vatRate,
            netto: i.netAmount,
            afa: i.taxAmount,
            brutto: i.grossAmount,
            fokonyv: i.ledger && { arbevetel: i.ledger.revenue, afa: i.ledger.vat },
            megjegyzes: i.comment,
            torloKod: i.dataErasureCodes,
          })),
        },
        kifizetesek: options.payments?.length
          ? {
              kifizetes: options.payments.map((p) => ({
                fizetoeszkoz: p.method,
                osszeg: p.amount,
                leiras: p.description,
              })),
            }
          : undefined,
      },
    }

    return this.receiptRequest('action-szamla_agent_nyugta_create', doc)
  }

  /**
   * Reverses (stornos) a receipt by issuing a storno receipt for it.
   *
   * @returns the new storno receipt ({@link ReceiptType.Reversal}), not the reversed one.
   * @throws {SzamlazzError} when the receipt does not exist, was already reversed, or is
   *   itself a storno receipt. szamlazz.hu reports all three as {@link SzamlazzErrorCode.MissingData}
   *   (7) and tells them apart only in the message, so a missing receipt is not
   *   {@link SzamlazzErrorCode.ReceiptNotFound} here.
   */
  async reverseReceipt(receiptNumber: string, options: ReverseReceiptOptions = {}): Promise<Receipt> {
    assertReceiptNumber('reverseReceipt', receiptNumber)

    const doc = {
      xmlnyugtast: {
        ...receiptNamespace('xmlnyugtast', 'nyugtast'),
        beallitasok: {
          ...this.receiptAuth(),
          pdfLetoltes: options.downloadPDF ?? false,
        },
        fejlec: {
          nyugtaszam: receiptNumber,
          pdfSablon: options.template,
          hivasAzonosito: options.callId,
        },
      },
    }

    return this.receiptRequest('action-szamla_agent_nyugta_storno', doc)
  }

  /**
   * Looks up an issued receipt by its number, or by the order number or call id it was created with.
   *
   * **Returns `null` when no such receipt exists** — szamlazz.hu reports that with
   * {@link SzamlazzErrorCode.ReceiptNotFound} (339) — instead of throwing, like
   * {@link findInvoice}. Every other failure still throws.
   *
   * @throws {SzamlazzError} when the request failed for any reason other than the receipt not existing.
   * @throws {TypeError} when `query` names no receipt or more than one.
   */
  async findReceipt(query: ReceiptQuery, options: ReceiptQueryOptions = {}): Promise<Receipt | null> {
    assertOneIdentifier('findReceipt', RECEIPT_QUERY_IDENTIFIERS, query)

    const doc = {
      xmlnyugtaget: {
        ...receiptNamespace('xmlnyugtaget', 'nyugtaget'),
        beallitasok: {
          ...this.receiptAuth(),
          pdfLetoltes: options.pdf ?? false,
        },
        fejlec: {
          nyugtaszam: query.receiptNumber,
          rendelesSzam: query.orderNumber,
          hivasAzonosito: query.callId,
          pdfSablon: options.template,
        },
      },
    }

    try {
      return await this.receiptRequest('action-szamla_agent_nyugta_get', doc)
    } catch (e) {
      if (isSzamlazzError(e) && e.code === SzamlazzErrorCode.ReceiptNotFound) return null
      throw e
    }
  }

  /**
   * Emails an already issued receipt.
   *
   * With no `email` details, szamlazz.hu resends the receipt's previous
   * notification — and fails with {@link SzamlazzErrorCode.MissingData} (7) if
   * there was none, which is the case for any receipt not yet emailed.
   *
   * @throws {SzamlazzError} when szamlazz.hu did not send it: {@link SzamlazzErrorCode.MissingData}
   *   (7) for an unknown receipt number — not {@link SzamlazzErrorCode.ReceiptNotFound} —
   *   and {@link SzamlazzErrorCode.EmailSendFailed} (43) when delivery failed.
   */
  async sendReceipt(receiptNumber: string, email: ReceiptEmail = {}): Promise<void> {
    assertReceiptNumber('sendReceipt', receiptNumber)

    const doc = {
      xmlnyugtasend: {
        ...receiptNamespace('xmlnyugtasend', 'nyugtasend'),
        beallitasok: this.receiptAuth(),
        fejlec: {
          nyugtaszam: receiptNumber,
        },
        emailKuldes: {
          email: email.to,
          emailReplyto: email.replyTo,
          emailTargy: email.subject,
          emailSzoveg: email.content,
        },
      },
    }

    const { body, headers } = await this.sendRequest('action-szamla_agent_nyugta_send', doc)
    const error = parseError(body, headers)
    if (error) throw error
    assertReceiptSent(body)
  }
}

export default Client
export * from './types.js'
export * from './errors.js'
