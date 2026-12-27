import { readFileSync } from 'node:fs'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { Client, InvoiceTemplate, NamedVATRate, PaymentMethod } from './index.js'
import type { InvoiceOptions, LineItem } from './types.js'

/*
 * Fast invoice tests: nothing here reaches szamlazz.hu. Everything that talks to
 * the API lives in invoice.live.test.ts.
 */

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Client (query validation)', () => {
  const client = new Client({ username: 'demo', password: 'demo' })

  // These must throw before anything is sent. szamlazz.hu answers a request with
  // no usable selector with code 7 — the same code findInvoice reads as "no such
  // document" — so an unvalidated empty or ambiguous query would come back as a
  // confident null, and a caller checking before issuing would issue a duplicate.
  it.each([
    { name: 'no identifier', query: {} },
    { name: 'two identifiers', query: { invoiceNumber: 'E-001', orderNumber: 'order-1' } },
    { name: 'an empty identifier', query: { orderNumber: '' } },
    { name: 'a whitespace-only identifier', query: { externalId: '   ' } },
  ])('should reject a lookup with $name', async ({ query }) => {
    const fetch = vi.spyOn(globalThis, 'fetch')
    await expect(client.findInvoice(query as never)).rejects.toBeInstanceOf(TypeError)
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('Client (issued document links)', () => {
  const client = new Client({ key: 'test-key' })

  const options: InvoiceOptions = {
    eInvoice: true,
    currency: 'HUF',
    sendEmail: false,
    language: 'hu',
    paymentMethod: PaymentMethod.Card,
    settled: true,
    issueDate: new Date(),
    completionDate: new Date(),
    dueDate: new Date(),
    customer: { name: 'Test', address: 'Test', city: 'Test', zip: 'TST111' },
  }
  const items: LineItem[] = [
    {
      amount: 1,
      amountName: 'db',
      grossAmount: 1000,
      netAmount: 1000,
      name: 'Widget',
      netUnitPrice: 1000,
      taxAmount: 0,
      vatRate: NamedVATRate.AAM,
    },
  ]

  // Captured from the demo account: the path-shaped account link szamlazz.hu returns today.
  const pathShaped = readFileSync(new URL('../test/fixtures/invoice/create.xml', import.meta.url), 'utf8')
  const withAccountUrl = (url: string) =>
    pathShaped.replace(/<vevoifiokurl>.*<\/vevoifiokurl>/, `<vevoifiokurl><![CDATA[${url}]]></vevoifiokurl>`)

  const issue = (body: string) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body))
    return client.generateInvoice(options, items)
  }

  it.each([
    {
      shape: 'path',
      body: pathShaped,
      accountUrl:
        'https://www.szamlazz.hu/szamla/fiok/4eq2e69qfriv2birnjrpukt7apje39ide4xa?szfejguid=i3ahj8vw7ceq3ygnx8psuxr5',
    },
    {
      shape: 'query',
      body: withAccountUrl(
        'https://www.szamlazz.hu/szamla/?page=vevoifiok&partguid=4eq2e69qfriv2birnjrpukt7apje39ide4xa&szfejguid=i3ahj8vw7ceq3ygnx8psuxr5',
      ),
      accountUrl:
        'https://www.szamlazz.hu/szamla/?page=vevoifiok&partguid=4eq2e69qfriv2birnjrpukt7apje39ide4xa&szfejguid=i3ahj8vw7ceq3ygnx8psuxr5',
    },
  ])('builds the PDF link in the query shape from a $shape-shaped account link', async ({ body, accountUrl }) => {
    const { invoice } = await issue(body)

    expect(invoice).toEqual({
      number: 'E-TST-2026-16',
      customerAccountUrl: accountUrl,
      partId: '4eq2e69qfriv2birnjrpukt7apje39ide4xa',
      szfejId: 'i3ahj8vw7ceq3ygnx8psuxr5',
      pdfUrl:
        'https://www.szamlazz.hu/szamla/?partguid=4eq2e69qfriv2birnjrpukt7apje39ide4xa&szfejguid=i3ahj8vw7ceq3ygnx8psuxr5&action=szamlapdf',
    })
  })

  // The document already exists by the time its reply is decoded, so an account
  // link in a shape nobody has seen must not turn into a thrown error.
  it('falls back to the account link when it carries no ids it can read', async () => {
    const accountUrl = 'https://www.szamlazz.hu/szamla/valami-uj/xyz'
    const { invoice } = await issue(withAccountUrl(accountUrl))

    expect(invoice).toMatchObject({
      number: 'E-TST-2026-16',
      partId: null,
      szfejId: null,
      pdfUrl: accountUrl,
      customerAccountUrl: accountUrl,
    })
  })
})

describe('Client (invoice requests and replies)', () => {
  const client = new Client({ key: 'test-key' })
  const fixture = (name: string) =>
    readFileSync(new URL(`../test/fixtures/invoice/${name}.xml`, import.meta.url), 'utf8')

  const options: InvoiceOptions = {
    eInvoice: false,
    currency: 'HUF',
    sendEmail: true,
    language: 'hu',
    paymentMethod: PaymentMethod.Card,
    issueDate: new Date(),
    completionDate: new Date(),
    dueDate: new Date(),
    customer: { name: 'Test', address: 'Test', city: 'Test', zip: 'TST111' },
  }
  const { customer: _customer, ...withoutCustomer } = options

  const answer = (body: string) => vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body))

  /** The XML of the last request. */
  const sent = async () => {
    const body = vi.mocked(fetch).mock.lastCall![1]!.body as FormData
    return (Object.values(Object.fromEntries(body))[0] as File).text()
  }

  // Replies captured from the demo account for an invoice issued in each format.
  it.each([
    { reply: 'query-paper', eInvoice: false },
    { reply: 'query-e-invoice', eInvoice: true },
  ])('reads eInvoice: $eInvoice from the $reply reply', async ({ reply, eInvoice }) => {
    answer(fixture(reply))
    expect((await client.findInvoice({ invoiceNumber: 'X' }))?.eInvoice).toBe(eInvoice)
  })

  it.each([
    { code: 0, eInvoice: false },
    { code: 2, eInvoice: true },
  ])('reads the documented format code $code as eInvoice: $eInvoice', async ({ code, eInvoice }) => {
    answer(fixture('query-paper').replace('<eszamla>1<', `<eszamla>${code}<`))
    expect((await client.findInvoice({ invoiceNumber: 'X' }))?.eInvoice).toBe(eInvoice)
  })

  it('writes the header fields in the order the schema fixes', async () => {
    answer(fixture('create'))
    await client.correctInvoice('E-1', {
      ...withoutCustomer,
      comment: 'c',
      orderNumber: 'o',
      prefix: 'P',
      settled: true,
      template: InvoiceTemplate.SzlaAlap,
      previewOnly: true,
    })

    const header = /<fejlec>(.*)<\/fejlec>/s.exec(await sent())![1]
    expect([...header.matchAll(/<(\w+)>/g)].map(([, name]) => name)).toEqual([
      'keltDatum',
      'teljesitesDatum',
      'fizetesiHataridoDatum',
      'fizmod',
      'penznem',
      'szamlaNyelve',
      'megjegyzes',
      'rendelesSzam',
      'helyesbitoszamla',
      'helyesbitettSzamlaszam',
      'szamlaszamElotag',
      'fizetve',
      'szamlaSablon',
      'elonezetpdf',
    ])
  })

  it('names the buyer to notify of a storno and a correction', async () => {
    const customerEmail = 'buyer@example.com'
    const dates = { issueDate: new Date(), completionDate: new Date() }

    answer(fixture('create'))
    await client.reverseInvoice('E-1', { eInvoice: true, ...dates, customerEmail })
    expect(await sent()).toContain(`<vevo><email>${customerEmail}</email></vevo>`)

    answer(fixture('create'))
    await client.reverseInvoice('E-1', { eInvoice: true, ...dates })
    expect(await sent()).not.toContain('<vevo>')

    answer(fixture('create'))
    await client.correctInvoice('E-1', { ...withoutCustomer, customerEmail })
    expect(await sent()).toContain(`<email>${customerEmail}</email>`)
  })

  it('refuses a reply without a number unless it is a preview', async () => {
    answer(fixture('preview'))
    await expect(client.generateInvoice(options)).rejects.toThrow('Could not decode')
  })

  it('decodes a preview, which has totals but no number and no links', async () => {
    answer(fixture('preview'))
    const preview = await client.generateInvoice({ ...options, previewOnly: true })
    expect(preview).toMatchObject({ net: 1000, gross: 1270, invoice: { number: '', pdfUrl: '' } })
  })
})
