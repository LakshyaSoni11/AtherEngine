import { createCore } from './core';
import { createHttp } from './http';
import type { EngineDeps } from './types';

export function createAetherEngine(deps: EngineDeps) {
  const core = createCore(deps);
  const http = createHttp(core, deps);
  return { ...core, ...http };
}

export { createCore, createHttp };
export * from './pure';
export type * from './types';
