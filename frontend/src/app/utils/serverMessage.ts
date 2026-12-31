import i18n from 'i18next';

export interface ServerErrorBody {
  error?: string;
  message?: string;
}

/**
 * The title and message in the user's language for a server error that has them, or undefined.
 * HEAD requests give no body to the S3 client, which calls that "UnknownError".
 */
export const translatedServerError = (body?: ServerErrorBody): { title?: string; message: string } | undefined => {
  if (!body) return undefined;
  if (body.error === 'RelativeObjectName') return { message: i18n.t('errors:validation.invalidObjectName') };

  const code = body.error === 'NotFound' && body.message === 'UnknownError' ? 'NoSuchKey' : body.error;
  if (!code || !i18n.exists(`errors:server.${code}.message`)) return undefined;
  return { title: i18n.t(`errors:server.${code}.title`), message: i18n.t(`errors:server.${code}.message`) };
};

/** The title for a server error: its own, or else its code as the server names it */
export const serverErrorTitle = (body?: ServerErrorBody): string | undefined =>
  translatedServerError(body)?.title || body?.error;
