/**
 * Offline guard for R8.T1.
 *
 * Refuses every outbound connection that is not loopback, and leaves loopback
 * alone — the suite runs real HTTP stub servers on 127.0.0.1 and the console
 * binds there, so a blanket ban would test the guard rather than the repo.
 *
 * Anything that reaches for a real host throws by name.
 */
const net = require('node:net');
const tls = require('node:tls');

const LOOPBACK = /^(127(\.\d+){3}|::1|localhost|\[::1\])$/i;
const allowed = (host) => host === undefined || host === '' || LOOPBACK.test(String(host));

function guard(original, label) {
  return function (...args) {
    const options = typeof args[0] === 'object' && args[0] !== null ? args[0] : {};
    const host = options.host ?? options.hostname ?? (typeof args[1] === 'string' ? args[1] : undefined);
    if (!allowed(host)) {
      throw new Error(`OFFLINE GUARD: ${label} tried to reach ${String(host)}`);
    }
    return original.apply(this, args);
  };
}

net.connect = guard(net.connect, 'net.connect');
net.createConnection = guard(net.createConnection, 'net.createConnection');
tls.connect = guard(tls.connect, 'tls.connect');

const nativeFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : (input?.url ?? String(input)));
  if (!allowed(url.hostname)) throw new Error(`OFFLINE GUARD: fetch tried to reach ${url.hostname}`);
  return nativeFetch(input, init);
};
