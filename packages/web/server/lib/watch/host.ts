import { createDispatchResultsRuntime, type DispatchResultsOptions } from '../dispatch-results/runtime.js';
import { createHostMessageQueue } from '../message-queue/host.js';
import { devinCliPath } from '../opencode/devin-policy.js';
import type { createSessionLeadServer } from '../session-lead/server.js';
import type { DevinRouting } from './devin-delivery.js';
import { createWatchServer } from './server.js';

type Queue = Parameters<typeof createHostMessageQueue>[0];
type Watch = Parameters<typeof createWatchServer>[0];
type Shared = 'dataDir' | 'globalEventHub' | 'buildOpenCodeUrl' | 'getOpenCodeAuthHeaders';
interface Options extends Pick<Queue, Shared> {
  managed(): { generation: object | null; port: number | null; ready: boolean; restarting: boolean; external: boolean; wrapperType: string | null | undefined };
  isolated(directory: string): boolean;
  beforeRequest: DevinRouting['beforeRequest'];
  lead: Pick<ReturnType<typeof createSessionLeadServer>, 'readyForQueue' | 'recordReport' | 'actions' | 'isLead' | 'readRemoteTeam'>;
  pages: () => ReturnType<Queue['publication']>['pages'];
  queue: Omit<Queue, Shared | 'host' | 'active' | 'publication' | 'wake'>;
  watch: Pick<Watch, 'archiveState' | 'client' | 'readSettings' | 'broadcast'>;
  dispatch: Omit<DispatchResultsOptions, Shared | 'watchReports' | 'readRemoteTeam'>;
}

export function createLeadDelivery({ managed, isolated, beforeRequest, lead, pages, queue, watch, dispatch, ...shared }: Options) {
  const target: DevinRouting['target'] = () => {
    const { generation, port, ready, restarting, external, wrapperType } = managed();
    if (!generation || !port || !ready || restarting || external || process.env.OPENCHAMBER_SPACE_IDLE_STOP_FILE
      || wrapperType !== 'bundled-server' || !devinCliPath()) return null;
    const baseUrl = String(shared.buildOpenCodeUrl('/', '')).replace(/\/$/, '');
    if (baseUrl !== `http://127.0.0.1:${port}` && baseUrl !== `http://[::1]:${port}`) return null;
    return { generation, baseUrl, headers: shared.getOpenCodeAuthHeaders() };
  };
  const messageQueueRuntime = createHostMessageQueue({
    ...shared, ...queue, wake: { target, beforeRequest, ready: lead.readyForQueue },
    host: directory => ({ ...managed(), isolated: Boolean(process.env.OPENCHAMBER_SPACE_IDLE_STOP_FILE || isolated(directory)) }),
    active: async id => await watch.archiveState(id) === 'active',
    publication: () => ({ pages: pages(), dispatch: dispatchResultsRuntime, watch: watchRuntime }),
  });
  const watchRuntime = createWatchServer({
    ...watch, dataDir: shared.dataDir, recordReport: lead.recordReport,
    lead: { known: lead.actions.eligible, check: lead.isLead }, readTeam: id => dispatchResultsRuntime.readTeam(id),
    devin: { target, beforeRequest, readiness: (owner, members): ReturnType<DevinRouting['readiness']> => dispatchResultsRuntime.readiness(owner, members) },
  });
  const dispatchResultsRuntime = createDispatchResultsRuntime({
    ...shared, ...dispatch, watchReports: watchRuntime.reports, readRemoteTeam: lead.readRemoteTeam,
  });
  return { messageQueueRuntime, watchRuntime, dispatchResultsRuntime, devinWatch: () => target() ? watchRuntime.devin : null };
}
