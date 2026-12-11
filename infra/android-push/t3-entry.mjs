import T3Relay from './worker.js';
export * from './worker.js';
import { mailflowWake, wakePath } from './mailflow-wake.mjs';

// The deployed Alchemy bridge is a WorkerEntrypoint class. Call its constructor
// so it retains the same Worker context, environment, and queue handlers.
export default class MailFlowRelay extends T3Relay {
  constructor(ctx, env) {
    super(ctx, env);
    const fetchT3 = this.fetch;
    this.fetch = request => new URL(request.url).pathname === wakePath
      ? mailflowWake(request, env)
      : fetchT3(request);
  }
}
