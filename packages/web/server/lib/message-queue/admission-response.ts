import { z } from 'zod';

const message = z.string().min(1);
const refused = z.discriminatedUnion('_tag', [
  z.strictObject({ _tag: z.literal('UnauthorizedError'), message }),
  z.strictObject({ _tag: z.literal('ForbiddenError'), message }),
  z.strictObject({ _tag: z.literal('InvalidRequestError'), message, kind: z.string().optional(), field: z.string().optional() }),
]);

export function observeAdmission(fetchImpl: typeof fetch, sessionID: string) {
  let rejected = false;
  let missingPath: string | undefined;
  const request = async (...[input, init]: Parameters<typeof fetch>) => {
    const response = await fetchImpl(input, { ...init, redirect: 'error' });
    if (![400, 401, 403, 404].includes(response.status) || response.redirected ||
      response.headers.get('content-type')?.split(';')[0] !== 'application/json') return response;
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const route = new URL(input instanceof Request ? input.url : input).pathname;
    if (method === 'GET' && response.status === 404) missingPath = route;
    if (method !== 'POST' || route !== `/api/session/${sessionID}/prompt`) return response;
    const result = refused.safeParse(await response.clone().json().catch(() => null));
    if (result.success) {
      const error = result.data;
      rejected = (response.status === 401 && error._tag === 'UnauthorizedError')
        || (response.status === 403 && error._tag === 'ForbiddenError')
        || (response.status === 400 && error._tag === 'InvalidRequestError'
          && (error.kind === 'Payload' || error.field === 'files' || error.field === 'skills'));
    }
    return response;
  };
  return { request, refused: () => rejected, missing: (id: string) => missingPath === `/api/session/${sessionID}/message/${id}` };
}
