const API_ORIGIN = window.API_ORIGIN ?? "http://127.0.0.1:8791";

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

function el(tag, props, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (key === "className") node.className = value;
    else if (key === "href") node.href = value;
    else if (key === "text") node.textContent = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.filter((child) => child != null));
  return node;
}

function formatPrice(priceCents) {
  return `$${(priceCents / 100).toFixed(2)}`;
}

function setStatus(node, ok, text) {
  node.className = `status ${ok ? "ok" : "bad"}`;
  node.textContent = text;
}

const DROP_STATE_LABELS = {
  scheduled: "Drop scheduled",
  lobby: "Lobby open",
  live: "Drop live",
  paused: "Drop paused",
};

function renderPlanAction(plan) {
  const availability = plan.availability ?? { kind: "direct" };

  if (availability.kind === "drop") {
    return el(
      "div",
      {},
      el("p", {
        className: "status drop",
        text: `${DROP_STATE_LABELS[availability.drop.state] ?? "Drop"} — ${availability.drop.name}`,
      }),
      el("a", {
        className: "button",
        href: availability.drop.entryUrl,
        text: "Enter the drop",
      }),
    );
  }

  if (availability.kind === "unavailable") {
    return el("p", {
      className: "status bad",
      text: "Purchasing is temporarily unavailable. Please try again shortly.",
    });
  }

  return el("a", {
    className: "button",
    href: `/checkout.html?plan=${encodeURIComponent(plan.ref)}`,
    text: "Subscribe",
  });
}

function renderPlans(plans) {
  return plans.map((plan) =>
    el(
      "article",
      { className: "card" },
      el("h2", { text: plan.name }),
      el("p", { text: plan.description }),
      el(
        "p",
        { className: "price" },
        formatPrice(plan.priceCents),
        el("span", { className: "muted", text: ` / ${plan.interval}` }),
      ),
      renderPlanAction(plan),
    ),
  );
}

function renderSubscription(subscription, plan) {
  const planName = plan?.name ?? subscription.planRef;
  return el(
    "div",
    {},
    el("h2", { text: "You're subscribed" }),
    el("p", {
      className: "status ok",
      text: `${planName} is active for ${subscription.email}.`,
    }),
    el(
      "dl",
      {},
      el("dt", { text: "Subscription" }),
      el("dd", {}, el("code", { text: subscription.id })),
      el("dt", { text: "Started" }),
      el("dd", { text: new Date(subscription.createdAt).toISOString() }),
    ),
    el("p", {}, el("a", { href: "/subscriptions.html", text: "See all subscriptions" })),
  );
}

const pages = {
  async storefront(root) {
    const { status, body } = await api("/api/plans");
    if (status !== 200 || body?.ok !== true) {
      root.replaceChildren(el("p", { className: "status bad", text: "Plans are unavailable right now." }));
      return;
    }
    root.replaceChildren(...renderPlans(body.plans));
  },

  async subscribe(root) {
    const ref = new URLSearchParams(location.search).get("plan") ?? "";
    const { status, body } = await api("/api/plans");
    const plan = status === 200 && body?.ok === true
      ? body.plans.find((candidate) => candidate.ref === ref)
      : undefined;
    if (plan === undefined) {
      root.replaceChildren(
        el("p", { className: "status bad", text: "Choose a plan first." }),
        el("p", {}, el("a", { href: "/", text: "Back to plans" })),
      );
      return;
    }

    const availability = plan.availability ?? { kind: "direct" };
    if (availability.kind === "drop") {
      root.replaceChildren(
        el("h2", { text: plan.name }),
        el("p", {
          className: "status drop",
          text: `${DROP_STATE_LABELS[availability.drop.state] ?? "Drop"} — this plan is sold through a drop.`,
        }),
        el("p", {}, el("a", { className: "button", href: availability.drop.entryUrl, text: "Enter the drop" })),
        el("p", {}, el("a", { href: "/", text: "Back to plans" })),
      );
      return;
    }
    if (availability.kind === "unavailable") {
      root.replaceChildren(
        el("h2", { text: plan.name }),
        el("p", { className: "status bad", text: "Purchasing is temporarily unavailable. Please try again shortly." }),
        el("p", {}, el("a", { href: "/", text: "Back to plans" })),
      );
      return;
    }

    const statusNode = el("p", { hidden: "" });
    const email = el("input", { id: "email", type: "email", required: "", placeholder: "you@example.com" });
    const button = el("button", { className: "button", type: "submit", text: "Subscribe" });
    const form = el(
      "form",
      { className: "card" },
      el("label", { for: "email", text: "Email" }),
      email,
      el("p", {}, button),
    );

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      button.disabled = true;
      const result = await api("/api/subscriptions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ planRef: plan.ref, email: email.value }),
      });
      if ((result.status === 201 || result.status === 200) && result.body?.ok === true) {
        location.assign(`/subscription.html?id=${encodeURIComponent(result.body.subscription.id)}`);
        return;
      }
      if (result.body?.drop?.entryUrl) {
        location.assign(result.body.drop.entryUrl);
        return;
      }
      setStatus(statusNode, false, result.body?.error ?? "The subscription could not be created.");
      statusNode.hidden = false;
      button.disabled = false;
    });

    root.replaceChildren(
      el("h2", { text: `${plan.name} — ${formatPrice(plan.priceCents)}/${plan.interval}` }),
      el("p", { text: plan.description }),
      statusNode,
      form,
    );
  },

  async subscription(root) {
    const id = new URLSearchParams(location.search).get("id") ?? "";
    const [detail, plans] = await Promise.all([
      api(`/api/subscriptions/${encodeURIComponent(id)}`),
      api("/api/plans"),
    ]);
    if (detail.status !== 200 || detail.body?.ok !== true) {
      root.replaceChildren(
        el("p", { className: "status bad", text: "We could not find that subscription." }),
        el("p", {}, el("a", { href: "/", text: "Back to plans" })),
      );
      return;
    }
    const subscription = detail.body.subscription;
    const plan = plans.body?.ok === true
      ? plans.body.plans.find((candidate) => candidate.ref === subscription.planRef)
      : undefined;
    root.replaceChildren(renderSubscription(subscription, plan));
  },

  async subscriptions(root) {
    const { status, body } = await api("/api/subscriptions");
    if (status !== 200 || body?.ok !== true) {
      root.replaceChildren(el("p", { className: "status bad", text: "Subscriptions are unavailable right now." }));
      return;
    }
    if (body.subscriptions.length === 0) {
      root.replaceChildren(el("h2", { text: "Subscriptions" }), el("p", { className: "muted", text: "No subscriptions yet." }));
      return;
    }
    const rows = body.subscriptions.map((subscription) =>
      el(
        "tr",
        {},
        el("td", {}, el("a", { href: `/subscription.html?id=${encodeURIComponent(subscription.id)}` }, el("code", { text: subscription.id }))),
        el("td", { text: subscription.planRef }),
        el("td", { text: subscription.email }),
        el("td", { className: "muted", text: new Date(subscription.createdAt).toISOString() }),
      ),
    );
    root.replaceChildren(
      el("h2", { text: "Subscriptions" }),
      el(
        "table",
        { className: "table" },
        el("thead", {}, el("tr", {}, el("th", { text: "Id" }), el("th", { text: "Plan" }), el("th", { text: "Email" }), el("th", { text: "Started" }))),
        el("tbody", {}, ...rows),
      ),
    );
  },
};

const root = document.querySelector("[data-page]");
const page = root === null ? undefined : pages[root.dataset.page];
if (page === undefined) {
  if (root !== null) root.textContent = "Unknown page.";
} else {
  page(root).catch(() => {
    root.replaceChildren(el("p", { className: "status bad", text: "Something went wrong. Try reloading." }));
  });
}
