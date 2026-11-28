import http from "node:http";
import {
  createSimulator,
  type SimulatorController,
  type SimulatorOptions,
} from "./simulator.ts";

export {
  encodeAdmissionPayload,
  generateEd25519KeyPair,
  mintAdmissionToken,
  randomRootSecret,
  type MintAdmissionFields,
  type SigningKeyPair,
} from "./token-minter.ts";
export {
  formatDoctorReport,
  parseEnvText,
  runDoctor,
  type DoctorCheck,
  type DoctorCheckStatus,
  type DoctorOptions,
  type DoctorReport,
} from "./doctor.ts";
export {
  createSimulator,
  type MintedTokenRecord,
  type MintRequestOptions,
  type SettlementLogRecord,
  type SimulatorController,
  type SimulatorOptions,
  type SimulatorPhase,
  type SimulatorStateSnapshot,
} from "./simulator.ts";

export type StartSimulatorOptions = SimulatorOptions & {
  port?: number;
  host?: string;
};

export type RunningSimulator = {
  readonly host: string;
  readonly port: number;
  readonly origin: string;
  readonly env: Record<string, string>;
  readonly controller: SimulatorController;
  close(): Promise<void>;
};

const MAX_BODY_BYTES = 262_144;

function readRequestBody(request: http.IncomingMessage): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    request.on("data", (chunk) => {
      const bytes =
        typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
      total += bytes.length;
      if (total > MAX_BODY_BYTES) {
        request.destroy();
        reject(new Error("request body too large"));
        return;
      }
      chunks.push(bytes);
    });
    request.on("end", () => {
      const out = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
      }
      resolve(out);
    });
    request.on("error", reject);
  });
}

/**
 * Starts a local HTTP Drop Control Partner Contract v1 simulator on `host:port` (defaults to
 * `127.0.0.1` and ephemeral port `0`). Suitable for automated E2E tests and local development.
 */
export async function startSimulator(
  options: StartSimulatorOptions = {},
): Promise<RunningSimulator> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 0;
  const controller = await createSimulator(options);

  let boundPort = requestedPort;

  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method ?? "GET";
      const origin = `http://${host}:${boundPort}`;
      const url = new URL(req.url ?? "/", origin);
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === "string") {
          headers.set(key, value);
        } else if (Array.isArray(value)) {
          headers.set(key, value.join(", "));
        }
      }
      const hasBody = method !== "GET" && method !== "HEAD";
      const bodyBytes = hasBody ? await readRequestBody(req) : undefined;
      const webRequest = new Request(url.toString(), {
        method,
        headers,
        body:
          bodyBytes !== undefined && bodyBytes.length > 0
            ? (bodyBytes as BodyInit)
            : undefined,
      });

      const webResponse = await controller.fetch(webRequest);
      const responseHeaders: Record<string, string> = {};
      webResponse.headers.forEach((value, key) => {
        responseHeaders[key] = value;
      });
      res.writeHead(webResponse.status, responseHeaders);
      const responseBuffer = new Uint8Array(await webResponse.arrayBuffer());
      res.end(responseBuffer);
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: false,
          code: "simulator_error",
          error: error instanceof Error ? error.message : "unexpected simulator error",
        }),
      );
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.on("error", reject);
    server.listen(requestedPort, host, () => {
      const addr = server.address();
      if (addr !== null && typeof addr === "object") {
        boundPort = addr.port;
      }
      resolve();
    });
  });

  const origin = `http://${host}:${boundPort}`;
  return {
    host,
    port: boundPort,
    origin,
    env: controller.envForOrigin(origin),
    controller,
    close(): Promise<void> {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
