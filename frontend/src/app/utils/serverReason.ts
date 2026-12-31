import { ServerErrorBody, translatedServerError } from './serverMessage';

/**
 * What the server said about a failed request. A request for a file asks for a blob or a buffer, and then
 * the server's answer has to be read out of that. Known errors are in the user's language.
 */
export const serverError = async (error: unknown): Promise<{ title?: string; message?: string }> => {
  const data = (error as { response?: { data?: unknown } }).response?.data;
  try {
    let body = data as ServerErrorBody | undefined;
    if (data instanceof Blob) body = JSON.parse(await data.text());
    else if (data instanceof ArrayBuffer) body = JSON.parse(new TextDecoder().decode(data));
    return translatedServerError(body) ?? { title: body?.error, message: body?.message };
  } catch {
    return {};
  }
};

/** The message alone of a failed request */
export const serverReason = async (error: unknown): Promise<string | undefined> => (await serverError(error)).message;
