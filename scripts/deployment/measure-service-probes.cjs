#!/usr/bin/env node
"use strict";

// MEASURED service probes for maintenance evidence. This tool performs real
// HTTP requests against the configured service endpoints and records ONLY
// what was actually observed. It never fabricates a success value: a service
// that answers 503 is recorded as 503, a refused connection is recorded as
// connection_refused. The recorded evidence is then classified fail-closed by
// maintenance-verify.cjs (ingress drain / deployment readiness domains).
//
// Usage:
//   measure-service-probes.cjs --out FILE --probe NAME=URL [--probe NAME=URL ...]
//                              [--timeout-ms 5000]
//
// Output shape (exactly what maintenance-verify classifies):
//   { "api": { "status": "http", "httpStatus": 200 }, ... }
//   { "api": { "status": "connection_refused" }, ... }
//   { "api": { "status": "timeout" }, ... }
//   { "api": { "status": "unreachable", "error": "EAI_AGAIN" }, ... }

const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const https = require("node:https");

function parseArgs(argv) {
  const args = { probes: [], timeoutMs: 5000 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out") args.out = argv[++i];
    else if (argv[i] === "--probe") {
      const spec = argv[++i];
      const eq = spec ? spec.indexOf("=") : -1;
      if (!spec || eq <= 0 || eq === spec.length - 1)
        throw new Error("PROBE_SPEC_INVALID: expected NAME=URL, got " + spec);
      args.probes.push({ name: spec.slice(0, eq), url: spec.slice(eq + 1) });
    } else if (argv[i] === "--timeout-ms") {
      const value = Number(argv[++i]);
      if (!Number.isSafeInteger(value) || value <= 0 || value > 60000)
        throw new Error("TIMEOUT_INVALID");
      args.timeoutMs = value;
    } else throw new Error("UNKNOWN_ARGUMENT:" + argv[i]);
  }
  if (!args.out || !path.isAbsolute(args.out))
    throw new Error("ABSOLUTE_OUTPUT_FILE_REQUIRED");
  if (!args.probes.length) throw new Error("AT_LEAST_ONE_PROBE_REQUIRED");
  const seen = new Set();
  for (const probe of args.probes) {
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(probe.name))
      throw new Error("PROBE_NAME_INVALID:" + probe.name);
    if (seen.has(probe.name))
      throw new Error("PROBE_NAME_DUPLICATE:" + probe.name);
    seen.add(probe.name);
    let parsed;
    try {
      parsed = new URL(probe.url);
    } catch {
      throw new Error("PROBE_URL_INVALID:" + probe.name);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      throw new Error("PROBE_URL_PROTOCOL_INVALID:" + probe.name);
  }
  return args;
}

/** Perform one measured GET request; resolves with the observed evidence. */
function measure(url, timeoutMs) {
  return new Promise((resolve) => {
    const parsed = new URL(url);
    const transport = parsed.protocol === "https:" ? https : http;
    const request = transport.get(
      url,
      {
        timeout: timeoutMs,
        headers: { "user-agent": "irexpro-maintenance-probe/1" },
      },
      (response) => {
        // Consume the body so the socket is released, then record the
        // measured status. Redirects are followed for one hop because the
        // frontends redirect unauthenticated requests to /login.
        response.resume();
        const status = response.statusCode;
        const location = response.headers.location;
        if (
          [301, 302, 303, 307, 308].includes(status) &&
          location &&
          measure.redirects < 3
        ) {
          measure.redirects += 1;
          const next = new URL(location, url).toString();
          response.once("end", () => measure(next, timeoutMs).then(resolve));
          return;
        }
        response.once("end", () =>
          resolve({ status: "http", httpStatus: Number(status) }),
        );
      },
    );
    request.on("timeout", () => {
      request.destroy(new Error("ETIMEDOUT"));
    });
    request.on("error", (error) => {
      const code = error?.code ?? error?.message ?? "UNKNOWN";
      if (code === "ETIMEDOUT" || code === "ECONNABORTED")
        resolve({ status: "timeout" });
      else if (code === "ECONNREFUSED")
        resolve({ status: "connection_refused" });
      else resolve({ status: "unreachable", error: String(code) });
    });
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const evidence = {};
  for (const probe of args.probes) {
    measure.redirects = 0;
    evidence[probe.name] = await measure(probe.url, args.timeoutMs);
  }
  fs.writeFileSync(args.out, JSON.stringify(evidence, null, 2) + "\n", {
    mode: 0o600,
  });
  process.stdout.write(
    JSON.stringify({ measured: Object.keys(evidence).length, out: args.out }) +
      "\n",
  );
}

module.exports = { parseArgs, measure };

if (require.main === module) main();
