export interface SquadGuard {
  poolId: string;
  poolFence: string;
  model?: string | undefined;
  previousFence?: string | undefined;
  rejected: (status: number) => void;
  beforeWake: () => Promise<void>;
}

export function trackPromptRejection(request: (...args: Parameters<typeof fetch>) => Promise<Response>, guard?: SquadGuard) {
  if (!guard) return request;
  return async (...[input, init]: Parameters<typeof fetch>) => {
    const response = await request(input, init);
    if ([400, 401, 403, 404, 413, 415, 422].includes(response.status) &&
      new URL(input instanceof Request ? input.url : input).pathname.endsWith('/prompt')) guard.rejected(response.status);
    return response;
  };
}
