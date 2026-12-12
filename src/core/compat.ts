/**
 * What the connected Bytebase version offers, from data/compat.json
 * (scripts/gen-compat.mjs: the protos of every release tag).
 *
 * Tools name the RPCs they need; this module answers, for the detected
 * version, whether each exists, under which name (RPCs move between services
 * across releases), and how Bytebase classifies it for agents. A version newer
 * than the newest release in the data is treated as that newest release, and
 * RPCs the server turns out not to have are recorded at run time (markMissing)
 * so the next pick falls back to an alternative.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { packageRoot } from './paths.js';

export type MethodClass = 'READ' | 'WRITE' | 'EXCLUDED' | 'FORBIDDEN';

export interface RpcField {
  name: string;
  type: string;
  required?: boolean;
  doc?: string;
}

export interface RpcInfo {
  in: string[];
  cls?: MethodClass;
  perm?: string;
  req: string;
  fields: RpcField[];
  shape: Record<string, string>;
  doc?: string;
  moved?: string;
}

interface CompatData {
  versions: string[];
  rpcs: Record<string, RpcInfo>;
}

let data: CompatData | undefined;

function load(): CompatData {
  if (!data) {
    data = JSON.parse(readFileSync(join(packageRoot(), 'data', 'compat.json'), 'utf8')) as CompatData;
  }
  return data;
}

/** Semver-ish compare of "X.Y.Z" (missing parts are 0; non-numeric parts sort first). */
export function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/, '').split(/[.-]/).map((n) => Number(n));
  const pb = b.replace(/^v/, '').split(/[.-]/).map((n) => Number(n));
  for (let i = 0; i < 3; i++) {
    const x = Number.isFinite(pa[i]) ? pa[i]! : -1;
    const y = Number.isFinite(pb[i]) ? pb[i]! : -1;
    if (x !== y) return x - y;
  }
  return 0;
}

export function isVersion(v: string | undefined): v is string {
  return Boolean(v && /^v?\d+\.\d+/.test(v));
}

/** Releases covered by the bundled data, oldest first. */
export function knownVersions(): string[] {
  return load().versions;
}

export function latestKnownVersion(): string {
  return load().versions.at(-1)!;
}

/**
 * The release whose API a server version is assumed to have: itself when
 * known, the closest older release otherwise; newer than everything known =>
 * the newest; unknown/older than everything => the oldest.
 */
export function effectiveVersion(version: string | undefined): string {
  const versions = load().versions;
  if (!isVersion(version)) return versions.at(-1)!;
  let pick = versions[0]!;
  for (const v of versions) if (compareVersions(v, version) <= 0) pick = v;
  return pick;
}

function inRange(range: string, v: string): boolean {
  const [lo, hi] = range.split('-');
  return compareVersions(v, lo!) >= 0 && (!hi || compareVersions(v, hi) <= 0);
}

export function rpcInfo(method: string): RpcInfo | undefined {
  return load().rpcs[method];
}

export function allRpcs(): [string, RpcInfo][] {
  return Object.entries(load().rpcs);
}

/** Bytebase's agent classification; undefined for an RPC the data doesn't know. */
export function classOf(method: string): MethodClass | undefined {
  return load().rpcs[method]?.cls;
}

/** Per-instance record of RPCs the server answered "unimplemented"/404 for. */
export class RpcAvailability {
  private readonly missing = new Set<string>();
  version: string | undefined;

  markMissing(method: string): void {
    this.missing.add(method);
  }

  has(method: string): boolean {
    if (this.missing.has(method)) return false;
    const info = load().rpcs[method];
    if (!info) return false;
    const v = effectiveVersion(this.version);
    return info.in.some((r) => inRange(r, v));
  }

  /** First alternative this server has, or undefined. */
  pick(alternatives: string[]): string | undefined {
    return alternatives.find((m) => this.has(m));
  }

  /** Why none of the alternatives is available here, in words. */
  whyMissing(alternatives: string[]): string {
    const v = effectiveVersion(this.version);
    const here = `this Bytebase (${this.version ?? 'unknown version'})`;
    for (const m of alternatives) {
      const info = load().rpcs[m];
      if (!info) continue;
      const last = info.in.at(-1)!;
      const [lo, hi] = last.split('-');
      if (hi && compareVersions(v, hi) > 0) {
        return `${m} was removed after Bytebase ${hi}${info.moved ? `; use ${info.moved}` : ''} (${here}).`;
      }
      if (compareVersions(v, lo!) < 0) return `${m} needs Bytebase ${lo} or later; ${here} predates it.`;
      if (this.missing.has(m)) return `${here} does not implement ${m}.`;
    }
    return `${here} has none of ${alternatives.join(', ')}.`;
  }

  /** The release that first has any of the alternatives (for "needs Bytebase X" messages). */
  firstVersionWith(alternatives: string[]): string | undefined {
    const starts = alternatives
      .flatMap((m) => load().rpcs[m]?.in ?? [])
      .map((r) => r.split('-')[0]!)
      .sort(compareVersions);
    return starts[0];
  }
}
