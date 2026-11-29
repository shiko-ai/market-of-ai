import { randomInt } from "node:crypto";

type PairingSession = { code: string; expiresAt: string };

export class ChannelPairing {
  private challenge?: { session: PairingSession; failures: number; seen: Set<string> };

  start(ttlMs: number): PairingSession {
    const session = {
      code: String(randomInt(1_000_000)).padStart(6, "0"),
      expiresAt: new Date(Date.now() + ttlMs).toISOString(),
    };
    this.challenge = { session, failures: 0, seen: new Set() };
    return { ...session };
  }

  get current(): PairingSession | undefined {
    const session = this.challenge?.session;
    if (!session || Date.parse(session.expiresAt) <= Date.now()) {
      this.clear();
      return;
    }
    return { ...session };
  }

  check(code: string, attemptId?: string): "accepted" | "rejected" | "inactive" {
    const session = this.current, challenge = this.challenge;
    if (!session || !challenge) return "inactive";
    if (session.code === code) return "accepted";
    if (attemptId !== undefined) {
      if (challenge.seen.has(attemptId)) return "rejected";
      challenge.seen.add(attemptId);
    }
    if (++challenge.failures === 3) this.clear();
    return "rejected";
  }

  clear() {
    this.challenge = undefined;
  }
}

export function uniqueById<T>(rows: readonly T[], senderId: (row: T) => string): T[] {
  const first = new Map<string, T>();
  for (const row of rows) {
    const id = senderId(row);
    if (!first.has(id)) first.set(id, row);
  }
  return [...first.values()];
}
