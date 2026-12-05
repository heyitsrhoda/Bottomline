// What the agent remembers about a client going into a conversation, built from earlier calls and promises.
import type { Cents, ClientMemoryNotes } from './types.ts';

export interface PastCall { startedAt: string; outcome?: string; summary?: string; extracted?: { objections?: string[]; bestTime?: string | null } }
export interface PastPromise { amountCents: Cents; date: string; status: 'open' | 'kept' | 'broken' }

export function buildMemory(calls: PastCall[], promises: PastPromise[], notes: string[] = []): ClientMemoryNotes {
  const done = calls.filter((c) => c.outcome && c.summary).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return {
    lastCalls: done.slice(0, 3).map((c) => ({ at: c.startedAt, outcome: c.outcome!, summary: c.summary! })),
    unkeptPromises: promises.filter((p) => p.status === 'broken').map((p) => ({ amountCents: p.amountCents, date: p.date })),
    openPromises: promises.filter((p) => p.status === 'open').map((p) => ({ amountCents: p.amountCents, date: p.date })),
    objections: [...new Set(done.flatMap((c) => c.extracted?.objections ?? []))].slice(0, 5),
    bestTime: done.find((c) => c.extracted?.bestTime)?.extracted?.bestTime ?? null,
    notes: notes.map((n) => n.replace(/\s+/g, ' ').trim().slice(0, 400)).filter(Boolean).slice(0, 5),
  };
}

/** One paragraph to store in long-term memory (Cognee) after a call. */
export function memoryEntry(p: { clientName: string; date: string; outcome: string; summary: string; objections: string[]; bestTime: string | null }): string {
  return [`Call with ${p.clientName} on ${p.date}. Outcome: ${p.outcome.replace(/_/g, ' ')}.`, p.summary, p.objections.length ? `Objections: ${p.objections.join('; ')}.` : '', p.bestTime ? `Best time to reach them: ${p.bestTime}.` : ''].filter(Boolean).join(' ');
}
