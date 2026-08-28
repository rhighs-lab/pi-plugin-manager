/**
 Pi-plugin-manager — Package management utilities.

 Reading installed packages, version checking, npm registry search,
 and CLI operations (install/remove/update).

 @module pi-plugin-manager/packages
 */

import { execSync } from "node:child_process";
import spawn from "cross-spawn";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Package, PackageDetails, PackageScope, SearchResult } from "./types";

// ── Paths ───────────────────────────────────────────────────────────────────

const AGENT_DIR = join(homedir(), ".pi", "agent");
const GLOBAL_SETTINGS = join(AGENT_DIR, "settings.json");
const NPM_DIR = join(AGENT_DIR, "npm");
const CACHE_FILE = join(AGENT_DIR, "pi-plugin-manager-cache.json");
const CACHE_TTL_DETAILS = 60 * 60 * 1000; // 1 hour for package details
const CACHE_TTL_SEARCH = 15 * 60 * 1000; // 15 minutes for search results

// ── Cache ───────────────────────────────────────────────────────────────────

type CacheEntry = {
  time: number;
  data: unknown;
};

type CacheStore = Record<string, CacheEntry>;

function readCache(): CacheStore {
  if (!existsSync(CACHE_FILE)) {
    return {};
  }

  try {
    return JSON.parse(readFileSync(CACHE_FILE, "utf8"));
  } catch {
    return {};
  }
}

function writeCache(store: CacheStore): void {
  try {
    writeFileSync(CACHE_FILE, JSON.stringify(store), "utf8");
  } catch {
    /* */
  }
}

function cacheGet<T>(store: CacheStore, key: string, ttl: number): T | undefined {
  const entry = store[key];
  if (!entry) {
    return;
  }

  if (Date.now() - entry.time > ttl) {
    return;
  }

  return entry.data as T;
}

function cacheSet(store: CacheStore, key: string, data: unknown): void {
  store[key] = { time: Date.now(), data };
}

export function getCachedDescription(name: string): string | undefined {
  const cache = readCache();
  const key = `npm-detail:${name}`;
  const entry = cache[key];
  if (!entry || Date.now() - entry.time > CACHE_TTL_DETAILS) {
    return;
  }

  return (entry.data as { description: string }).description;
}

// ── Package loading ─────────────────────────────────────────────────────────

type ScopedPackageEntry = {
  entry: unknown;
  scope: PackageScope;
};

function getEntrySource(entry: unknown): string {
  if (typeof entry === "string") {
    return entry;
  }

  if (typeof entry === "object" && entry !== null && "source" in entry) {
    return (entry as { source?: string }).source ?? "";
  }

  return "";
}

/** Merge global and project entries while keeping each entry's settings scope attached. */
export function mergePackageEntries(entriesByScope: {
  global: unknown[];
  project: unknown[];
}): Package[] {
  const entries: ScopedPackageEntry[] = [];
  const seen = new Set<string>();

  for (const entry of entriesByScope.global) {
    entries.push({ entry, scope: "global" });
    const key = getEntrySource(entry);
    if (key) seen.add(key);
  }

  for (const entry of entriesByScope.project) {
    const key = getEntrySource(entry);
    if (key && seen.has(key)) {
      const idx = entries.findIndex(({ entry: existing }) => getEntrySource(existing) === key);
      if (idx >= 0) entries[idx] = { entry, scope: "project" };
    } else {
      entries.push({ entry, scope: "project" });
      if (key) seen.add(key);
    }
  }

  const result: Package[] = [];
  for (const { entry, scope } of entries) {
    const parsed = parseSource(getEntrySource(entry), scope);
    if (parsed) result.push(parsed);
  }

  return result;
}

/** Preserve display/update metadata while replacing package identity fields from fresh settings. */
export function preservePackageMetadata(packages: {
  fresh: Package[];
  previous: Package[];
}): Package[] {
  const previousBySource = new Map(packages.previous.map((pkg) => [pkg.source, pkg]));
  return packages.fresh.map((pkg) => ({ ...previousBySource.get(pkg.source), ...pkg }));
}

/** Merge packages from both global and project settings. Pi merges settings, so we must too. */
export function loadPackages(): Package[] {
  let globalEntries: unknown[] = [];
  if (existsSync(GLOBAL_SETTINGS)) {
    try {
      const packages = JSON.parse(readFileSync(GLOBAL_SETTINGS, "utf8")).packages;
      if (Array.isArray(packages)) globalEntries = packages;
    } catch {
      /* */
    }
  }

  let projectEntries: unknown[] = [];
  const projectSettings = join(process.cwd(), ".pi", "settings.json");
  if (existsSync(projectSettings)) {
    try {
      const packages = JSON.parse(readFileSync(projectSettings, "utf8")).packages;
      if (Array.isArray(packages)) projectEntries = packages;
    } catch {
      /* */
    }
  }

  return mergePackageEntries({ global: globalEntries, project: projectEntries });
}

/** Parse a package source string into a structured Package object. */
export function parseSource(raw: string, packageScope?: PackageScope): Package | undefined {
  if (!raw) {
    return;
  }

  const scope = packageScope ?? "global";
  if (raw.startsWith("npm:")) {
    return parseNpm(raw, scope);
  }

  if (raw.startsWith("git:") || /^(https?|ssh|git):\/\//.test(raw)) {
    return parseGit(raw, scope);
  }

  return parseLocal(raw, scope);
}

function parseNpm(raw: string, scope: PackageScope): Package {
  const rest = raw.slice(4);
  const atIdx = rest.lastIndexOf("@");
  return {
    source: raw,
    scope,
    type: "npm",
    name: atIdx > 0 ? rest.slice(0, atIdx) : rest,
    version: atIdx > 0 ? rest.slice(atIdx + 1) : undefined,
  };
}

function parseGit(raw: string, scope: PackageScope): Package {
  let url = raw.startsWith("git:") ? raw.slice(4) : raw;
  const atIdx = url.lastIndexOf("@");
  const ver = atIdx > 0 ? url.slice(atIdx + 1) : undefined;
  if (ver) {
    url = url.slice(0, atIdx);
  }

  const name =
    url
      .split("/")
      .pop()
      ?.replace(/\.git$/, "") ?? url;
  return { source: raw, scope, type: "git", name, version: ver };
}

function parseLocal(raw: string, scope: PackageScope): Package {
  const name = raw.split(/[/\\]/).pop() ?? raw;
  return { source: raw, scope, type: "local", name };
}

// ── Version resolution ──────────────────────────────────────────────────────

/** Resolve the installed version of a package from disk. */
export function resolveInstalledVersion(pkg: Package): string {
  if (pkg.version && pkg.version !== "latest") {
    return pkg.version;
  }

  if (pkg.type === "npm") {
    const jsonPath = join(NPM_DIR, "node_modules", pkg.name, "package.json");
    if (existsSync(jsonPath)) {
      try {
        return JSON.parse(readFileSync(jsonPath, "utf8")).version ?? "?";
      } catch {
        /* */
      }
    }
  }

  if (pkg.type === "git") {
    return "git";
  }

  if (pkg.type === "local") {
    const jsonPath = join(pkg.source, "package.json");
    if (existsSync(jsonPath)) {
      try {
        return JSON.parse(readFileSync(jsonPath, "utf8")).version ?? "local";
      } catch {
        /* */
      }
    }

    return "local";
  }

  return "?";
}

// ── Version helpers ─────────────────────────────────────────────────────────

/** Resolve the effective installed version, falling back to disk if "latest" or undefined. */
function effectiveVersion(pkg: Package): string {
  return pkg.version && pkg.version !== "latest" ? pkg.version : resolveInstalledVersion(pkg);
}

/** Check if an installed version differs from the latest, excluding sentinel values. */
function hasUpdate(installedVer: string, latestVer: string): boolean {
  return installedVer !== "?" && installedVer !== "local" && installedVer !== latestVer;
}

// ── Update checks ───────────────────────────────────────────────────────────

/** Check npm registry for newer versions. Mutates packages in place. */
export async function checkNpmUpdates(pkgs: Package[]): Promise<void> {
  const cache = readCache();
  let dirty = false;

  await Promise.allSettled(
    pkgs
      .filter((p) => p.type === "npm")
      .map(async (p) => {
        // Check cache first
        const key = `npm-detail:${p.name}`;
        const cached = cacheGet<{ version: string; description: string }>(
          cache,
          key,
          CACHE_TTL_DETAILS,
        );
        if (cached) {
          p.latestVersion = cached.version;
          p.description = cached.description;
          p.hasUpdate = hasUpdate(effectiveVersion(p), cached.version);
          return undefined;
        }

        const resp = await fetch(
          `https://registry.npmjs.org/${encodeURIComponent(p.name)}/latest`,
          { signal: AbortSignal.timeout(5000) },
        );
        if (!resp.ok) {
          return undefined;
        }

        const data = (await resp.json()) as {
          version: string;
          description?: string;
        };
        p.latestVersion = data.version;
        p.description = data.description ?? "";
        p.hasUpdate = hasUpdate(effectiveVersion(p), data.version);

        cacheSet(cache, key, {
          version: data.version,
          description: data.description ?? "",
        });
        dirty = true;
        return undefined;
      }),
  );
  if (dirty) {
    writeCache(cache);
  }
}

/** Check git remotes for newer tags. Offloads execSync via setTimeout. */
export async function checkGitUpdates(pkgs: Package[]): Promise<void> {
  for (const p of pkgs.filter((p) => p.type === "git")) {
    await new Promise<void>((resolve) => {
      setTimeout(() => {
        try {
          const url = extractGitUrl(p.source);
          const output = execSync(`git ls-remote --tags "${url}"`, {
            encoding: "utf8",
            timeout: 8000,
            stdio: ["ignore", "pipe", "ignore"],
          });
          const tags = output
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => (line.split("\t", 2)[1] ?? "").replace("refs/tags/", ""))
            .filter((t) => /^v?\d/.test(t))
            .sort();
          const latest = tags.at(-1);
          if (latest && p.version && latest !== p.version) {
            p.latestVersion = latest;
            p.hasUpdate = true;
          }
        } catch {
          // Git not available or network issue
        }

        resolve();
      }, 0);
    });
  }
}

function extractGitUrl(source: string): string {
  let url = source;
  if (url.startsWith("git:")) {
    url = url.slice(4);
  }

  const atIdx = url.lastIndexOf("@");
  if (atIdx > 0 && (url.startsWith("http") || url.includes(":"))) {
    const after = url.slice(atIdx + 1);
    if (/^v?\d/.test(after) || after.length === 40) {
      url = url.slice(0, atIdx);
    }
  }

  return url;
}

// ── Package catalog search ──────────────────────────────────────────────────

/** Search npm registry for pi-package-tagged packages. */
export async function searchCatalog(
  query: string,
  size = 20,
  signal?: AbortSignal,
): Promise<SearchResult[]> {
  const trimmed = query.trim();
  const q = trimmed ? `keywords:pi-package ${trimmed}` : "keywords:pi-package";

  // Check cache for empty/popular query
  if (!trimmed) {
    const cache = readCache();
    const cached = cacheGet<SearchResult[]>(cache, "search:popular", CACHE_TTL_SEARCH);
    if (cached) {
      return cached;
    }
  }

  const params = new URLSearchParams({ text: q, size: String(size) });
  const url = `https://registry.npmjs.org/-/v1/search?${params}`;
  const effectiveSignal = signal ?? AbortSignal.timeout(8000);
  try {
    const resp = await fetch(url, { signal: effectiveSignal });
    if (!resp.ok) {
      return [];
    }

    const data = (await resp.json()) as {
      objects: Array<{
        package: { name: string; version: string; description?: string };
      }>;
    };
    const results = data.objects.map((o) => ({
      name: o.package.name,
      description: o.package.description ?? "",
      version: o.package.version,
      npmPackage: o.package.name,
    }));

    // Cache popular results
    if (!trimmed && results.length > 0) {
      const store = readCache();
      cacheSet(store, "search:popular", results);
      writeCache(store);
    }

    return results;
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw error;
    }
    return [];
  }
}

// ── CLI operations ──────────────────────────────────────────────────────────

/** Run a pi CLI command asynchronously via spawn. */
async function spawnPi(args: string[], timeout = 120_000): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn("pi", args, {
      stdio: ["ignore", "pipe", "pipe"],
      timeout,
      shell: false,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr?.on("data", (d) => {
      stderr += String(d);
    });
    child.on("close", (code) => {
      if (code === 0 || code === null) {
        resolve(stdout);
      } else {
        reject(new Error(stderr || `exit code ${code}`));
      }
    });
    child.on("error", reject);
  });
}

/** Install a package asynchronously via spawn. */
export async function installPackageAsync(source: string): Promise<string> {
  return spawnPi(["install", source]);
}

type RemoveCommandPaths = {
  cwd?: string;
  agentDir?: string;
};

/** Build CLI arguments that preserve the package's settings scope and local-path base. */
export function buildRemoveArgs(pkg: Package, paths: RemoveCommandPaths = {}): string[] {
  const cwd = paths.cwd ?? process.cwd();
  const agentDir = paths.agentDir ?? AGENT_DIR;
  const baseDir = pkg.scope === "project" ? join(cwd, ".pi") : agentDir;
  const source = pkg.type === "local" ? resolve(baseDir, pkg.source) : pkg.source;
  const args = ["remove", source];
  if (pkg.scope === "project") {
    args.push("--local");
  }

  return args;
}

/** Remove a package asynchronously via spawn. */
export async function removePackageAsync(pkg: Package): Promise<string> {
  return spawnPi(buildRemoveArgs(pkg), 60_000);
}

// ── Package details ─────────────────────────────────────────────────────────

/** Fetch full package metadata from the npm registry. */
export async function fetchPackageDetails(
  name: string,
  signal?: AbortSignal,
): Promise<PackageDetails | undefined> {
  const effectiveSignal = signal ?? AbortSignal.timeout(5000);
  try {
    const [resp, dlResp] = await Promise.all([
      fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}`, {
        signal: effectiveSignal,
      }),
      fetch(`https://api.npmjs.org/downloads/point/last-month/${encodeURIComponent(name)}`, {
        signal: effectiveSignal,
      }),
    ]);
    if (!resp.ok) {
      return;
    }

    const data = (await resp.json()) as {
      name: string;
      description?: string;
      "dist-tags"?: { latest?: string };
      author?: { name?: string };
      homepage?: string;
      license?: string;
      keywords?: string[];
      time?: { modified?: string };
    };
    let downloads: number | undefined;
    if (dlResp.ok) {
      const dlData = (await dlResp.json()) as { downloads?: number };
      downloads = dlData.downloads;
    }

    return {
      name: data.name,
      description: data.description ?? "",
      version: data["dist-tags"]?.latest ?? "?",
      author: data.author?.name,
      homepage: data.homepage,
      license: data.license,
      keywords: data.keywords,
      downloads,
      publishDate: data.time?.modified,
    };
  } catch {
    return;
  }
}
