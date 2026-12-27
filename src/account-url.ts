import type { HostedInvoice } from './types.js'

/**
 * Reads the document's ids out of `vevoifiokurl`, the customer-account link that
 * szamlazz.hu returns when it issues a document, and builds the link to its PDF.
 *
 * The link has come in two shapes, and both must keep decoding:
 *
 * - query: `https://www.szamlazz.hu/szamla/?page=…&partguid=<P>&szfejguid=<S>`
 * - path:  `https://www.szamlazz.hu/szamla/fiok/<P>?szfejguid=<S>` (live since December 2026)
 *
 * `action=szamlapdf` serves the PDF only on the query shape; on the path shape it
 * opens the account page. So the PDF link is always rebuilt in the query shape,
 * which serves documents issued under either.
 *
 * A link in neither shape yields `null` ids and the account link itself as
 * `pdfUrl`. This runs after the document was issued, so throwing here would hide
 * the number of a document that exists from a caller who may then issue it again.
 * For the same reason a reply without a link, as for a preview, yields empty links.
 */
export function decodeAccountUrl(accountUrl: string | undefined): Omit<HostedInvoice, 'number'> {
  if (!accountUrl) return { customerAccountUrl: '', partId: null, szfejId: null, pdfUrl: '' }

  const url = new URL(accountUrl)
  const pathPartId = /^\/szamla\/fiok\/([^/]+)\/?$/.exec(url.pathname)?.[1]
  const partId = url.searchParams.get('partguid') ?? (pathPartId ? decodeURIComponent(pathPartId) : null)
  const szfejId = url.searchParams.get('szfejguid')

  if (!partId || !szfejId) {
    return { customerAccountUrl: accountUrl, partId, szfejId, pdfUrl: accountUrl }
  }

  const pdfUrl = new URL('/szamla/', url.origin)
  pdfUrl.search = new URLSearchParams({ partguid: partId, szfejguid: szfejId, action: 'szamlapdf' }).toString()

  return { customerAccountUrl: accountUrl, partId, szfejId, pdfUrl: pdfUrl.href }
}
