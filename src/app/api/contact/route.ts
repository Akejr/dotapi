import { NextResponse } from 'next/server';
import { getContent, isLocale } from '@/content';
import { defaultLocale } from '@/content/types';
import { brand } from '@/lib/brand';
import { validateContact, type ContactPayload } from '@/lib/contact-schema';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/* -------------------------------------------------------------------------- */
/* Rate limiting                                                              */
/* -------------------------------------------------------------------------- */

const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_WINDOW = 5;

/**
 * Per-instance counter. Good enough to blunt casual abuse of a single form; a
 * multi-instance deployment should swap this for a shared store (Redis, Upstash,
 * Vercel KV) before relying on it.
 */
const hits = new Map<string, number[]>();

function isRateLimited(key: string): boolean {
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((time) => now - time < WINDOW_MS);
  recent.push(now);
  hits.set(key, recent);

  /* Opportunistic cleanup so the map cannot grow without bound. */
  if (hits.size > 5000) {
    for (const [existingKey, times] of hits) {
      if (times.every((time) => now - time >= WINDOW_MS)) hits.delete(existingKey);
    }
  }

  return recent.length > MAX_PER_WINDOW;
}

function clientKey(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for');
  const first = forwarded?.split(',')[0]?.trim();
  return first || request.headers.get('x-real-ip') || 'unknown';
}

/* -------------------------------------------------------------------------- */
/* Delivery                                                                   */
/* -------------------------------------------------------------------------- */

type Enquiry = ContactPayload & { locale: string };

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/** Header values must stay on one line. */
const singleLine = (value: string) => value.replace(/[\r\n]+/g, ' ').trim();

/**
 * Sends the enquiry as an email through Resend's REST API (no SDK, so the
 * runtime dependencies stay React and Next only). Reply-To is the visitor, so
 * answering the email answers them.
 */
async function sendWithResend(apiKey: string, payload: Enquiry): Promise<void> {
  const to = process.env.CONTACT_TO_EMAIL || brand.contactEmail;
  const from = process.env.CONTACT_FROM_EMAIL || 'DOT Business <business@dotangola.com>';
  const source = `${brand.url}/${payload.locale}#contact`;

  const rows: [string, string][] = [
    ['Company', payload.company],
    ['Name', payload.name],
    ['Email', payload.email],
    ['Business type', payload.businessType],
    ['Language', payload.locale],
  ];

  const text = [
    ...rows.map(([label, value]) => `${label}: ${value}`),
    '',
    'Message:',
    payload.message,
    '',
    `Sent from ${source}`,
  ].join('\n');

  const font = 'font-family:Arial,sans-serif;font-size:14px';
  const html = `
    <table cellpadding="6" style="border-collapse:collapse;${font}">
      ${rows
        .map(
          ([label, value]) =>
            `<tr><td style="color:#666"><strong>${label}</strong></td><td>${escapeHtml(value)}</td></tr>`,
        )
        .join('')}
    </table>
    <p style="${font}"><strong>Message</strong></p>
    <p style="${font};white-space:pre-wrap">${escapeHtml(payload.message)}</p>
    <p style="font-family:Arial,sans-serif;font-size:12px;color:#999">Sent from ${escapeHtml(source)}</p>
  `;

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      from,
      to: to
        .split(',')
        .map((address) => address.trim())
        .filter(Boolean),
      reply_to: payload.email,
      subject: singleLine(`New API enquiry: ${payload.company} (${payload.name})`),
      text,
      html,
    }),
  });

  if (!response.ok) {
    throw new Error(`Resend responded with ${response.status}: ${await response.text()}`);
  }
}

/**
 * Forwards the enquiry to whatever the deployment is wired up to.
 *
 * RESEND_API_KEY sends it as an email (see sendWithResend). Otherwise
 * CONTACT_WEBHOOK_URL posts it as JSON to a Slack/Teams/Zapier style endpoint.
 * With neither configured the submission is logged and nothing leaves the
 * server. See README.md before going live.
 */
async function deliver(payload: Enquiry): Promise<void> {
  const resendKey = process.env.RESEND_API_KEY;
  if (resendKey) {
    await sendWithResend(resendKey, payload);
    return;
  }

  const webhook = process.env.CONTACT_WEBHOOK_URL;

  if (!webhook) {
    console.warn('[contact] No RESEND_API_KEY or CONTACT_WEBHOOK_URL configured. Enquiry was not forwarded.', {
      company: payload.company,
      email: payload.email,
    });
    return;
  }

  const response = await fetch(webhook, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      source: `${brand.url}/${payload.locale}#contact`,
      receivedAt: new Date().toISOString(),
      ...payload,
    }),
  });

  if (!response.ok) {
    throw new Error(`Webhook responded with ${response.status}`);
  }
}

/* -------------------------------------------------------------------------- */
/* Handler                                                                    */
/* -------------------------------------------------------------------------- */

export async function POST(request: Request) {
  let body: Partial<ContactPayload> & { locale?: string };
  try {
    body = (await request.json()) as Partial<ContactPayload> & { locale?: string };
  } catch {
    return NextResponse.json({ ok: false, message: 'Malformed request.' }, { status: 400 });
  }

  /* Messages are returned to the browser, so answer in the visitor's language. */
  const locale = isLocale(body.locale) ? body.locale : defaultLocale;
  const copy = getContent(locale).contact;

  if (isRateLimited(clientKey(request))) {
    return NextResponse.json({ ok: false, message: copy.errors.generic }, { status: 429 });
  }

  /* Honeypot: accept and discard so bots get no signal from the response. */
  if (body.referralSource) {
    return NextResponse.json({ ok: true });
  }

  const errors = validateContact(body, copy);
  if (Object.keys(errors).length > 0) {
    return NextResponse.json({ ok: false, errors }, { status: 422 });
  }

  const payload = {
    company: String(body.company).trim(),
    name: String(body.name).trim(),
    email: String(body.email).trim(),
    businessType: String(body.businessType).trim(),
    message: String(body.message).trim(),
    locale,
  };

  try {
    await deliver(payload);
  } catch (error) {
    console.error('[contact] Delivery failed', error);
    return NextResponse.json({ ok: false, message: copy.errors.generic }, { status: 502 });
  }

  return NextResponse.json({ ok: true });
}
