/**
 * The message of a failed request. A request for a file asks for a blob or a buffer, and then the
 * server's answer has to be read out of that.
 */
export const serverReason = async (error: unknown): Promise<string | undefined> => {
  const data = (error as { response?: { data?: unknown } }).response?.data;
  try {
    if (data instanceof Blob) return JSON.parse(await data.text()).message;
    if (data instanceof ArrayBuffer) return JSON.parse(new TextDecoder().decode(data)).message;
    return (data as { message?: string } | undefined)?.message;
  } catch {
    return undefined;
  }
};
