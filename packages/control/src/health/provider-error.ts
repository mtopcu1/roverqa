// A vision server's non-2xx answer, read into an error that carries the provider's own explanation.

/** A non-2xx answer from the vision server, with the provider's own explanation (secrets scrubbed). */
export class ProviderError extends Error {
  constructor(
    readonly status: number,
    readonly what: string,
    readonly providerMessage: string,
  ) {
    super(`${status}${providerMessage ? ` ${providerMessage}` : ''}`);
  }
}

/** The provider's error text: JSON `error.message` (OpenAI style) or `message`, else the start of the body. */
export async function providerError(res: Response, what: string, key: string | null): Promise<ProviderError> {
  let text = '';
  try {
    text = await res.text();
  } catch {
    // no body
  }
  let msg = '';
  try {
    const j = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown; detail?: unknown };
    const m = typeof j.error === 'string' ? j.error : (j.error?.message ?? j.message ?? j.detail);
    if (typeof m === 'string') msg = m;
  } catch {
    msg = text.replace(/<[^>]*>/g, ' ');
  }
  msg = msg.replace(/\s+/g, ' ').trim().slice(0, 200);
  if (key && key.length >= 6) msg = msg.split(key).join('[redacted]');
  return new ProviderError(res.status, what, msg);
}
