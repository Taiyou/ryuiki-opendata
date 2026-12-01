import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * A published GitHub release asset the static build ships same-origin
 * (release.json). GitHub's download URLs send no CORS headers, so the browser
 * cannot read them directly; the build copies the file into dist/ instead.
 */
export type ReleasePin = {
  /** owner/name on GitHub. */
  repo: string;
  tag: string;
  asset: string;
  bytes: number;
  sha256: string;
};

export function releaseUrl(pin: ReleasePin): string {
  return `https://github.com/${pin.repo}/releases/download/${encodeURIComponent(pin.tag)}/${encodeURIComponent(pin.asset)}`;
}

/** Layer id of the pinned asset (`release/<tag>/<asset>`), served under the same layer paths as data/. */
export function releaseLayerId(pin: ReleasePin): string {
  return `release/${pin.tag}/${pin.asset}`;
}

/** Why `data` is not the pinned asset, or null when size and sha256 match. */
export function checkAsset(data: Uint8Array, pin: ReleasePin): string | null {
  if (data.byteLength !== pin.bytes)
    return `size ${data.byteLength} ≠ pinned ${pin.bytes}`;
  const sha = crypto.createHash("sha256").update(data).digest("hex");
  return sha === pin.sha256 ? null : `sha256 ${sha} ≠ pinned ${pin.sha256}`;
}

/** The downloaded bytes are not the pinned asset: release.json is wrong, so every build must fail. */
export class ReleaseMismatchError extends Error {}

/**
 * The pinned asset's bytes: from `cacheDir` when a verified copy is there,
 * otherwise downloaded, verified against the pin and cached. Throws on any
 * network failure, and ReleaseMismatchError when the bytes do not match the pin.
 */
export async function loadRelease(
  pin: ReleasePin,
  cacheDir: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Buffer> {
  const cached = path.join(cacheDir, pin.tag, pin.asset);
  if (fs.existsSync(cached)) {
    const data = fs.readFileSync(cached);
    if (checkAsset(data, pin) === null) return data;
  }
  const url = releaseUrl(pin);
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(300_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const data = Buffer.from(await res.arrayBuffer());
  const problem = checkAsset(data, pin);
  if (problem) throw new ReleaseMismatchError(`${url}: ${problem}`);
  fs.mkdirSync(path.dirname(cached), { recursive: true });
  fs.writeFileSync(`${cached}.tmp`, data);
  fs.renameSync(`${cached}.tmp`, cached);
  return data;
}
