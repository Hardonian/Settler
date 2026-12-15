#!/usr/bin/env node
/**
 * Hybrid Post-Quantum TLS 1.3 (`X25519MLKEM768`) Verification Probe
 *
 * Uses native Node.js 24+ / OpenSSL 3.5+ TLS client to inspect whether
 * production endpoints (Edge, API, Supabase, Redis) negotiate TLS 1.3 with
 * hybrid post-quantum key exchange (`X25519MLKEM768`) to defend against
 * Harvest-Now-Decrypt-Later (HNDL) wire interception.
 *
 * Usage:
 *   node scripts/verify-pq-tls.mjs --host=settler.dev --host=api.settler.dev
 *   node scripts/verify-pq-tls.mjs --strict-pqc --host=cloudflare.com
 */

import tls from "node:tls";
import { URL } from "node:url";

const args = process.argv.slice(2);
const strictPqc = args.includes("--strict-pqc");
const timeoutMs = 8000;

function extractHostPort(raw) {
  if (!raw) return null;
  try {
    if (raw.includes("://")) {
      const parsed = new URL(raw);
      return {
        host: parsed.hostname,
        port: Number(parsed.port || (parsed.protocol === "rediss:" ? 6379 : 443)),
      };
    }
    const [host, portStr] = raw.split(":");
    return { host, port: Number(portStr || 443) };
  } catch {
    return null;
  }
}

const explicitTargets = args
  .filter((a) => a.startsWith("--host="))
  .map((a) => extractHostPort(a.slice("--host=".length)))
  .filter(Boolean);

const envTargets = [
  process.env.NEXT_PUBLIC_APP_URL,
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.UPSTASH_REDIS_REST_URL,
]
  .filter((v) => v && !v.includes("localhost") && !v.includes("127.0.0.1") && !v.includes("dummy"))
  .map(extractHostPort)
  .filter(Boolean);

const targets = explicitTargets.length > 0 ? explicitTargets : envTargets;

if (targets.length === 0) {
  console.log(
    "ℹ️  No external HTTPS targets configured (pass --host=<domain> or set NEXT_PUBLIC_APP_URL)."
  );
  console.log(
    `   Runtime OpenSSL: ${process.versions.openssl} (native X25519MLKEM768 client ready)`
  );
  process.exit(0);
}

function probeHost({ host, port }) {
  return new Promise((resolve) => {
    const socket = tls.connect(
      {
        host,
        port,
        servername: host,
        minVersion: "TLSv1.3",
        ecdhCurve: "X25519MLKEM768:X25519:P-256",
        timeout: timeoutMs,
      },
      () => {
        const protocol = socket.getProtocol();
        const cipher = socket.getCipher();
        const eph = socket.getEphemeralKeyInfo?.() ?? {};
        const groupName = eph.name || eph.type || "unknown";
        const isHybridPqc = /MLKEM/i.test(String(groupName));
        socket.end();
        resolve({
          host,
          port,
          reachable: true,
          protocol,
          cipher: cipher?.name ?? "unknown",
          keyExchangeGroup: groupName,
          isHybridPqc,
        });
      }
    );

    socket.on("timeout", () => {
      socket.destroy();
      resolve({ host, port, reachable: false, error: "timeout" });
    });
    socket.on("error", (err) => {
      resolve({ host, port, reachable: false, error: err.message });
    });
  });
}

const results = await Promise.all(targets.map(probeHost));
let failures = 0;

console.log("POST-QUANTUM TLS 1.3 (X25519MLKEM768) PROBE REPORT");
console.log("--------------------------------------------------");
for (const r of results) {
  if (!r.reachable) {
    console.log(`❌ ${r.host}:${r.port} — unreachable (${r.error})`);
    failures += 1;
    continue;
  }
  const badge = r.isHybridPqc ? "✅ PQ-HYBRID" : "⚠️  CLASSICAL-TLS1.3";
  console.log(
    `${badge} ${r.host}:${r.port} | ${r.protocol} | ${r.cipher} | group=${r.keyExchangeGroup}`
  );
  if (strictPqc && !r.isHybridPqc) {
    failures += 1;
  }
}

if (failures > 0) {
  process.exit(1);
}
