import { decodeUnverified, type AdmissionFields } from "./admission.js";
import { base64urlDecode, base64urlEncode } from "./base64url.js";
import { purposeCredential, rootSecretFromWire } from "./credentials.js";
import type { DropPhase, ProtectionItem } from "./protection.js";
import type { SettlementEventAck, SettlementKind, TokenOutcomeCode } from "./settlement.js";
import {
  generateEd25519KeyPair,
  mintAdmissionToken,
  randomRootSecret,
} from "./token-minter.js";

export type SimulatorPhase = DropPhase | "ended";

export type SimulatorOptions = {
  slug?: string;
  rootSecret?: string;
  dropId?: string;
  name?: string;
  items?: string[];
  returnUrl?: string;
  phase?: SimulatorPhase;
  quantity?: number;
  now?: () => number;
};

export type MintedTokenRecord = {
  tokenId: string;
  token: string;
  fields: AdmissionFields;
  checkoutUrl: string;
  mintedAt: number;
  status: "issued" | "converted" | "released";
  mode: "valid" | "tampered" | "foreign";
};

export type SettlementLogRecord = {
  receivedAt: number;
  eventId: string;
  kind: SettlementKind;
  events: SettlementEventAck[];
};

export type SimulatorStateSnapshot = {
  tenantId: string;
  slug: string;
  dropId: string;
  name: string;
  phase: SimulatorPhase;
  outage: boolean;
  items: string[];
  returnUrl: string;
  quantity: number;
  publicKey: string;
  mintedCount: number;
  settlementCount: number;
};

export type MintRequestOptions = {
  itemRef?: string;
  quantity?: number;
  buyerId?: string | null;
  tokenId?: string;
  mode?: "valid" | "tampered" | "foreign";
};

export type SimulatorController = {
  readonly tenantId: string;
  readonly slug: string;
  readonly rootSecret: string;
  readonly publicKey: string;
  envForOrigin(origin: string): Record<string, string>;
  getState(): SimulatorStateSnapshot;
  setPhase(phase: SimulatorPhase): void;
  setOutage(outage: boolean): void;
  setReturnUrl(returnUrl: string): void;
  setItems(items: string[]): void;
  mintToken(options?: MintRequestOptions): Promise<MintedTokenRecord>;
  getMintedTokens(): MintedTokenRecord[];
  getSettlements(): SettlementLogRecord[];
  fetch(request: Request): Promise<Response>;
};

const VALID_PHASES: ReadonlySet<string> = new Set([
  "scheduled",
  "lobby",
  "live",
  "paused",
  "ended",
]);

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#39;");
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...headers,
    },
  });
}

function html(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function parseBearer(header: string | null): string {
  if (header === null) return "";
  const match = /^Bearer[ \t]+(\S.*)$/i.exec(header.trim());
  return match?.[1] ?? "";
}

function randomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function buildCheckoutUrl(returnUrl: string, token: string): string {
  const base = returnUrl.split("#")[0];
  return `${base}#token=${token}`;
}

/**
 * Creates a pure Web-standard Drop Control Partner Contract v1 simulator.
 * Handles `/admin/account`, `/partner/{slug}/protection`, `/partner/settlement`,
 * `/lobby/{dropId}`, the local control panel (`/`), and `/__sim/*` automation routes.
 */
export async function createSimulator(
  options: SimulatorOptions = {},
): Promise<SimulatorController> {
  const slug = (options.slug ?? "local-demo").trim().toLowerCase();
  const tenantId = `partner:${slug}`;
  const rootSecret = options.rootSecret ?? randomRootSecret();
  const rootBytes = rootSecretFromWire(rootSecret);
  if (rootBytes === null) {
    throw new Error("simulator rootSecret must be 32 bytes encoded as unpadded base64url");
  }

  const now = options.now ?? Date.now;
  const dropId = options.dropId ?? "dr_local_1";
  const name = options.name ?? "Local Dev Drop";
  let items = options.items && options.items.length > 0 ? [...options.items] : ["plan:silver"];
  let returnUrl = options.returnUrl ?? "http://127.0.0.1:8790/checkout.html";
  let phase: SimulatorPhase = options.phase ?? "live";
  let outage = false;
  const defaultQuantity = Math.max(1, Math.floor(options.quantity ?? 1));

  const [keyPair, adminCredential, settlementCredential] = await Promise.all([
    generateEd25519KeyPair(),
    purposeCredential(rootBytes, "admin", tenantId),
    purposeCredential(rootBytes, "settlement", tenantId),
  ]);

  const minted = new Map<string, MintedTokenRecord>();
  const settlementLog: SettlementLogRecord[] = [];
  const appliedEvents = new Map<string, SettlementEventAck>();

  async function mintToken(req: MintRequestOptions = {}): Promise<MintedTokenRecord> {
    const mode = req.mode ?? "valid";
    const itemRef = req.itemRef ?? items[0] ?? "plan:silver";
    const quantity = Math.max(1, Math.floor(req.quantity ?? defaultQuantity));
    const tokenId = req.tokenId ?? `tok_${randomHex(8)}`;
    const issuedAt = Math.floor(now() / 1000);
    const tenant = mode === "foreign" ? "partner:foreign-tenant" : tenantId;
    const fields: AdmissionFields = {
      tenant,
      drop: dropId,
      itemRef,
      quantity,
      tokenId,
      issuedAt,
      buyerId: req.buyerId ?? null,
    };

    let token = await mintAdmissionToken(fields, keyPair.privateKey);
    if (mode === "tampered") {
      const [tag, payloadB64, sigB64] = token.split(".");
      const sigBytes = base64urlDecode(sigB64)!;
      const mutatedSig = new Uint8Array(sigBytes);
      // Flip a signature bit so tenant/drop lookup succeeds and Ed25519 verification fails with signature_invalid.
      mutatedSig[0] = mutatedSig[0] ^ 0x01;
      token = `${tag}.${payloadB64}.${base64urlEncode(mutatedSig)}`;
    }

    const record: MintedTokenRecord = {
      tokenId,
      token,
      fields,
      checkoutUrl: buildCheckoutUrl(returnUrl, token),
      mintedAt: now(),
      status: "issued",
      mode,
    };
    if (mode === "valid") {
      minted.set(tokenId, record);
    }
    return record;
  }

  function buildProtectionItems(origin: string): Record<string, ProtectionItem> {
    if (phase === "ended") return {};
    const entryUrl = `${origin}/lobby/${encodeURIComponent(dropId)}`;
    const verificationItems: Record<string, string> = {};
    for (const ref of items) {
      verificationItems[ref] = ref;
    }
    const out: Record<string, ProtectionItem> = {};
    for (const ref of items) {
      out[ref] = {
        drop: dropId,
        name,
        state: phase,
        entryUrl,
        verification: {
          alg: 2,
          publicKey: keyPair.publicKey,
          items: verificationItems,
        },
      };
    }
    return out;
  }

  function stateSnapshot(): SimulatorStateSnapshot {
    return {
      tenantId,
      slug,
      dropId,
      name,
      phase,
      outage,
      items: [...items],
      returnUrl,
      quantity: defaultQuantity,
      publicKey: keyPair.publicKey,
      mintedCount: minted.size,
      settlementCount: settlementLog.length,
    };
  }

  function handleAdminAccount(request: Request): Response {
    if (outage) {
      return json(503, { ok: false, code: "unavailable", error: "simulated outage" }, { "cache-control": "no-store" });
    }
    const bearer = parseBearer(request.headers.get("authorization"));
    if (bearer !== adminCredential) {
      return json(
        401,
        { ok: false, code: "unauthenticated", error: "invalid or non-admin credential" },
        { "cache-control": "no-store" },
      );
    }
    return json(
      200,
      {
        ok: true,
        account: {
          platform: "partner",
          tenantId,
          plan: "free",
          maxParticipantLimit: 500,
          maxAllocation: 100,
          monthlyAllowance: 1000,
          usage: { period: "local-dev", used: minted.size, allowance: 1000, remaining: Math.max(0, 1000 - minted.size) },
          dropSlots: { used: phase === "ended" ? 0 : 1, limit: 1 },
        },
      },
      { "cache-control": "no-store" },
    );
  }

  function handleProtection(requestedSlug: string, origin: string): Response {
    if (outage) {
      return json(
        503,
        { ok: false, code: "unavailable", error: "simulated outage: protection map temporarily unavailable" },
        { "cache-control": "no-store", "retry-after": "2" },
      );
    }
    if (requestedSlug.trim().toLowerCase() !== slug) {
      return json(
        404,
        { ok: false, code: "not_found", error: "no tenant with this slug" },
        { "cache-control": "no-store" },
      );
    }
    return json(
      200,
      {
        ok: true,
        version: 1,
        items: buildProtectionItems(origin),
      },
      {
        "cache-control": "no-store",
        "access-control-allow-origin": "*",
      },
    );
  }

  async function handleSettlement(request: Request): Promise<Response> {
    if (outage) {
      return json(
        503,
        { ok: false, code: "unavailable", error: "simulated outage: retry" },
        { "cache-control": "no-store" },
      );
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json(400, { ok: false, code: "invalid_request", error: "body must be valid JSON" }, { "cache-control": "no-store" });
    }
    const input = body as {
      tenant?: unknown;
      eventId?: unknown;
      kind?: unknown;
      tokens?: unknown;
    };
    if (
      typeof input.tenant !== "string" ||
      typeof input.eventId !== "string" ||
      (input.kind !== "converted" && input.kind !== "released") ||
      !Array.isArray(input.tokens) ||
      input.tokens.length === 0 ||
      input.tokens.length > 50
    ) {
      return json(400, { ok: false, code: "invalid_request", error: "tenant, eventId, kind, and 1-50 tokens are required" }, { "cache-control": "no-store" });
    }
    const eventId = input.eventId.trim();
    if (eventId.length === 0 || eventId.length > 128) {
      return json(400, { ok: false, code: "invalid_request", error: "eventId must be 1-128 characters" }, { "cache-control": "no-store" });
    }

    const bearer = parseBearer(request.headers.get("authorization"));
    if (bearer !== settlementCredential || input.tenant.trim().toLowerCase() !== slug) {
      return json(
        401,
        { ok: false, code: "unauthenticated", error: "the settlement credential or tenant was refused" },
        { "cache-control": "no-store" },
      );
    }

    const kind = input.kind;
    const uniqueTokens = [...new Set(input.tokens.filter((t): t is string => typeof t === "string").map((t) => t.trim()).filter((t) => t.length > 0))];
    const groups = new Map<string, string[]>();
    for (const raw of uniqueTokens) {
      const decoded = decodeUnverified(raw);
      if (decoded === null) continue;
      const list = groups.get(decoded.drop) ?? [];
      list.push(raw);
      groups.set(decoded.drop, list);
    }

    const events: SettlementEventAck[] = [];
    for (const [drop, dropTokens] of groups) {
      const serverEventId = `evt_${eventId}_${kind}_${drop}`;
      const prior = appliedEvents.get(serverEventId);
      if (prior !== undefined) {
        events.push(prior);
        continue;
      }
      if (drop !== dropId) {
        events.push({ eventId: serverEventId, drop, status: "rejected", tokens: [] });
        continue;
      }

      const tokenAcks: { tokenId: string | null; outcome: TokenOutcomeCode }[] = [];
      for (const raw of dropTokens) {
        const decoded = decodeUnverified(raw);
        if (decoded === null) {
          tokenAcks.push({ tokenId: null, outcome: "unknown_token" });
          continue;
        }
        const record = minted.get(decoded.tokenId);
        if (record === undefined) {
          tokenAcks.push({ tokenId: decoded.tokenId, outcome: "unknown_token" });
          continue;
        }
        if (record.status === "converted") {
          tokenAcks.push({
            tokenId: decoded.tokenId,
            outcome: kind === "converted" ? "replay" : "already_settled",
          });
          continue;
        }
        if (record.status === "released") {
          if (kind === "released") {
            tokenAcks.push({ tokenId: decoded.tokenId, outcome: "replay" });
          } else {
            tokenAcks.push({ tokenId: decoded.tokenId, outcome: "late_payment" });
          }
          continue;
        }
        record.status = kind;
        tokenAcks.push({ tokenId: decoded.tokenId, outcome: kind });
      }

      const ack: SettlementEventAck = {
        eventId: serverEventId,
        drop,
        status: "applied",
        tokens: tokenAcks,
      };
      appliedEvents.set(serverEventId, ack);
      events.push(ack);
    }

    settlementLog.push({
      receivedAt: now(),
      eventId,
      kind,
      events,
    });

    return json(200, { ok: true, eventId, kind, events }, { "cache-control": "no-store" });
  }

  function renderLobbyPage(origin: string): Response {
    const itemButtons = items
      .map(
        (ref) =>
          `<button class="btn primary" data-admit="valid" data-item="${escapeHtml(ref)}">Claim <code>${escapeHtml(ref)}</code> &amp; Continue to Checkout</button>`,
      )
      .join("\n");

    return html(
      200,
      `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(name)} — Drop Control Local Lobby</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 680px; margin: 2rem auto; padding: 0 1rem; color: #111; }
    .card { border: 1px solid #ddd; border-radius: 10px; padding: 1.25rem 1.5rem; margin: 1rem 0; background: #fff; }
    .pill { display: inline-block; padding: 0.15rem 0.6rem; border-radius: 999px; font-size: 0.85rem; font-weight: 600; background: #e8f5ee; color: #067d47; }
    .pill.warn { background: #fef3c7; color: #92400e; }
    .actions { display: grid; gap: 0.75rem; margin-top: 1rem; }
    .btn { padding: 0.7rem 1rem; border-radius: 8px; border: 1px solid #ccc; background: #f8f8f8; cursor: pointer; font-size: 0.95rem; text-align: left; }
    .btn.primary { background: #067d47; color: #fff; border-color: #067d47; font-weight: 600; }
    .btn code { background: rgba(255,255,255,0.2); padding: 0.1rem 0.35rem; border-radius: 4px; }
    .muted { color: #555; font-size: 0.9rem; }
    details { margin-top: 1rem; }
  </style>
</head>
<body>
  <p class="muted"><a href="${escapeHtml(origin)}/">Simulator Control Panel</a></p>
  <div class="card">
    <span class="pill ${phase === "live" ? "" : "warn"}">${escapeHtml(phase)}</span>
    <h1>${escapeHtml(name)}</h1>
    <p class="muted">Simulated Drop Control lobby for <code>${escapeHtml(tenantId)}</code> (<code>${escapeHtml(dropId)}</code>). Clicking claim mints a real Ed25519-signed <code>dct1</code> token and redirects to <code>${escapeHtml(returnUrl)}#token=...</code>.</p>
    <p id="status" class="muted"></p>
    <div class="actions">
      ${itemButtons}
    </div>
    <details>
      <summary class="muted">Test rejection cases (tampered / foreign token)</summary>
      <div class="actions">
        <button class="btn" data-admit="tampered" data-item="${escapeHtml(items[0] ?? "plan:silver")}">Send tampered token (expect signature_invalid)</button>
        <button class="btn" data-admit="foreign" data-item="${escapeHtml(items[0] ?? "plan:silver")}">Send foreign-tenant token (expect wrong_tenant)</button>
      </div>
    </details>
  </div>
  <script>
    const status = document.getElementById("status");
    document.querySelectorAll("[data-admit]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        status.textContent = "Minting signed dct1 admission token…";
        const res = await fetch("/lobby/${encodeURIComponent(dropId)}/admit", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ itemRef: btn.dataset.item, mode: btn.dataset.admit }),
        });
        const body = await res.json();
        if (body.ok && body.checkoutUrl) {
          location.assign(body.checkoutUrl);
        } else {
          status.textContent = body.error || "Could not mint admission.";
        }
      });
    });
  </script>
</body>
</html>`,
    );
  }

  function renderControlPanel(origin: string): Response {
    const envBlock = [
      `DC_TENANT_ID=${tenantId}`,
      `DC_ROOT_SECRET=${rootSecret}`,
      `DC_ADMIN_ORIGIN=${origin}`,
      `DC_SHOPPER_ORIGIN=${origin}`,
    ].join("\n");
    const phases: SimulatorPhase[] = ["scheduled", "lobby", "live", "paused", "ended"];
    const phaseButtons = phases
      .map(
        (p) =>
          `<button class="btn ${p === phase ? "active" : ""}" data-phase="${p}">${p}</button>`,
      )
      .join(" ");

    return html(
      200,
      `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Drop Control Local Simulator</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 820px; margin: 2rem auto; padding: 0 1rem; color: #111; }
    .card { border: 1px solid #ddd; border-radius: 10px; padding: 1.25rem 1.5rem; margin: 1rem 0; }
    pre { background: #111; color: #e5e7eb; padding: 1rem; border-radius: 8px; overflow-x: auto; font-size: 0.85rem; }
    .row { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
    .btn { padding: 0.45rem 0.85rem; border-radius: 6px; border: 1px solid #ccc; background: #fff; cursor: pointer; }
    .btn.active { background: #067d47; color: #fff; border-color: #067d47; font-weight: 600; }
    .btn.danger { background: #b42318; color: #fff; border-color: #b42318; }
    table { width: 100%; border-collapse: collapse; font-size: 0.9rem; }
    th, td { text-align: left; padding: 0.45rem 0.5rem; border-bottom: 1px solid #eee; }
    code { background: #f3f4f6; padding: 0.1rem 0.3rem; border-radius: 4px; }
  </style>
</head>
<body>
  <h1>Drop Control Local Simulator</h1>
  <div class="card">
    <h2>Partner environment</h2>
    <pre>${escapeHtml(envBlock)}</pre>
    <p>Protected items: ${items.map((i) => `<code>${escapeHtml(i)}</code>`).join(", ")} · Checkout return URL: <code>${escapeHtml(returnUrl)}</code></p>
    <p><a href="${escapeHtml(origin)}/lobby/${encodeURIComponent(dropId)}">Open mock lobby →</a></p>
  </div>
  <div class="card">
    <h2>Controls</h2>
    <div class="row">
      <span>Phase:</span>
      ${phaseButtons}
      <button class="btn ${outage ? "danger" : ""}" id="outage-btn">${outage ? "Outage: ON (503)" : "Outage: OFF"}</button>
    </div>
  </div>
  <div class="card">
    <h2>Minted tokens &amp; settlements</h2>
    <div id="activity">Loading…</div>
  </div>
  <script>
    async function refresh() {
      const res = await fetch("/__sim/status");
      const data = await res.json();
      const act = document.getElementById("activity");
      act.replaceChildren();

      const summary = document.createElement("p");
      const mintedStrong = document.createElement("strong");
      mintedStrong.textContent = String(data.state.mintedCount);
      const settledStrong = document.createElement("strong");
      settledStrong.textContent = String(data.state.settlementCount);
      summary.append(
        "Minted valid tokens: ",
        mintedStrong,
        " · Settlements received: ",
        settledStrong,
      );
      act.appendChild(summary);

      if (data.settlements.length === 0) {
        const empty = document.createElement("p");
        empty.textContent = "No settlements received yet.";
        act.appendChild(empty);
        return;
      }

      const table = document.createElement("table");
      const thead = document.createElement("thead");
      const headRow = document.createElement("tr");
      for (const label of ["Event ID", "Kind", "Outcomes"]) {
        const th = document.createElement("th");
        th.textContent = label;
        headRow.appendChild(th);
      }
      thead.appendChild(headRow);
      table.appendChild(thead);

      const tbody = document.createElement("tbody");
      for (const s of data.settlements) {
        const outcomes = s.events
          .flatMap((e) => e.tokens.map((t) => (t.tokenId || "?") + ":" + t.outcome))
          .join(", ");
        const tr = document.createElement("tr");

        const tdEvent = document.createElement("td");
        const codeEvent = document.createElement("code");
        codeEvent.textContent = String(s.eventId);
        tdEvent.appendChild(codeEvent);

        const tdKind = document.createElement("td");
        tdKind.textContent = String(s.kind);

        const tdOutcomes = document.createElement("td");
        const codeOutcomes = document.createElement("code");
        codeOutcomes.textContent = outcomes || "-";
        tdOutcomes.appendChild(codeOutcomes);

        tr.append(tdEvent, tdKind, tdOutcomes);
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      act.appendChild(table);
    }
    document.querySelectorAll("[data-phase]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await fetch("/__sim/state", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ phase: btn.dataset.phase }),
        });
        location.reload();
      });
    });
    document.getElementById("outage-btn").addEventListener("click", async () => {
      const res = await fetch("/__sim/status");
      const data = await res.json();
      await fetch("/__sim/state", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ outage: !data.state.outage }),
      });
      location.reload();
    });
    refresh();
    setInterval(refresh, 2500);
  </script>
</body>
</html>`,
    );
  }

  async function handleRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "content-type, authorization",
        },
      });
    }

    if (request.method === "GET" && path === "/") {
      return renderControlPanel(origin);
    }

    if (request.method === "GET" && path === "/admin/account") {
      return handleAdminAccount(request);
    }

    const protectionMatch = /^\/partner\/([^/]+)\/protection$/.exec(path);
    if (request.method === "GET" && protectionMatch !== null) {
      return handleProtection(decodeURIComponent(protectionMatch[1]), origin);
    }

    if (request.method === "POST" && path === "/partner/settlement") {
      return handleSettlement(request);
    }

    const lobbyMatch = /^\/lobby\/([^/]+)$/.exec(path);
    if (request.method === "GET" && lobbyMatch !== null) {
      if (decodeURIComponent(lobbyMatch[1]) !== dropId) {
        return html(404, "<h1>Unknown drop</h1>");
      }
      return renderLobbyPage(origin);
    }

    const admitMatch = /^\/lobby\/([^/]+)\/admit$/.exec(path);
    if (request.method === "POST" && admitMatch !== null) {
      if (decodeURIComponent(admitMatch[1]) !== dropId) {
        return json(404, { ok: false, error: "unknown drop" });
      }
      const body = (await request.json().catch(() => ({}))) as MintRequestOptions;
      const record = await mintToken(body);
      return json(200, {
        ok: true,
        tokenId: record.tokenId,
        token: record.token,
        checkoutUrl: record.checkoutUrl,
      });
    }

    if (request.method === "GET" && path === "/__sim/status") {
      return json(200, {
        ok: true,
        state: stateSnapshot(),
        env: {
          DC_TENANT_ID: tenantId,
          DC_ROOT_SECRET: rootSecret,
          DC_ADMIN_ORIGIN: origin,
          DC_SHOPPER_ORIGIN: origin,
        },
        minted: [...minted.values()],
        settlements: settlementLog,
      });
    }

    if (request.method === "POST" && path === "/__sim/state") {
      const body = (await request.json().catch(() => ({}))) as {
        phase?: unknown;
        outage?: unknown;
        returnUrl?: unknown;
        items?: unknown;
      };
      if (typeof body.phase === "string" && VALID_PHASES.has(body.phase)) {
        phase = body.phase as SimulatorPhase;
      }
      if (typeof body.outage === "boolean") {
        outage = body.outage;
      }
      if (typeof body.returnUrl === "string" && body.returnUrl.trim() !== "") {
        returnUrl = body.returnUrl.trim();
      }
      if (Array.isArray(body.items) && body.items.every((i) => typeof i === "string" && i.trim() !== "")) {
        items = body.items.map((i) => i.trim());
      }
      return json(200, { ok: true, state: stateSnapshot() });
    }

    if (request.method === "POST" && path === "/__sim/mint") {
      const body = (await request.json().catch(() => ({}))) as MintRequestOptions;
      const record = await mintToken(body);
      return json(200, { ok: true, ...record });
    }

    return json(404, { ok: false, code: "not_found", error: "no such route" });
  }

  return {
    tenantId,
    slug,
    rootSecret,
    publicKey: keyPair.publicKey,
    envForOrigin(origin: string) {
      const clean = origin.replace(/\/+$/, "");
      return {
        DC_TENANT_ID: tenantId,
        DC_ROOT_SECRET: rootSecret,
        DC_ADMIN_ORIGIN: clean,
        DC_SHOPPER_ORIGIN: clean,
      };
    },
    getState: stateSnapshot,
    setPhase(next: SimulatorPhase) {
      phase = next;
    },
    setOutage(next: boolean) {
      outage = next;
    },
    setReturnUrl(next: string) {
      returnUrl = next;
    },
    setItems(next: string[]) {
      items = [...next];
    },
    mintToken,
    getMintedTokens() {
      return [...minted.values()];
    },
    getSettlements() {
      return [...settlementLog];
    },
    fetch: handleRequest,
  };
}
