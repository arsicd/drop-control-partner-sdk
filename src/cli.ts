#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { formatDoctorReport, parseEnvText, runDoctor } from "./doctor.js";
import type { SimulatorPhase } from "./simulator.js";
import { startSimulator } from "./testing.js";

const VERSION = (
  JSON.parse(
    readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"),
  ) as { version: string }
).version;
const VALID_PHASES: ReadonlySet<string> = new Set([
  "scheduled",
  "lobby",
  "live",
  "paused",
  "ended",
]);

function printHelp(): void {
  process.stdout.write(`drop-control v${VERSION} — Drop Control partner DX CLI

Usage:
  drop-control doctor [options]
  drop-control dev [options]

Commands:
  doctor    Verify DC_TENANT_ID, DC_ROOT_SECRET, /admin/account, and /partner/<slug>/protection
  dev       Start a local Drop Control simulator with real Ed25519 dct1 signing & mock lobby

Doctor options:
  --env-file <path>    Load environment variables from a .env file (default: .env if present)
  --json               Print structured JSON report instead of checklist text

Dev simulator options:
  --port <number>      Port to listen on (default: 8787)
  --host <address>     Host to bind to (default: 127.0.0.1)
  --slug <slug>        Partner tenant slug (default: local-demo)
  --secret <b64url>    Fixed 32-byte base64url root secret (default: generated)
  --drop <id>          Drop identifier (default: dr_local_1)
  --name <title>       Drop display name (default: "Local Dev Drop")
  --item <itemRef>     Protected item ref; repeat for multiple items (default: plan:silver)
  --return-url <url>   Checkout return URL (default: http://127.0.0.1:8790/checkout.html)
  --phase <phase>      Initial phase: scheduled | lobby | live | paused | ended (default: live)
  --quantity <number>  Default minted token quantity (default: 1)

Examples:
  drop-control dev --item plan:silver --return-url http://127.0.0.1:8790/checkout.html
  drop-control doctor --env-file .env
`);
}

function nextValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`missing value for ${flag}`);
  }
  return value;
}

async function runDoctorCommand(args: string[]): Promise<number> {
  let envFile: string | null = null;
  let asJson = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      printHelp();
      return 0;
    }
    if (arg === "--json") {
      asJson = true;
      continue;
    }
    if (arg === "--env-file") {
      envFile = nextValue(args, i, "--env-file");
      i += 1;
      continue;
    }
    throw new Error(`unknown option for doctor: ${arg}`);
  }

  let fileEnv: Record<string, string> = {};
  if (envFile !== null) {
    if (!existsSync(envFile)) {
      process.stderr.write(`Error: env file not found: ${envFile}\n`);
      return 1;
    }
    fileEnv = parseEnvText(readFileSync(envFile, "utf8"));
  } else if (existsSync(".env")) {
    fileEnv = parseEnvText(readFileSync(".env", "utf8"));
  }

  // Explicit process.env overrides .env file values.
  const mergedEnv: Record<string, string | undefined> = { ...fileEnv, ...process.env };
  const report = await runDoctor(mergedEnv);

  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatDoctorReport(report)}\n`);
  }
  return report.ok ? 0 : 1;
}

async function runDevCommand(args: string[]): Promise<number> {
  let port = 8787;
  let host = "127.0.0.1";
  let slug = "local-demo";
  let rootSecret: string | undefined;
  let dropId = "dr_local_1";
  let name = "Local Dev Drop";
  const items: string[] = [];
  let returnUrl = "http://127.0.0.1:8790/checkout.html";
  let phase: SimulatorPhase = "live";
  let quantity = 1;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      printHelp();
      return 0;
    }
    if (arg === "--port") {
      port = Number(nextValue(args, i, "--port"));
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error("--port must be an integer between 0 and 65535");
      }
      i += 1;
      continue;
    }
    if (arg === "--host") {
      host = nextValue(args, i, "--host");
      i += 1;
      continue;
    }
    if (arg === "--slug") {
      slug = nextValue(args, i, "--slug");
      i += 1;
      continue;
    }
    if (arg === "--secret") {
      rootSecret = nextValue(args, i, "--secret");
      i += 1;
      continue;
    }
    if (arg === "--drop") {
      dropId = nextValue(args, i, "--drop");
      i += 1;
      continue;
    }
    if (arg === "--name") {
      name = nextValue(args, i, "--name");
      i += 1;
      continue;
    }
    if (arg === "--item") {
      items.push(nextValue(args, i, "--item"));
      i += 1;
      continue;
    }
    if (arg === "--return-url") {
      returnUrl = nextValue(args, i, "--return-url");
      i += 1;
      continue;
    }
    if (arg === "--phase") {
      const value = nextValue(args, i, "--phase");
      if (!VALID_PHASES.has(value)) {
        throw new Error(`--phase must be one of: ${[...VALID_PHASES].join(", ")}`);
      }
      phase = value as SimulatorPhase;
      i += 1;
      continue;
    }
    if (arg === "--quantity") {
      quantity = Number(nextValue(args, i, "--quantity"));
      if (!Number.isInteger(quantity) || quantity < 1) {
        throw new Error("--quantity must be a positive integer");
      }
      i += 1;
      continue;
    }
    throw new Error(`unknown option for dev: ${arg}`);
  }

  const running = await startSimulator({
    host,
    port,
    slug,
    rootSecret,
    dropId,
    name,
    items: items.length > 0 ? items : ["plan:silver"],
    returnUrl,
    phase,
    quantity,
  });

  const state = running.controller.getState();
  process.stdout.write(`Drop Control Local Simulator running at ${running.origin}\n\n`);
  process.stdout.write(`Control panel: ${running.origin}/\n`);
  process.stdout.write(`Mock lobby:    ${running.origin}/lobby/${encodeURIComponent(state.dropId)}\n`);
  process.stdout.write(`Protected:     ${state.items.join(", ")} (phase: ${state.phase})\n`);
  process.stdout.write(`Return URL:    ${state.returnUrl}\n\n`);
  process.stdout.write("Export these environment variables for your storefront backend:\n");
  for (const [key, value] of Object.entries(running.env)) {
    process.stdout.write(`  export ${key}=${value}\n`);
  }
  process.stdout.write("\nPress Ctrl+C to stop.\n");

  const shutdown = (): void => {
    running
      .close()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // Keep process alive until signal.
  await new Promise<void>(() => {});
  return 0;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];

  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    printHelp();
    return;
  }
  if (command === "--version" || command === "-v") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  try {
    if (command === "doctor") {
      process.exitCode = await runDoctorCommand(args.slice(1));
      return;
    }
    if (command === "dev") {
      process.exitCode = await runDevCommand(args.slice(1));
      return;
    }
    process.stderr.write(`Unknown command: ${command}\nRun \`drop-control --help\` for usage.\n`);
    process.exitCode = 1;
  } catch (error) {
    process.stderr.write(
      `Error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}

void main();
