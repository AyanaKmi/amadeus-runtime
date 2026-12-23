// Public model runtime environment adapter.
//
// The shared model client imports configuration, transport and client identity
// from ./model-environment.js. This adapter binds those seams to the public
// in-memory configuration and the L2 network boundary port, without importing
// private runtime modules, credentials or data directories.
import {
  getConfig,
  getConfigState,
  getManagedConsumptionStore
} from '../runtime/public-config.js';
import {
  transportFetch, setTransport, resetTransport, withTransport, runWithTransport,
  resolveTransport, createModelEnvironment, registerModelClient
} from '../runtime/transport.js';

export {
  getConfig, getConfigState, getManagedConsumptionStore,
  transportFetch, setTransport, resetTransport, withTransport, runWithTransport,
  resolveTransport, createModelEnvironment, registerModelClient
};

export function getClientIdentity() {
  return 'amadeus-runtime/0.4';
}

export function getSessionPrefix() {
  return 'amadeus';
}
