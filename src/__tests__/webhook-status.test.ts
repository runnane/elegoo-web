// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadWebhookStatus, renderWebhookStatus, type WebhookStatus } from '../ui/webhook-status';

const AT = '2027-01-02T12:00:00.000Z';

function render(data: WebhookStatus): HTMLElement {
  const el = document.createElement('div');
  renderWebhookStatus(el, data);
  return el;
}

describe('renderWebhookStatus', () => {
  it('says how to turn it on when it is off', () => {
    const el = render({ enabled: false, format: null, signed: false, lastDelivery: null });
    expect(el.textContent).toContain('Disabled');
    expect(el.textContent).toContain('WEBHOOK_URL');
    expect(el.querySelector('#settings-webhook-test-btn')).toBeNull();
  });

  it('shows enabled, format, signed, and Send test button before anything was sent', () => {
    const el = render({ enabled: true, format: 'discord', signed: true, lastDelivery: null });
    expect(el.textContent).toContain('Enabled');
    expect(el.textContent).toContain('Discord');
    expect(el.textContent).toContain('Signed');
    expect(el.textContent).toContain('Nothing sent since the service started');
    expect(el.querySelector('#settings-webhook-test-btn')?.textContent).toBe('Send test');
  });

  it('shows a failed delivery with its status, and an unanswered one without', () => {
    const failed = render({
      enabled: true,
      format: 'json',
      signed: false,
      lastDelivery: { at: AT, ok: false, status: 404 },
    });
    expect(failed.textContent).toContain('JSON');
    expect(failed.textContent).toContain('Not signed');
    expect(failed.textContent).toContain('Failed');
    expect(failed.textContent).toContain('HTTP 404');

    const silent = render({
      enabled: true,
      format: 'text',
      signed: false,
      lastDelivery: { at: AT, ok: false, status: null },
    });
    expect(silent.textContent).toContain('Plain text');
    expect(silent.textContent).toContain('no answer');
  });

  it('shows a delivered one', () => {
    const el = render({
      enabled: true,
      format: 'slack',
      signed: true,
      lastDelivery: { at: AT, ok: true, status: 204 },
    });
    expect(el.textContent).toContain('Slack');
    expect(el.textContent).toContain('Delivered');
    expect(el.textContent).toContain('HTTP 204');
  });

  it('escapes what the service answers', () => {
    const el = render({
      enabled: true,
      format: 'json',
      signed: true,
      lastDelivery: { at: AT, ok: false, status: '<img src=x>' as unknown as number },
    });
    expect(el.querySelector('img')).toBeNull();
    expect(el.textContent).toContain('<img src=x>');
  });
});

describe('loadWebhookStatus', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders the answer of GET /api/config/webhook', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(
          JSON.stringify({ enabled: true, format: 'discord', signed: false, lastDelivery: null }),
        ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const el = document.createElement('div');
    await loadWebhookStatus(el);
    expect(String(fetchMock.mock.calls[0][0])).toBe('/api/config/webhook');
    expect(el.textContent).toContain('Enabled');
    expect(el.textContent).toContain('Discord');
  });

  it('posts to /api/config/webhook/test when Send test is clicked and refreshes status', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, status: 204 })))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            enabled: true,
            format: 'discord',
            signed: false,
            lastDelivery: { at: AT, ok: true, status: 204 },
          }),
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const el = render({ enabled: true, format: 'discord', signed: false, lastDelivery: null });
    const btn = el.querySelector<HTMLButtonElement>('#settings-webhook-test-btn');
    btn?.click();

    await vi.waitFor(() => {
      expect(el.textContent).toContain('Delivered');
      expect(el.textContent).toContain('HTTP 204');
    });
    expect(String(fetchMock.mock.calls[0][0])).toBe('/api/config/webhook/test');
    expect(fetchMock.mock.calls[0][1]?.method).toBe('POST');
    expect(String(fetchMock.mock.calls[1][0])).toBe('/api/config/webhook');
  });

  it('shows a message when the service answers an error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 500 })),
    );
    const el = document.createElement('div');
    await loadWebhookStatus(el);
    expect(el.textContent).toContain('Could not load webhook status');
  });
});
