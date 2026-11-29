/**
 * Read-only update availability check against GitHub Releases.
 *
 * Strictly opt-in (`UPDATE_CHECK_ENABLED=true`): when disabled (the default), this
 * module makes zero outbound network requests. Even when enabled, it is **read-only**
 * — it never downloads archives, modifies files, or restarts the service. It only
 * answers "is there a newer release?".
 *
 * Privacy when enabled: the request carries only `Accept` and a fixed
 * `User-Agent: elegoo-web-update-check`. No version, serial or printer address is sent;
 * GitHub sees the host's public IP and that UA string.
 *
 * Rate: results are cached for `UPDATE_CHECK_INTERVAL_HOURS` and concurrent callers share
 * one request. `?refresh=1` is capped at one fetch per `MIN_UPDATE_REFRESH_MS`, so an
 * unauthenticated refresh loop cannot exceed 60 requests/hour, GitHub's anonymous per-IP
 * limit.
 *
 * Originally contributed in PR #251 (ELEG-216).
 */

import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { buildVersionLabel } from '../types.js';
import { getBuildInfo } from './build-info.js';
import { getLogger } from './logger.js';

const log = getLogger('UpdateCheck');

export const DEFAULT_UPDATE_CHECK_REPO = 'runnane/elegoo-web';
export const DEFAULT_UPDATE_CHECK_INTERVAL_HOURS = 6;
export const MIN_UPDATE_REFRESH_MS = 60_000;
const FETCH_TIMEOUT_MS = 8_000;

const PACKAGE_JSON_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json');

const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
}

export interface UpdateCheckStatus {
  enabled: boolean;
  repo: string;
  /** Display label of the running build, as the rest of the app shows it (`1.3.0+12`). */
  currentVersion: string | null;
  /** The bare package version the comparison is made on. */
  comparedVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  publishedAt: string | null;
  checkedAt: string | null;
  error: string | null;
  /**
   * Set when `currentVersion` carries a build suffix: a `main` build N commits past a tag is
   * compared by its base release, so it never reads as newer or older than that tag.
   */
  note: string | null;
}

export interface UpdateCheckerOptions {
  enabled: boolean;
  repo?: string;
  intervalHours?: number;
  /** Bare package version the comparison is made on. */
  comparedVersion?: string | null;
  /** Display label returned as `currentVersion`; defaults to `comparedVersion`. */
  versionLabel?: string | null;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
}

/** Validate `owner/repo` strictly so `UPDATE_CHECK_REPO` cannot alter the request path or host. */
export function isValidGithubRepo(value: string): boolean {
  if (!GITHUB_REPO_RE.test(value)) return false;
  const [owner, name] = value.split('/');
  if (!owner || !name) return false;
  if (owner === '.' || owner === '..' || name === '.' || name === '..') return false;
  if (owner.includes('..') || name.includes('..')) return false;
  return true;
}

/** Parse a `v1.2.3` or `1.2.3-rc.1` version string. Returns null for non-semver tags. */
export function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  if (!raw) return null;
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ?? null,
  };
}

/**
 * True only when both versions are valid semver and `latest` is strictly newer than
 * `current`. A stable release (`1.4.0`) is newer than a prerelease of the same tuple
 * (`1.4.0-rc.1`); comparing two prereleases of the same tuple returns false rather than
 * guessing pre-release ordering rules.
 */
export function isNewerVersion(
  current: string | null | undefined,
  latest: string | null | undefined,
): boolean {
  const cur = parseSemver(current);
  const lat = parseSemver(latest);
  if (!cur || !lat) return false;
  if (lat.major !== cur.major) return lat.major > cur.major;
  if (lat.minor !== cur.minor) return lat.minor > cur.minor;
  if (lat.patch !== cur.patch) return lat.patch > cur.patch;
  // Same M.m.p: stable beats prerelease.
  if (cur.prerelease !== null && lat.prerelease === null) return true;
  return false;
}

/** Only accept release links that point at `https://github.com/<repo>/...`. */
export function isSafeGithubReleaseUrl(url: unknown, repo: string): url is string {
  if (typeof url !== 'string') return false;
  const prefix = `https://github.com/${repo}/`;
  return url.startsWith(prefix);
}

/** Fallback version reader when `build-info.json` is absent (dev checkouts / unstamped installs). */
export function readPackageVersion(pkgPath: string = PACKAGE_JSON_PATH): string | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const v = (parsed as Record<string, unknown>).version;
      if (typeof v === 'string' && v.trim().length > 0) return v.trim();
    }
  } catch {
    /* absent or unreadable */
  }
  return null;
}

/**
 * The running build as the checker needs it: the bare package version to compare on, and
 * the display label (`buildVersionLabel`, ELEG-48) to show.
 */
export function resolveRunningVersion(): {
  comparedVersion: string | null;
  versionLabel: string;
} {
  const info = getBuildInfo();
  const comparedVersion = info.version ?? readPackageVersion();
  return {
    comparedVersion,
    versionLabel: buildVersionLabel({ describe: info.describe, version: comparedVersion }),
  };
}

/**
 * What `GET /api/update` answers when the router was given no checker (`null`): disabled,
 * with nothing known. Not a second `UpdateChecker` — `index.ts` owns the one instance.
 */
export function disabledUpdateStatus(repo: string = DEFAULT_UPDATE_CHECK_REPO): UpdateCheckStatus {
  return {
    enabled: false,
    repo,
    currentVersion: null,
    comparedVersion: null,
    latestVersion: null,
    updateAvailable: false,
    releaseUrl: null,
    publishedAt: null,
    checkedAt: null,
    error: null,
    note: null,
  };
}

function normaliseTag(tag: string): string {
  return tag.trim().replace(/^v/i, '');
}

export class UpdateChecker {
  private readonly enabled: boolean;
  private readonly repo: string;
  private readonly intervalMs: number;
  private readonly comparedVersion: string | null;
  private readonly versionLabel: string | null;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;

  private lastCheckedMs: number | null = null;
  private latestVersion: string | null = null;
  private releaseUrl: string | null = null;
  private publishedAt: string | null = null;
  private lastError: string | null = null;
  private inFlight: Promise<UpdateCheckStatus> | null = null;

  constructor(options: UpdateCheckerOptions) {
    this.enabled = options.enabled;
    this.repo = options.repo || DEFAULT_UPDATE_CHECK_REPO;
    const hours = options.intervalHours ?? DEFAULT_UPDATE_CHECK_INTERVAL_HOURS;
    this.intervalMs = Math.max(1, hours) * 60 * 60 * 1000;
    this.comparedVersion = options.comparedVersion ?? null;
    this.versionLabel = options.versionLabel ?? this.comparedVersion;
    this.fetchFn = options.fetchFn ?? fetch;
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  private snapshot(): UpdateCheckStatus {
    const labelled = this.versionLabel !== this.comparedVersion;
    return {
      enabled: this.enabled,
      repo: this.repo,
      currentVersion: this.versionLabel,
      comparedVersion: this.comparedVersion,
      latestVersion: this.latestVersion,
      updateAvailable: this.enabled && isNewerVersion(this.comparedVersion, this.latestVersion),
      releaseUrl: this.releaseUrl,
      publishedAt: this.publishedAt,
      checkedAt: this.lastCheckedMs !== null ? new Date(this.lastCheckedMs).toISOString() : null,
      error: this.lastError,
      note: labelled
        ? `Builds between releases are compared by their base release (${this.comparedVersion ?? 'unknown'}).`
        : null,
    };
  }

  async getStatus(options?: { force?: boolean }): Promise<UpdateCheckStatus> {
    if (!this.enabled) {
      return this.snapshot();
    }

    const now = this.nowFn();
    const age = this.lastCheckedMs !== null ? now - this.lastCheckedMs : Number.POSITIVE_INFINITY;
    const force = options?.force === true;

    // Serve cached result when fresh, or when a forced refresh hits the rate-limit cooldown.
    if (this.lastCheckedMs !== null) {
      if (!force && age < this.intervalMs) return this.snapshot();
      if (force && age < MIN_UPDATE_REFRESH_MS) return this.snapshot();
    }

    if (this.inFlight) return this.inFlight;

    this.inFlight = this.fetchLatest().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async fetchLatest(): Promise<UpdateCheckStatus> {
    const endpoint = `https://api.github.com/repos/${this.repo}/releases/latest`;
    try {
      const res = await this.fetchFn(endpoint, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'elegoo-web-update-check',
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });

      this.lastCheckedMs = this.nowFn();

      if (!res.ok) {
        this.lastError = `GitHub API returned HTTP ${res.status}`;
        log.warn(`Update check failed for ${this.repo}: ${this.lastError}`);
        return this.snapshot();
      }

      const data = (await res.json()) as Record<string, unknown>;
      const rawTag = typeof data.tag_name === 'string' ? data.tag_name.trim() : '';
      const latest = rawTag ? normaliseTag(rawTag) : '';
      if (!latest || !parseSemver(latest)) {
        this.lastError = 'Latest release has no valid semver tag';
        return this.snapshot();
      }

      this.latestVersion = latest;
      this.releaseUrl = isSafeGithubReleaseUrl(data.html_url, this.repo) ? data.html_url : null;
      this.publishedAt =
        typeof data.published_at === 'string' && data.published_at.length > 0
          ? data.published_at
          : null;
      this.lastError = null;
    } catch (err) {
      this.lastCheckedMs = this.nowFn();
      this.lastError = err instanceof Error ? err.message : String(err);
      log.warn(`Update check error for ${this.repo}: ${this.lastError}`);
    }
    return this.snapshot();
  }
}
