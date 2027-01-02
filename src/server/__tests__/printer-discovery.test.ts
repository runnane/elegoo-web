/**
 * The real discovery socket (ELEG-258), against a fake printer on an ephemeral loopback
 * port. Nothing is sent outside 127.0.0.1: the one test of the default broadcast target
 * replaces the socket.
 */
import * as dgram from 'dgram';
import { EventEmitter } from 'events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { discoverPrinter } from '../printer-locator.js';

vi.mock('dgram', async (importOriginal) => {
  const real = await importOriginal<typeof import('dgram')>();
  return { ...real, createSocket: vi.fn(real.createSocket) };
});

const LOOPBACK = '127.0.0.1';
const SN = 'SNLOOP258';

const printers: dgram.Socket[] = [];
afterEach(() => {
  for (const p of printers.splice(0)) p.close();
});

/** Answers every request with `replies`, and records what it was asked. */
async function fakePrinter(...replies: string[]) {
  const socket = dgram.createSocket('udp4');
  printers.push(socket);
  const requests: string[] = [];
  socket.on('message', (msg, from) => {
    requests.push(msg.toString());
    for (const r of replies) socket.send(r, from.port, from.address);
  });
  await new Promise<void>((resolve) => socket.bind(0, LOOPBACK, resolve));
  return { requests, target: { address: LOOPBACK, port: socket.address().port } };
}

const reply = (sn: string) => JSON.stringify({ id: 0, result: { sn } });

describe('discoverPrinter', () => {
  it('asks with method 7000 and resolves to the address that names our serial', async () => {
    const printer = await fakePrinter('not json', reply('SNOTHER'), reply(SN));
    await expect(discoverPrinter(SN, LOOPBACK, 2000, printer.target)).resolves.toBe(LOOPBACK);
    expect(printer.requests.map((r) => JSON.parse(r))).toEqual([{ id: 0, method: 7000 }]);
  });

  it('resolves to null when only another printer answers', async () => {
    const printer = await fakePrinter(reply('SNOTHER'));
    await expect(discoverPrinter(SN, LOOPBACK, 300, printer.target)).resolves.toBeNull();
    expect(printer.requests).toHaveLength(1);
  });

  it('broadcasts to port 52700 on the last known /24 unless told otherwise', async () => {
    const send = vi.fn();
    const socket = Object.assign(new EventEmitter(), {
      bind: (ready: () => void) => ready(),
      setBroadcast: vi.fn(),
      send,
      close: vi.fn(),
    });
    vi.mocked(dgram.createSocket).mockReturnValueOnce(socket as unknown as dgram.Socket);

    await expect(discoverPrinter(SN, '192.0.2.10', 10)).resolves.toBeNull();
    expect(socket.setBroadcast).toHaveBeenCalledWith(true);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      52700,
      '192.0.2.255',
      expect.any(Function),
    );
  });
});
