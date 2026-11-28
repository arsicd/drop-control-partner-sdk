import http from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createDropControl } from "@drop-control/partner";

const CATALOG = [
  { ref: "plan:silver", name: "Silver Plan", price: "$12/mo" },
  { ref: "plan:gold", name: "Gold Plan", price: "$29/mo" },
];

const BROWSER_HELPER_JS = readFileSync(
  fileURLToPath(import.meta.resolve("@drop-control/partner/browser")),
  "utf8",
);

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function itemByRef(ref) {
  return CATALOG.find((item) => item.ref === ref);
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let raw = "";
    request.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 32_768) {
        request.destroy();
        reject(new Error("request body too large"));
      }
    });
    request.on("end", () => {
      try {
        resolve(raw.trim() === "" ? {} : JSON.parse(raw));
      } catch {
        reject(new Error("invalid JSON"));
      }
    });
    request.on("error", reject);
  });
}

function sendJson(response, status, body) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(body));
}

function sendHtml(response, status, body) {
  response.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(body);
}

function renderStorefront(protection) {
  const cards = CATALOG.map((item) => {
    const protectedItem =
      protection.mode === "ready" || protection.mode === "stale"
        ? protection.items[item.ref]
        : undefined;

    let actionHtml;
    if (protectedItem !== undefined) {
      actionHtml = `
        <p class="pill">Drop: ${escapeHtml(protectedItem.state)}</p>
        <p><a class="btn primary" href="${escapeHtml(protectedItem.entryUrl)}">Enter the drop</a></p>
      `;
    } else if (
      protection.mode === "stale" ||
      protection.mode === "unavailable" ||
      protection.mode === "misconfigured"
    ) {
      actionHtml = `<p class="muted">Temporarily unavailable — please try again shortly.</p>`;
    } else {
      actionHtml = `<p><a class="btn" href="/checkout.html?item=${encodeURIComponent(item.ref)}">Buy directly (${escapeHtml(item.price)})</a></p>`;
    }

    return `<section class="card">
      <h2>${escapeHtml(item.name)}</h2>
      <p class="muted"><code>${escapeHtml(item.ref)}</code> · ${escapeHtml(item.price)}</p>
      ${actionHtml}
    </section>`;
  }).join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Minimal Storefront — Drop Control Example</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 640px; margin: 2rem auto; padding: 0 1rem; }
    .card { border: 1px solid #ddd; border-radius: 10px; padding: 1.25rem; margin: 1rem 0; }
    .btn { display: inline-block; padding: 0.55rem 0.95rem; border-radius: 6px; border: 1px solid #ccc; text-decoration: none; color: #111; }
    .btn.primary { background: #067d47; border-color: #067d47; color: #fff; font-weight: 600; }
    .pill { display: inline-block; padding: 0.15rem 0.55rem; border-radius: 999px; background: #e8f5ee; color: #067d47; font-size: 0.85rem; font-weight: 600; }
    .muted { color: #555; font-size: 0.9rem; }
  </style>
</head>
<body>
  <h1>Minimal Storefront</h1>
  <p class="muted">Protection mode: <code>${escapeHtml(protection.mode)}</code></p>
  ${cards}
</body>
</html>`;
}

function renderCheckout() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Checkout — Minimal Storefront</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 560px; margin: 2rem auto; padding: 0 1rem; }
    .card { border: 1px solid #ddd; border-radius: 10px; padding: 1.25rem; margin: 1rem 0; }
    label { display: block; margin: 0.75rem 0 0.25rem; font-weight: 600; }
    input { width: 100%; padding: 0.5rem; box-sizing: border-box; }
    button { margin-top: 1rem; padding: 0.6rem 1rem; border-radius: 6px; border: 0; background: #067d47; color: #fff; font-weight: 600; cursor: pointer; }
    .muted { color: #555; font-size: 0.9rem; }
    .error { color: #b42318; }
  </style>
</head>
<body>
  <p><a href="/">← Back to storefront</a></p>
  <div class="card">
    <h1>Checkout</h1>
    <p id="item-summary" class="muted">Loading item…</p>
    <form id="checkout-form">
      <label for="email">Email</label>
      <input id="email" type="email" required placeholder="shopper@example.com" />
      <button type="submit">Complete purchase</button>
    </form>
    <p id="result" class="muted"></p>
  </div>
  <script type="module">
    // In a bundled app, import from "@drop-control/partner/browser".
    import { consumeAdmissionFromLocation } from "/vendor/drop-control-browser.js";

    const admissionToken = consumeAdmissionFromLocation();
    let itemRef = new URLSearchParams(location.search).get("item") || "";

    const summary = document.getElementById("item-summary");
    const result = document.getElementById("result");

    async function init() {
      if (admissionToken) {
        // Resolve the admitted item server-side so returnUrl needs no ?item= param.
        const res = await fetch("/api/checkout/preview", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ admissionToken }),
        });
        const data = await res.json();
        if (!data.ok) {
          summary.textContent = data.error || "Admission could not be verified.";
          summary.className = "error";
          return;
        }
        itemRef = data.item.ref;
        summary.textContent = "Drop admission verified for " + data.item.name + " (" + data.item.price + ") · qty " + data.quantity;
      } else if (itemRef) {
        summary.textContent = "Direct purchase: " + itemRef;
      } else {
        summary.textContent = "No item selected.";
      }
    }

    document.getElementById("checkout-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      result.textContent = "Submitting…";
      result.className = "muted";
      const email = document.getElementById("email").value;
      const res = await fetch("/api/orders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          itemRef: itemRef || undefined,
          email,
          admissionToken: admissionToken || undefined,
        }),
      });
      const data = await res.json();
      if (!data.ok) {
        result.textContent = "Refused (" + data.code + "): " + data.error;
        result.className = "error";
        return;
      }
      result.textContent =
        "Order " + data.order.id + " confirmed for " + data.order.itemRef +
        (data.replayed ? " (idempotent replay)" : "") +
        (data.settlement ? " · settlement: " + data.settlement : "");
    });

    void init();
  </script>
</body>
</html>`;
}

/**
 * Creates the minimal storefront HTTP server. Exported for automated testing.
 */
export function createMinimalStorefrontServer(env = process.env, options = {}) {
  const dc = createDropControl(env, options);
  const ordersById = new Map();
  const ordersByTokenId = new Map();

  function createOrder(itemRef, email, tokenId = null) {
    if (tokenId !== null && ordersByTokenId.has(tokenId)) {
      return { order: ordersByTokenId.get(tokenId), replayed: true };
    }
    const order = {
      id: `ord_${randomBytes(6).toString("hex")}`,
      itemRef,
      email,
      tokenId,
      createdAt: Date.now(),
    };
    ordersById.set(order.id, order);
    if (tokenId !== null) ordersByTokenId.set(tokenId, order);
    return { order, replayed: false };
  }

  return http.createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");

    if (request.method === "GET" && url.pathname === "/") {
      const protection = await dc.getProtection();
      sendHtml(response, 200, renderStorefront(protection));
      return;
    }

    if (request.method === "GET" && url.pathname === "/checkout.html") {
      sendHtml(response, 200, renderCheckout());
      return;
    }

    if (request.method === "GET" && url.pathname === "/vendor/drop-control-browser.js") {
      response.writeHead(200, {
        "content-type": "text/javascript; charset=utf-8",
        "cache-control": "public, max-age=300",
      });
      response.end(BROWSER_HELPER_JS);
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/health") {
      const health = dc.isPaired ? await dc.healthCheck() : null;
      sendJson(response, 200, { ok: true, status: dc.status, health });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/checkout/preview") {
      let body;
      try {
        body = await readJsonBody(request);
      } catch (error) {
        sendJson(response, 400, { ok: false, code: "invalid_json", error: error.message });
        return;
      }
      if (typeof body.admissionToken !== "string" || body.admissionToken.trim() === "") {
        sendJson(response, 400, { ok: false, code: "missing_token", error: "admissionToken is required" });
        return;
      }
      const verified = await dc.verifyAdmission(body.admissionToken.trim());
      if (!verified.ok) {
        sendJson(response, 403, { ok: false, code: verified.reason, error: verified.error });
        return;
      }
      const item = itemByRef(verified.admission.itemRef);
      if (item === undefined) {
        sendJson(response, 404, { ok: false, code: "unknown_item", error: "admitted item is not sold here" });
        return;
      }
      sendJson(response, 200, {
        ok: true,
        item,
        quantity: verified.admission.quantity,
      });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/orders") {
      let body;
      try {
        body = await readJsonBody(request);
      } catch (error) {
        sendJson(response, 400, { ok: false, code: "invalid_json", error: error.message });
        return;
      }
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      if (!email.includes("@")) {
        sendJson(response, 400, { ok: false, code: "invalid_email", error: "valid email is required" });
        return;
      }

      const admissionToken =
        typeof body.admissionToken === "string" && body.admissionToken.trim() !== ""
          ? body.admissionToken.trim()
          : null;
      const requestedItemRef =
        typeof body.itemRef === "string" && body.itemRef.trim() !== ""
          ? body.itemRef.trim()
          : undefined;

      // Path A: Checkout with a Drop Control admission token (verified offline).
      if (admissionToken !== null) {
        const verified = await dc.verifyAdmission(admissionToken, {
          expectedItemRef: requestedItemRef,
          expectedQuantity: 1,
        });

        if (!verified.ok) {
          // If the drop ended while the shopper was on checkout, fall back to a normal
          // direct purchase check rather than stranding a shopper on an open item.
          if (verified.reason === "drop_not_found" && requestedItemRef !== undefined) {
            const direct = await dc.canBuyDirectly(requestedItemRef);
            if (direct.allowed && itemByRef(requestedItemRef) !== undefined) {
              const { order } = createOrder(requestedItemRef, email);
              sendJson(response, 201, { ok: true, order, replayed: false, settlement: "not_required" });
              return;
            }
          }
          sendJson(response, 403, { ok: false, code: verified.reason, error: verified.error });
          return;
        }

        const item = itemByRef(verified.admission.itemRef);
        if (item === undefined) {
          sendJson(response, 404, { ok: false, code: "unknown_item", error: "admitted item is not sold here" });
          return;
        }

        // 1. Idempotent grant keyed by verified.admission.tokenId.
        const { order, replayed } = createOrder(item.ref, email, verified.admission.tokenId);

        // 2. Report settlement — never fail or roll back the order if Drop Control is unreachable.
        let settlementStatus = "skipped";
        if (!replayed) {
          const settlement = await dc.settle({
            eventId: `converted-${verified.admission.tokenId}`,
            kind: "converted",
            tokens: [admissionToken],
          });
          settlementStatus = settlement.ok
            ? (settlement.tokens[0]?.outcome ?? "applied")
            : `pending:${settlement.reason}`;
        }

        sendJson(response, replayed ? 200 : 201, {
          ok: true,
          order,
          replayed,
          settlement: settlementStatus,
        });
        return;
      }

      // Path B: Direct purchase without an admission token (fail closed).
      if (requestedItemRef === undefined || itemByRef(requestedItemRef) === undefined) {
        sendJson(response, 400, { ok: false, code: "unknown_item", error: "valid itemRef is required" });
        return;
      }
      const direct = await dc.canBuyDirectly(requestedItemRef);
      if (!direct.allowed) {
        const status = direct.reason === "protected" ? 403 : 503;
        sendJson(response, status, {
          ok: false,
          code: direct.reason,
          error:
            direct.reason === "protected"
              ? "this item is currently behind a drop"
              : "protection status could not be confirmed; direct purchases are paused",
          entryUrl: direct.reason === "protected" ? direct.item.entryUrl : undefined,
        });
        return;
      }

      const { order } = createOrder(requestedItemRef, email);
      sendJson(response, 201, { ok: true, order, replayed: false });
      return;
    }

    sendJson(response, 404, { ok: false, code: "not_found", error: "no such route" });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 8790);
  const server = createMinimalStorefrontServer(process.env);
  server.listen(port, "127.0.0.1", () => {
    process.stdout.write(`Minimal storefront running at http://127.0.0.1:${port}/\n`);
  });
}
