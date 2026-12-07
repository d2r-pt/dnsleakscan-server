import type { AddressInfo } from 'node:net';
import type { Config } from './config.ts';
import { DnsLimits } from './dns/limits.ts';
import { startDns, type DnsServer } from './dns/server.ts';
import { Health, dnsAnswers } from './health.ts';
import { createApi } from './http/api.ts';
import type { CidrList, IpData } from './ipdata/index.ts';
import { TestStore } from './store.ts';

export interface Service { apiPort: number; store: TestStore; dns: DnsServer; health: Health; close(): Promise<void> }

/**
 * Starts DNS and HTTP around one in-memory store. Data loading stays outside so tests can pass fixtures,
 * and `dataOk` is the result of checking that data. `dnsProbe` replaces the real DNS self-check in tests.
 */
export const startService = async (
  cfg: Config,
  deps: { ipData: IpData; cloudflare: CidrList; dataOk: boolean; now?: () => number; dnsProbe?: () => Promise<boolean> },
): Promise<Service> => {
  const now = deps.now ?? Date.now;
  const store = new TestStore(now);
  const limits = new DnsLimits(undefined, now);
  const dns = await startDns({
    hosts: cfg.dnsHosts,
    port: cfg.dnsPort,
    zone: { zone: cfg.zone, nsName: cfg.nsName, hostmaster: cfg.hostmaster, answerV4: cfg.answerV4, answerV6: cfg.answerV6, serial: Math.floor(now() / 1000) },
    store,
    limits,
  });
  const health = new Health({
    listening: dns.listening,
    probe: deps.dnsProbe ?? (() => dnsAnswers(cfg.dnsHosts, cfg.dnsPort, cfg.zone)),
    dataOk: deps.dataOk,
    hasCapacity: () => store.hasCapacity(),
  });
  const api = createApi({ zone: cfg.zone, store, ipData: deps.ipData, allowedOrigins: cfg.allowedOrigins, trustProxy: cfg.trustProxy, cloudflare: deps.cloudflare, health, now });

  await new Promise<void>((resolve, reject) => {
    api.once('error', reject);
    api.listen(cfg.apiPort, cfg.apiHost, () => resolve());
  });

  const sweep = setInterval(() => {
    store.sweep();
    limits.sweep();
  }, 30_000);

  sweep.unref();
  health.start();

  return {
    apiPort: (api.address() as AddressInfo).port,
    store,
    dns,
    health,
    close: async () => {
      clearInterval(sweep);
      health.stop();
      api.closeAllConnections();
      await Promise.all([new Promise<void>((r) => api.close(() => r())), dns.close()]);
    },
  };
};
