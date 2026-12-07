import { randomInt } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { connect, isIPv6 } from 'node:net';
import { isSoaAnswer, soaQuery } from './dns/wire.ts';

export type Status = 'pass' | 'fail';
export interface Readiness { status: Status; checks: { dns: Status; data: Status; capacity: Status } }

const TIMEOUT_MS = 2_000;
const INTERVAL_MS = 15_000;

/** A wildcard listener is reached through the loopback of the same family. */
const probeHost = (host: string) => (host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host);

/** Calls `fn` once at most, so a late error after a reply or a timeout can't settle twice. */
const once = <T>(fn: (v: T) => void) => {
  let done = false;

  return (v: T) => {
    if (done) return;
    done = true;
    fn(v);
  };
};

const overUdp = (host: string, port: number, msg: Buffer) => new Promise<Buffer | null>((resolve) => {
  const sock = createSocket(isIPv6(host) ? 'udp6' : 'udp4');
  const finish = once((res: Buffer | null) => {
    clearTimeout(timer);
    try { sock.close(); } catch {}
    resolve(res);
  });
  const timer = setTimeout(() => finish(null), TIMEOUT_MS).unref();

  sock.on('error', () => finish(null));
  sock.on('message', (res) => finish(res));
  sock.send(msg, port, host);
});

const overTcp = (host: string, port: number, msg: Buffer) => new Promise<Buffer | null>((resolve) => {
  const sock = connect({ host, port });
  const framed = Buffer.alloc(msg.length + 2);
  let buf = Buffer.alloc(0);
  const finish = once((res: Buffer | null) => {
    clearTimeout(timer);
    sock.destroy();
    resolve(res);
  });
  const timer = setTimeout(() => finish(null), TIMEOUT_MS).unref();

  framed.writeUInt16BE(msg.length, 0);
  msg.copy(framed, 2);
  sock.on('error', () => finish(null));
  sock.on('close', () => finish(null));
  sock.on('data', (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    if (buf.length >= 2 && buf.length >= buf.readUInt16BE(0) + 2) finish(buf.subarray(2, buf.readUInt16BE(0) + 2));
  });
  sock.write(framed);
});

/** Asks every listener for the zone's SOA over UDP and TCP, the way a resolver would. */
export const dnsAnswers = async (hosts: string[], port: number, zone: string): Promise<boolean> => {
  const checks = hosts.map(probeHost).flatMap((host) => [overUdp, overTcp].map(async (send) => {
    const query = soaQuery(zone, randomInt(65_536));
    const res = await send(host, port, query);

    return res !== null && isSoaAnswer(query, res);
  }));

  return hosts.length > 0 && (await Promise.all(checks)).every(Boolean);
};

/**
 * Liveness only asks whether the listeners are still bound, so podman never kills the container
 * over something a restart can't fix. Readiness reads cached results, so a request never sends a query.
 */
export class Health {
  readonly #listening: () => boolean;
  readonly #probe: () => Promise<boolean>;
  readonly #dataOk: boolean;
  readonly #hasCapacity: () => boolean;
  #dns = false;
  #timer: NodeJS.Timeout | undefined;

  constructor(opts: { listening: () => boolean; probe: () => Promise<boolean>; dataOk: boolean; hasCapacity: () => boolean }) {
    this.#listening = opts.listening;
    this.#probe = opts.probe;
    this.#dataOk = opts.dataOk;
    this.#hasCapacity = opts.hasCapacity;
  }

  start() {
    void this.checkDns();
    this.#timer = setInterval(() => void this.checkDns(), INTERVAL_MS);
    this.#timer.unref();
  }

  stop = () => clearInterval(this.#timer);

  async checkDns() {
    this.#dns = await this.#probe().catch(() => false);
  }

  live = (): boolean => this.#listening();

  ready(): Readiness {
    const status = (ok: boolean): Status => (ok ? 'pass' : 'fail');
    const checks = { dns: status(this.#dns && this.#listening()), data: status(this.#dataOk), capacity: status(this.#hasCapacity()) };

    return { status: status(Object.values(checks).every((c) => c === 'pass')), checks };
  }
}
