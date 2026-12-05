import type { Cents } from './types.ts';

export const DAY_MS = 86_400_000;

export function percentOff(amountCents: Cents, percent: number): Cents {
  return Math.round((amountCents * (100 - percent)) / 100);
}

export function percentOf(amountCents: Cents, percent: number): Cents {
  return Math.round((amountCents * percent) / 100);
}

export function formatMoney(cents: Cents): string {
  const dollars = cents / 100;
  return '$' + dollars.toLocaleString('en-US', {
    minimumFractionDigits: Number.isInteger(dollars) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

export function addHours(now: Date, hours: number): string {
  return new Date(now.getTime() + hours * 3_600_000).toISOString();
}

/** "Friday, Dec 12 at 5:00 PM" in the owner's time zone. */
export function formatDeadline(iso: string, timeZone = 'America/New_York'): string {
  const d = new Date(iso);
  const day = d.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone });
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone });
  return `${day} at ${time}`;
}
