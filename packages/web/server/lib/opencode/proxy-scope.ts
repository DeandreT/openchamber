import type { Application } from '../shared/http-contracts.js';
import { applySettingsSdkScope } from './settings-sdk-scope.js';

export function registerProxyScope(app: Application) {
  app.use('/api', (req, _res, next) => {
    delete req.headers['x-openchamber-watch-proof'];
    next();
  });
  app.use(applySettingsSdkScope);
}
