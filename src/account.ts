export type AccountUsage = {
  period: string;
  used: number;
  allowance: number;
  remaining: number;
};

export type DropSlots = {
  used: number;
  limit: number;
};

export type AccountInfo = {
  platform: "partner";
  tenantId: string;
  plan: "free" | "plus";
  maxParticipantLimit: number;
  maxAllocation: number | null;
  monthlyAllowance: number;
  usage: AccountUsage;
  dropSlots: DropSlots;
};

export type HealthCheckFailure =
  | "unpaired"
  | "misconfigured"
  | "unauthenticated"
  | "unavailable"
  | "unreachable"
  | "unexpected";

export type HealthCheckResult =
  | { ok: true; account: AccountInfo }
  | { ok: false; reason: HealthCheckFailure; status: number; error: string };

export type AccountSource = {
  adminOrigin: string;
  credential: () => Promise<string>;
  fetch?: typeof fetch;
};

export class AccountClient {
  readonly #source: AccountSource;

  constructor(source: AccountSource) {
    this.#source = source;
  }

  async getAccount(): Promise<HealthCheckResult> {
    const request = this.#source.fetch ?? fetch;
    let response: Response;
    try {
      response = await request(`${this.#source.adminOrigin}/admin/account`, {
        headers: {
          authorization: `Bearer ${await this.#source.credential()}`,
        },
      });
    } catch {
      return {
        ok: false,
        reason: "unreachable",
        status: 0,
        error: "drop-control admin origin could not be reached",
      };
    }
    if (response.status === 401) {
      return {
        ok: false,
        reason: "unauthenticated",
        status: 401,
        error: "pairing credential was refused",
      };
    }
    if (response.status === 502 || response.status === 503 || response.status === 504) {
      return {
        ok: false,
        reason: "unavailable",
        status: response.status,
        error: "drop-control admin origin is temporarily unavailable",
      };
    }
    if (response.status !== 200) {
      return {
        ok: false,
        reason: "unexpected",
        status: response.status,
        error: `unexpected status ${response.status} from /admin/account`,
      };
    }
    const body = (await response.json().catch(() => null)) as {
      ok?: unknown;
      account?: AccountInfo;
    } | null;
    if (body?.ok !== true || typeof body.account !== "object" || body.account === null) {
      return {
        ok: false,
        reason: "unexpected",
        status: 200,
        error: "malformed /admin/account response body",
      };
    }
    return {
      ok: true,
      account: {
        platform: body.account.platform,
        tenantId: body.account.tenantId,
        plan: body.account.plan,
        maxParticipantLimit: body.account.maxParticipantLimit,
        maxAllocation: body.account.maxAllocation,
        monthlyAllowance: body.account.monthlyAllowance,
        usage: body.account.usage,
        dropSlots: body.account.dropSlots,
      },
    };
  }
}
