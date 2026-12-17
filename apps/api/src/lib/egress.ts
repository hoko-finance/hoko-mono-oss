import { env } from './env';
import { cached } from './market';

/**
 * Our configured fixed egress IPs (VITE_EGRESS_IP, comma-separated; list both
 * machines when api and engine run on separate hosts).
 * Unlike getEgressIps, this is the **declared value**, used at binding time
 * to check whether the user's whitelist is missing our IP; getEgressIps is
 * the **measured value**, used after a whitelist rejection to tell the user
 * what to enter.
 */
export function configuredEgressIps(): string[] {
  return env.VITE_EGRESS_IP.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Probe this service's public egress IPs (IPv4 + IPv6).
 * Purpose: when credential validation is rejected by the exchange with "IP
 * not in whitelist", return the actual egress IPs to the user, so they don't
 * whitelist the IP their browser sees (often different behind a proxy/VPN).
 * Note: if the local proxy routes by domain, the IP measured here may still
 * differ from the egress used toward the exchange; for reference only.
 */
export function getEgressIps(): Promise<string[]> {
  return cached('egress-ips', 60_000, async () => {
    const probes = [
      'https://api.ipify.org', // A record only → measures IPv4 egress
      'https://api6.ipify.org', // AAAA record only → measures IPv6 egress
    ];
    const results = await Promise.allSettled(
      probes.map(async (url) => {
        const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
        if (!res.ok) throw new Error(`egress probe http ${res.status}`);
        return (await res.text()).trim();
      }),
    );
    const ips = results
      .filter(
        (r): r is PromiseFulfilledResult<string> => r.status === 'fulfilled',
      )
      .map((r) => r.value)
      .filter(Boolean);
    return [...new Set(ips)];
  });
}
