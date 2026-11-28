export type SettlementKind = "converted" | "released";

export type TokenOutcomeCode =
  | "converted"
  | "released"
  | "replay"
  | "late_payment"
  | "already_settled"
  | "unknown_token";

export type TokenOutcome = {
  tokenId: string | null;
  outcome: TokenOutcomeCode;
};

export type SettlementEventAck = {
  eventId: string;
  drop: string;
  status: "applied" | "rejected";
  tokens: TokenOutcome[];
};

export type SettlementFailure =
  | "unauthenticated"
  | "refused"
  | "unavailable"
  | "unreachable";

export type SettlementResult =
  | { ok: true; tokens: TokenOutcome[]; events: SettlementEventAck[] }
  | { ok: false; reason: SettlementFailure; retryable: boolean };

export type SettlementSource = {
  adminOrigin: string;
  slug: string;
  credential: () => Promise<string>;
  fetch?: typeof fetch;
};

export class SettlementClient {
  readonly #source: SettlementSource;

  constructor(source: SettlementSource) {
    this.#source = source;
  }

  async settleOnce(input: {
    eventId: string;
    kind: SettlementKind;
    tokens: string[];
  }): Promise<SettlementResult> {
    const request = this.#source.fetch ?? fetch;
    let response: Response;
    try {
      response = await request(`${this.#source.adminOrigin}/partner/settlement`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${await this.#source.credential()}`,
        },
        body: JSON.stringify({
          tenant: this.#source.slug,
          eventId: input.eventId,
          kind: input.kind,
          tokens: input.tokens,
        }),
      });
    } catch {
      return { ok: false, reason: "unreachable", retryable: true };
    }
    if (response.status === 401) {
      return { ok: false, reason: "unauthenticated", retryable: false };
    }
    if (response.status === 502 || response.status === 503 || response.status === 504) {
      return { ok: false, reason: "unavailable", retryable: true };
    }
    if (response.status !== 200) {
      return { ok: false, reason: "refused", retryable: false };
    }
    const body = (await response.json().catch(() => null)) as {
      ok?: boolean;
      events?: SettlementEventAck[];
    } | null;
    if (body?.ok !== true) {
      return { ok: false, reason: "refused", retryable: false };
    }
    const events = Array.isArray(body.events) ? body.events : [];
    return {
      ok: true,
      events,
      tokens: events.flatMap((event) => event.tokens ?? []),
    };
  }

  async settle(
    input: { eventId: string; kind: SettlementKind; tokens: string[] },
    options: { attempts?: number; delayMs?: number } = {},
  ): Promise<SettlementResult> {
    const attempts = Math.max(1, options.attempts ?? 3);
    const delayMs = options.delayMs ?? 250;
    let last: SettlementResult = { ok: false, reason: "unreachable", retryable: true };
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      last = await this.settleOnce(input);
      if (last.ok || !last.retryable) return last;
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
      }
    }
    return last;
  }
}
