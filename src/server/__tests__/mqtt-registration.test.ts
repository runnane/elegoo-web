/**
 * ELEG-189 (from PR #158): only the reply to OUR registration counts.
 *
 * `elegoo/#` stays subscribed when the SN is known, so the bridge also hears other
 * clients' `register_response` (the vendor app, Home Assistant, a second instance). Before
 * the fix a foreign success re-ran init and emitted `connected` again, which Telegram
 * announced as another "Printer connected", and a foreign `code: 3` marked us rejected.
 *
 * Driven through the injectable `connectFn`, as `print-guard-bridge.test.ts` does: the
 * fake client's events are the broker, and our request id is read from the registration
 * the bridge actually publishes, not from a private field. No broker, no printer.
 */
import { EventEmitter } from 'events';
import type mqtt from 'mqtt';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MqttBridge, type MqttConnectFn } from '../mqtt-bridge.js';

const logged = vi.hoisted(() => ({ info: vi.fn() }));
vi.mock('../logger.js', () => ({
  getLogger: () => ({ info: logged.info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const SN = 'TESTSN';
const FOREIGN = 'ffffffffffffffffffffffffff';
const bridges: MqttBridge[] = [];
afterEach(() => {
  for (const b of bridges.splice(0)) b.disconnect();
  logged.info.mockClear();
});

function registeredBridge() {
  let client!: EventEmitter;
  const publish = vi.fn();
  const connectFn: MqttConnectFn = () => {
    const c = new EventEmitter() as EventEmitter & Record<string, unknown>;
    c.subscribe = () => c;
    c.unsubscribe = () => c;
    c.publish = publish;
    c.end = () => c;
    client = c;
    return c as unknown as mqtt.MqttClient;
  };
  const bridge = new MqttBridge('192.0.2.10', 'pw', SN, undefined, connectFn);
  bridges.push(bridge);
  bridge.connect();
  client.emit('connect'); // known SN → the bridge registers at once

  const registration = publish.mock.calls.find(([topic]) => topic === `elegoo/${SN}/api_register`);
  expect(registration, 'the bridge published its registration').toBeDefined();
  const requestId = (JSON.parse(registration![1] as string) as { request_id: string }).request_id;
  expect(requestId).toMatch(/^[0-9a-f]{26}$/);
  expect(requestId).not.toBe(FOREIGN);

  const connected = vi.fn();
  bridge.on('connected', connected);
  const reply = (id: string, data: Record<string, unknown>) =>
    client.emit(
      'message',
      `elegoo/${SN}/${id}/register_response`,
      Buffer.from(JSON.stringify(data)),
    );
  return { bridge, client, publish, requestId, connected, reply };
}

describe('MqttBridge.lastMessageAt', () => {
  it('counts what the printer sends, not what clients send to it', () => {
    const { bridge, client } = registeredBridge();
    const body = Buffer.from('{}');
    client.emit('message', `elegoo/${SN}/api_register`, body);
    client.emit('message', `elegoo/${SN}/${FOREIGN}/api_request`, body);
    expect(bridge.lastMessageAt).toBeNull();
    client.emit('message', `elegoo/${SN}/api_status`, body);
    expect(bridge.lastMessageAt).toBeGreaterThan(0);

    const other = registeredBridge();
    expect(other.bridge.lastMessageAt).toBeNull();
    other.reply(FOREIGN, { error: 'ok' });
    expect(other.bridge.lastMessageAt).toBeGreaterThan(0);
  });
});

describe('MqttBridge registration replies (ELEG-189)', () => {
  it("ignores another client's successful registration", () => {
    const { bridge, connected, reply } = registeredBridge();
    reply(FOREIGN, { error: 'ok' });
    expect(bridge.isConnected).toBe(false);
    expect(connected).not.toHaveBeenCalled();
  });

  it("ignores another client's rejection (code 3)", () => {
    const { bridge, reply } = registeredBridge();
    reply(FOREIGN, { code: 3 });
    expect(bridge.registrationRejected).toBe(false);
  });

  it('accepts our own success exactly once while the session is up', () => {
    const { bridge, connected, requestId, reply } = registeredBridge();
    reply(requestId, { error: 'ok' });
    expect(bridge.isConnected).toBe(true);
    expect(connected).toHaveBeenCalledTimes(1);
    expect(connected).toHaveBeenCalledWith(SN);

    reply(requestId, { error: 'ok' }); // a duplicate reply
    reply(FOREIGN, { error: 'ok' }); // another client registering later
    expect(connected).toHaveBeenCalledTimes(1);
  });

  it('asks for attributes, status and canvas on connect, and sends no file listing (ELEG-222)', () => {
    const { publish, requestId, reply } = registeredBridge();
    publish.mockClear();
    reply(requestId, { error: 'ok' });
    const methods = publish.mock.calls
      .filter(([topic]) => String(topic).endsWith('/api_request'))
      .map(([, body]) => (JSON.parse(body as string) as { method: number }).method);
    expect(methods).toEqual([1001, 1002, 2005]);
    expect(methods).not.toContain(1044);
  });

  it('still honours our own rejection', () => {
    const { bridge, requestId, reply } = registeredBridge();
    reply(requestId, { code: 3 });
    expect(bridge.registrationRejected).toBe(true);
  });

  const ignoreLines = () =>
    logged.info.mock.calls
      .map(([m]) => String(m))
      .filter((m) => m.includes('Ignoring register_response'));

  it('logs a foreign-topic reply on our SN once, and still ignores it (ELEG-247)', () => {
    const { bridge, connected, reply } = registeredBridge();
    reply(FOREIGN, { error: 'ok', code: 0, secret: 'do-not-log' });
    expect(bridge.isConnected).toBe(false);
    expect(bridge.registrationRejected).toBe(false);
    expect(connected).not.toHaveBeenCalled();
    const lines = ignoreLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`elegoo/${SN}/${FOREIGN}/register_response`);
    expect(lines[0]).toContain('error=ok');
    expect(lines[0]).not.toContain('do-not-log');
  });

  it('logs the same foreign topic only once', () => {
    const { reply } = registeredBridge();
    reply(FOREIGN, { error: 'ok' });
    reply(FOREIGN, { error: 'ok' });
    expect(ignoreLines()).toHaveLength(1);
  });

  it('logs a second distinct foreign topic again', () => {
    const { reply } = registeredBridge();
    reply(FOREIGN, { error: 'ok' });
    reply('eeeeeeeeeeeeeeeeeeeeeeeeee', { code: 3 });
    const lines = ignoreLines();
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('eeeeeeeeeeeeeeeeeeeeeeeeee');
    expect(lines[1]).toContain('code=3');
  });

  it('does not log the ignore line for our own topic', () => {
    const { bridge, requestId, reply } = registeredBridge();
    reply(requestId, { error: 'ok' });
    expect(bridge.isConnected).toBe(true);
    expect(ignoreLines()).toHaveLength(0);
  });

  it('stays silent for a register_response on another SN', () => {
    const { client } = registeredBridge();
    client.emit(
      'message',
      `elegoo/OTHERSN/${FOREIGN}/register_response`,
      Buffer.from(JSON.stringify({ error: 'ok' })),
    );
    expect(ignoreLines()).toHaveLength(0);
  });

  it('announces a genuine reconnection again after a drop', () => {
    const { bridge, client, connected, requestId, reply } = registeredBridge();
    reply(requestId, { error: 'ok' });
    client.emit('close'); // the connection really dropped
    expect(bridge.isConnected).toBe(false);
    reply(requestId, { error: 'ok' });
    expect(bridge.isConnected).toBe(true);
    expect(connected).toHaveBeenCalledTimes(2);
  });
});
