// External services. Each one falls back to a safe local mode when its key is missing,
// so the demo runs end to end even before every account is set up.
import Anthropic from '@anthropic-ai/sdk';
import Stripe from 'stripe';
import { Resend } from 'resend';

export const env = {
  port: Number(process.env.PORT ?? 3000),
  publicUrl: (process.env.PUBLIC_URL ?? `http://localhost:${process.env.PORT ?? 3000}`).replace(/\/$/, ''),
  demoEmail: process.env.DEMO_CLIENT_EMAIL ?? '',
  emailFrom: process.env.EMAIL_FROM ?? 'Fieldnote Studio <onboarding@resend.dev>',
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET ?? '',
  timeZone: process.env.TIME_ZONE ?? 'America/New_York',
};

const hasAnthropic = Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
export const anthropic = hasAnthropic ? new Anthropic() : null;

const stripeKey = process.env.STRIPE_SECRET_KEY ?? '';
if (stripeKey.startsWith('sk_live_')) throw new Error('Refusing to start with a LIVE Stripe key. Use a test key (sk_test_...).');
export const stripe = stripeKey ? new Stripe(stripeKey) : null;

export const resend = process.env.RESEND_API_KEY && env.demoEmail ? new Resend(process.env.RESEND_API_KEY) : null;

export const modes = () => ({
  claude: anthropic ? 'live' : 'template',
  stripe: stripe ? 'test mode' : 'simulated',
  email: resend ? 'Resend' : 'outbox only',
  webhook: env.stripeWebhookSecret ? 'on' : 'off (confirmed on return)',
});

/** Ask Claude for an email draft. Returns null if unavailable, refused or failed, so callers fall back to the template. */
export async function writeWithClaude(prompt: { system: string; user: string }): Promise<string | null> {
  if (!anthropic) return null;
  try {
    const msg = await anthropic.beta.messages.create({
      model: 'claude-opus-5-5',
      max_tokens: 4000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'low' },
      system: prompt.system,
      messages: [{ role: 'user', content: prompt.user }],
    } as any);
    if (msg.stop_reason === 'refusal') return null;
    const text = msg.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n').trim();
    return text || null;
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) console.warn('[claude] rate limited, using template');
    else if (err instanceof Anthropic.APIError) console.warn(`[claude] API error ${err.status}: ${err.message}`);
    else console.warn('[claude] failed:', (err as Error).message);
    return null;
  }
}

export async function sendEmail(to: string, subject: string, text: string): Promise<{ ok: boolean; note?: string }> {
  if (!resend) return { ok: false, note: 'No RESEND_API_KEY / DEMO_CLIENT_EMAIL: saved to the outbox only.' };
  const html = `<div style="font:15px/1.6 -apple-system,Segoe UI,Arial,sans-serif;color:#1A1A1A;max-width:560px">${text
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/(https?:\/\/[^\s]+)/g, '<a href="$1" style="display:inline-block;background:#2EAD6B;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:600;margin:6px 0">Pay securely</a>')
    .replace(/\n/g, '<br>')}</div>`;
  const { error } = await resend.emails.send({ from: env.emailFrom, to, subject, text, html });
  return error ? { ok: false, note: `Resend error: ${error.message}` } : { ok: true };
}
