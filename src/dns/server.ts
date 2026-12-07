import { createSocket, type Socket as UdpSocket } from 'node:dgram';
import { createServer, isIPv6, type Server, type Socket } from 'node:net';
import { normalizeIp, rateKey } from '../ip.ts';
import type { TestStore } from '../store.ts';
import type { DnsLimits } from './limits.ts';
import { answer, type ZoneConfig } from './zone.ts';

export interface TcpLimits { perSource: number; total: number; idleMs: number; lifetimeMs: number; drainMs: number }

export const DEFAULT_TCP_LIMITS: TcpLimits = { perSource: 2, total: 200, idleMs: 5_000, lifetimeMs: 10_000, drainMs: 2_000 };

const MAX_MESSAGE = 512;

export interface DnsServer {
  close(): Promise<void>;
  tcpConnections(): number;
  /** False once any listener has closed or a UDP socket has failed. Errors are swallowed, so nothing else would show it. */
  listening(): boolean;
}

const reply = (msg: Buffer, source: string, zone: ZoneConfig, store: TestStore, limits: DnsLimits): Buffer | null => {
  const ip = normalizeIp(source);
  const out = answer(msg, ip, zone, store);

  return out && limits.allow(out.kind, ip, out.buf.length) ? out.buf : null;
};

const listenUdp = (host: string, port: number, onMessage: (sock: UdpSocket, msg: Buffer, address: string, port: number) => void) =>
  new Promise<UdpSocket>((resolve, reject) => {
    const sock = createSocket({ type: isIPv6(host) ? 'udp6' : 'udp4', ipv6Only: isIPv6(host) });

    sock.once('error', reject);
    sock.on('message', (msg, rinfo) => onMessage(sock, msg, rinfo.address, rinfo.port));
    sock.bind(port, host, () => {
      sock.off('error', reject);
      sock.on('error', () => {});
      resolve(sock);
    });
  });

/**
 * One question per TCP connection, then the server closes it (RFC 7766 allows that). The buffer
 * never holds more than one message, and timers bound both idle time and total lifetime, so a
 * client dripping bytes can't hold a slot.
 */
/** Connection counts shared by every TCP listener, so the caps hold for the whole service. */
interface TcpCount { open: number; perSource: Map<string, number> }

const listenTcp = (host: string, port: number, limits: TcpLimits, count: TcpCount, handle: (msg: Buffer, source: string) => Buffer | null) => {
  const { perSource } = count;

  const server = createServer((sock: Socket) => {
    const source = sock.remoteAddress ?? '';
    const key = rateKey(source);
    const mine = perSource.get(key) ?? 0;

    if (!source || count.open >= limits.total || mine >= limits.perSource) {
      sock.destroy();
      return;
    }

    count.open++;
    perSource.set(key, mine + 1);

    let buf = Buffer.alloc(0);
    let done = false;
    const lifetime = setTimeout(() => sock.destroy(), limits.lifetimeMs);

    sock.setTimeout(limits.idleMs, () => sock.destroy());
    sock.on('error', () => sock.destroy());
    sock.on('close', () => {
      clearTimeout(lifetime);
      count.open--;

      const left = (perSource.get(key) ?? 1) - 1;

      if (left > 0) perSource.set(key, left);
      else perSource.delete(key);
    });
    sock.on('data', (chunk: Buffer) => {
      if (done) return;
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 2) return;

      const len = buf.readUInt16BE(0);

      if (len > MAX_MESSAGE || buf.length > len + 2) {
        sock.destroy();
        return;
      }
      if (buf.length < len + 2) return;

      done = true;

      const out = handle(buf.subarray(2), source);

      if (!out) {
        sock.destroy();
        return;
      }

      const framed = Buffer.alloc(out.length + 2);

      framed.writeUInt16BE(out.length, 0);
      out.copy(framed, 2);
      sock.end(framed);
      setTimeout(() => sock.destroy(), limits.drainMs).unref();
    });
  });

  server.on('error', () => {});

  return new Promise<Server>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, host, ipv6Only: isIPv6(host) }, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
};

export const startDns = async (opts: {
  hosts: string[];
  port: number;
  zone: ZoneConfig;
  store: TestStore;
  limits: DnsLimits;
  tcp?: TcpLimits;
}): Promise<DnsServer> => {
  const { hosts, port, zone, store, limits, tcp = DEFAULT_TCP_LIMITS } = opts;
  const handle = (msg: Buffer, source: string) => reply(msg, source, zone, store, limits);
  const udp = await Promise.all(hosts.map((h) => listenUdp(h, port, (sock, msg, address, rport) => {
    const out = handle(msg, address);

    if (out) sock.send(out, rport, address, () => {});
  })));
  const count: TcpCount = { open: 0, perSource: new Map() };
  const tcps = await Promise.all(hosts.map((h) => listenTcp(h, port, tcp, count, handle)));
  const udpOpen = new Set(udp);

  // An error event does not unbind a dgram socket, so only close counts as down. /readyz catches a socket that is bound but broken.
  for (const s of udp) s.on('close', () => udpOpen.delete(s));

  return {
    tcpConnections: () => count.open,
    listening: () => udpOpen.size === udp.length && tcps.every((t) => t.listening),
    close: async () => {
      await Promise.all([
        ...[...udpOpen].map((s) => new Promise<void>((r) => s.close(() => r()))),
        ...tcps.map((t) => new Promise<void>((r) => t.close(() => r()))),
      ]);
    },
  };
};
