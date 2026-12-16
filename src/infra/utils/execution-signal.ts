import { AsyncLocalStorage } from 'node:async_hooks';

// Only live work inherits cancellation. Persisted recovery and other turns run independently.
const executionSignal = new AsyncLocalStorage<AbortSignal>();

export function currentExecutionSignal(caller?: AbortSignal): AbortSignal | undefined {
  const active = executionSignal.getStore();
  if (!active || active === caller) return caller;
  return caller ? AbortSignal.any([active, caller]) : active;
}

export function withExecutionSignal<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  return executionSignal.run(currentExecutionSignal(signal) ?? signal, work);
}
