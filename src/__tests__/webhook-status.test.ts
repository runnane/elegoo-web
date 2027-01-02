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
    const el = render({ enabled: false, signed: false, lastDelivery: null });
    expect(el.textContent).toContain('Disabled');
    expect(el.textContent).toContain('WEBHOOK_URL');
  });

  it('shows enabled and signed before anything was sent', () => {
    const el = render({ enabled: true, signed: true, lastDelivery: null });
    expect(el.textContent).toContain('Enabled');
    expect(el.textContent).toContain('Signed');
    expect(el.textContent).toContain('Nothing sent since the service started');
  });

  it('shows a failed delivery with its status, and an unanswered one without', () => {
    const failed = render({
      enabled: true,
      signed: false,
      lastDelivery: { at: AT, ok: false, status: 404 },
    });
    expect(failed.textContent).toContain('Not signed');
    expect(failed.textContent).toContain('Failed');
    expect(failed.textContent).toContain('HTTP 404');

    const silent = render({
      enabled: true,
      signed: false,
      lastDelivery: { at: AT, ok: false, status: null },
    });
    expect(silent.textContent).toContain('no answer');
  });

  it('shows a delivered one', () => {
    const el = render({
      enabled: true,
      signed: true,
      lastDelivery: { at: AT, ok: true, status: 204 },
    });
    expect(el.textContent).toContain('Delivered');
    expect(el.textContent).toContain('HTTP 204');
  });

  it('escapes what the service answers', () => {
    const el = render({
      enabled: true,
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
        new Response(JSON.stringify({ enabled: true, signed: false, lastDelivery: null })),
    );
    vi.stubGlobal('fetch', fetchMock);
    const el = document.createElement('div');
    await loadWebhookStatus(el);
    expect(String(fetchMock.mock.calls[0][0])).toBe('/api/config/webhook');
    expect(el.textContent).toContain('Enabled');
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
