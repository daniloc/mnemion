// Bounded body reads: every body this worker reads from outside — a request it
// receives or a response it fetches — is read through here, with a byte cap,
// so no peer or poster can make it buffer without limit. The cap holds even when
// Content-Length is absent (chunked) or lies.

/** Read a request or response body up to `maxBytes`; null if it's larger. */
export async function readLimitedBody(source: Request | Response, maxBytes: number): Promise<ArrayBuffer | null> {
  const length = source.headers.get("content-length");
  if (length !== null && Number(length) > maxBytes) return null;
  if (!source.body) return new ArrayBuffer(0);
  const reader = source.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes.buffer;
}

/** Read a fetched response as text, up to `maxBytes`; throws if it's larger. */
export async function readLimitedText(response: Response, maxBytes: number): Promise<string> {
  const buf = await readLimitedBody(response, maxBytes);
  if (!buf) throw new Error(`response larger than ${maxBytes} bytes`);
  return new TextDecoder().decode(buf);
}

/** The largest JSON body an API or auth route reads. */
export const JSON_BODY_BYTES = 4_194_304;

/** Read a JSON body, bounded. Returns null when it's too large or not JSON. */
export async function readJsonBody<T = unknown>(request: Request, maxBytes: number = JSON_BODY_BYTES): Promise<T | null> {
  const buf = await readLimitedBody(request, maxBytes);
  if (!buf) return null;
  try {
    return JSON.parse(new TextDecoder().decode(buf)) as T;
  } catch {
    return null;
  }
}
