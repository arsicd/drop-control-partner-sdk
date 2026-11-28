import { consumeAdmissionFromLocation } from "/vendor/drop-control-browser.js";

const API_ORIGIN = window.API_ORIGIN ?? "http://127.0.0.1:8791";

const state = document.getElementById("checkout-state");
const form = document.getElementById("checkout-form");
const email = document.getElementById("email");
const button = form.querySelector("button");

let planRef = "";
let admissionToken = null;

function setStatus(ok, text, kind) {
  state.className = kind ?? `status ${ok ? "ok" : "bad"}`;
  state.textContent = text;
}

async function api(path, options) {
  const response = await fetch(`${API_ORIGIN}${path}`, options);
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status, body };
}

function formatPrice(priceCents) {
  return `$${(priceCents / 100).toFixed(2)}`;
}

function showPlan(plan, quantity) {
  const perItem = `${plan.name} — ${formatPrice(plan.priceCents)}/${plan.interval}`;
  state.textContent =
    quantity > 1 ? `${perItem} × ${quantity} (${formatPrice(plan.priceCents * quantity)} total)` : perItem;
  state.className = "muted";
  form.hidden = false;
}

function refuse(text) {
  setStatus(false, text);
  form.hidden = true;
}

async function resolveFromAdmission(token) {
  const { status, body } = await api("/api/checkout/preview", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
  if (status !== 200 || body?.ok !== true) {
    refuse(body?.error ?? "This drop admission could not be verified.");
    return false;
  }
  planRef = body.plan.ref;
  showPlan(body.plan, body.quantity);
  return true;
}

async function resolveFromQuery() {
  planRef = new URLSearchParams(location.search).get("plan") ?? "";
  const { status, body } = await api("/api/plans");
  const plan =
    status === 200 && body?.ok === true
      ? body.plans.find((candidate) => candidate.ref === planRef)
      : undefined;
  if (plan === undefined) {
    refuse("Choose a plan first.");
    return false;
  }
  const availability = plan.availability ?? { kind: "direct" };
  if (availability.kind === "drop") {
    refuse("This plan is sold through a drop. Enter the drop to claim it.");
    return false;
  }
  if (availability.kind === "unavailable") {
    refuse("Purchasing is temporarily unavailable. Please try again shortly.");
    return false;
  }
  showPlan(plan, 1);
  return true;
}

async function start() {
  admissionToken = consumeAdmissionFromLocation();
  if (admissionToken !== null) {
    state.textContent = "Checking your drop admission…";
    state.className = "muted";
    await resolveFromAdmission(admissionToken);
  } else {
    await resolveFromQuery();
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    button.disabled = true;
    const payload = { planRef, email: email.value };
    if (admissionToken !== null) payload.token = admissionToken;
    const result = await api("/api/subscriptions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if ((result.status === 201 || result.status === 200) && result.body?.ok === true) {
      location.assign(`/subscription.html?id=${encodeURIComponent(result.body.subscription.id)}`);
      return;
    }
    if (result.body?.drop?.entryUrl) {
      location.assign(result.body.drop.entryUrl);
      return;
    }
    setStatus(false, result.body?.error ?? "The subscription could not be created.");
    button.disabled = false;
  });
}

start().catch(() => {
  setStatus(false, "Checkout is unavailable right now. Try reloading.");
});
