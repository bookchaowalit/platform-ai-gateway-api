export class ResponseBodyTooLarge extends Error {}

/** Bound bytes from the response stream, including after HTTP decompression. */
export async function readBoundedResponseJson(response: Response, maxBytes: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new SyntaxError('Missing JSON response body');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxBytes) {
        // Do not wait for the upstream to finish cancellation before rejecting the response.
        void reader.cancel().catch(() => undefined);
        throw new ResponseBodyTooLarge();
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks, size)));
}
