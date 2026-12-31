import { isRecord, isString } from '../shared/object-guards.js';
import { manualSend, queueOrder } from './queue-edits.js';
import type { Application, Response as HttpResponse } from '../shared/http-contracts.js';
import { hasReadableFields, isInteger, type createMessageQueueRuntime } from './runtime.js';


export function registerMessageQueueRoutes(app: Application, runtime: ReturnType<typeof createMessageQueueRuntime>) {
  const respondError = (res: HttpResponse, cause: unknown, fallback: string) => {
    const statusValue = hasReadableFields(cause) ? cause.status : undefined;
    const status = cause instanceof TypeError ? 400 : (isInteger(statusValue) ? statusValue : 500);
    res.status(status).json({ error: (hasReadableFields(cause) ? cause.message : undefined) ?? fallback });
  };

  app.get('/api/message-queue', async (_req, res) => {
    try {
      await runtime.load();
      res.json(runtime.snapshot());
    } catch (error) {
      respondError(res, error, 'Failed to load message queue');
    }
  });

  app.post('/api/message-queue/sessions/:sessionId/items', async (req, res) => {
    try {
      const body = req.body;
      if (!isRecord(body) || !isString(body.directory)) throw new TypeError('directory is required');
      if (!isRecord(body.item)) throw new TypeError('item is required');
      if (body.item.scheduledTask) throw new TypeError('scheduledTask is server-owned');
      const clientKey = body.clientKey;
      res.json(await runtime.enqueue(req.params.sessionId, body.directory, body.item, clientKey === undefined || isString(clientKey) ? clientKey : ''));
    } catch (error) {
      respondError(res, error, 'Failed to queue message');
    }
  });

  app.get('/api/message-queue/sessions/:sessionId/enqueues/:clientKey', async (req, res) => {
    try {
      res.json(await runtime.receipt(req.params.sessionId, req.params.clientKey ?? ''));
    } catch (error) {
      respondError(res, error, 'Failed to read enqueue receipt');
    }
  });

  app.post('/api/message-queue/sessions/:sessionId/items/:itemId/send', async (req, res) => {
    try {
      const request = manualSend.safeParse(req.body);
      res.json(await runtime.send(req.params.sessionId, req.params.itemId, request.data));
    } catch (error) {
      respondError(res, error, 'Failed to send queued message');
    }
  });

  app.post('/api/message-queue/sessions/:sessionId/take', async (req, res) => {
    try {
      res.json(await runtime.takeAll(req.params.sessionId));
    } catch (error) {
      respondError(res, error, 'Failed to take queued messages');
    }
  });

  app.put('/api/message-queue/sessions/:sessionId/order', async (req, res) => {
    try {
      const order = queueOrder.safeParse(isRecord(req.body) ? req.body.itemIds : undefined);
      if (!order.success) throw new TypeError('itemIds must list every queued message exactly once');
      res.json(await runtime.reorder(req.params.sessionId, order.data));
    } catch (error) {
      respondError(res, error, 'Failed to reorder queue');
    }
  });

  app.delete('/api/message-queue/sessions/:sessionId', async (req, res) => {
    try {
      res.json(await runtime.clear(req.params.sessionId));
    } catch (error) {
      respondError(res, error, 'Failed to clear queue');
    }
  });

  app.post('/api/message-queue/sessions/:sessionId/items/:itemId/take', async (req, res) => {
    try {
      const clientKey = isRecord(req.body) ? req.body.clientKey : undefined;
      res.json(await runtime.take(req.params.sessionId, req.params.itemId, isString(clientKey) ? clientKey : undefined));
    } catch (error) {
      respondError(res, error, 'Failed to take queued message');
    }
  });

  app.delete('/api/message-queue/sessions/:sessionId/enqueues/:clientKey', async (req, res) => {
    try {
      res.json(await runtime.cancelEnqueue(req.params.sessionId, req.params.clientKey ?? ''));
    } catch (error) {
      respondError(res, error, 'Failed to cancel queued message');
    }
  });

  app.delete('/api/message-queue/sessions/:sessionId/items/:itemId', async (req, res) => {
    try {
      res.json(await runtime.remove(req.params.sessionId, req.params.itemId));
    } catch (error) {
      respondError(res, error, 'Failed to remove queued message');
    }
  });
}
