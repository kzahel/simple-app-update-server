import * as fs from "node:fs";
import * as path from "node:path";
import { channelsFor } from "./channels.js";
import {
  type SignedCompatibility,
  validateCompatibility,
} from "./compatibility.js";
import type { ProductConfig } from "./products.js";
import { compareVersions, isValidVersion } from "./version.js";

export interface LatestJson {
  compatibility?: SignedCompatibility;
  version: string;
  notes: string;
  pub_date: string;
  platforms: Record<string, { signature: string; url: string }>;
}

/** Stable release details retained with Tauri metadata for installer links. */
export interface CachedTauriRelease extends LatestJson {
  releaseTag?: string;
  releaseAssets?: Array<{ name: string; browser_download_url: string }>;
}

export interface SimpleRelease {
  version: string;
  notes: string;
  pub_date: string;
}

export interface ArtifactManifestRelease {
  version: string;
  pub_date: string;
  /** Exact release asset bytes encoded for transport without reserialization. */
  manifest: string;
  /** Exact detached-signature asset bytes encoded for transport. */
  signature: string;
}

export interface PlatformUpdate {
  compatibility?: SignedCompatibility;
  version: string;
  notes: string;
  pub_date: string;
  url: string;
  signature: string;
}

export interface VersionNotes {
  version: string;
  notes: string;
}

export interface TauriFetchResult {
  latest: CachedTauriRelease;
  freshNotes: VersionNotes[];
}

export interface SimpleFetchResult {
  latest: SimpleRelease;
  freshNotes: VersionNotes[];
}

export interface ArtifactManifestFetchResult {
  latest: ArtifactManifestRelease;
}

interface GitHubRelease {
  tag_name: string;
  body?: string;
  published_at?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets: Array<{ name: string; browser_download_url: string }>;
}

const MAX_ARTIFACT_MANIFEST_BYTES = 128 * 1024;

async function fetchReleaseAsset(
  product: ProductConfig,
  url: string,
): Promise<Buffer> {
  const response = await fetch(url, {
    headers: { "User-Agent": `${product.id}-update-server` },
    redirect: "follow",
  });
  if (!response.ok) {
    throw new Error(
      `Failed to fetch artifact manifest asset: ${response.status}`,
    );
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0 || bytes.length > MAX_ARTIFACT_MANIFEST_BYTES) {
    throw new Error(
      `Artifact manifest asset has invalid size: ${bytes.length}`,
    );
  }
  return bytes;
}

/** Strip the "## Download" section that CI appends to release bodies. */
function stripDownloadSection(body: string): string {
  const idx = body.indexOf("## Download");
  if (idx === -1) return body.trim();
  return body.slice(0, idx).trim();
}

function makeHeaders(
  product: ProductConfig,
  githubToken: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": `${product.id}-update-server`,
  };
  if (githubToken) {
    headers.Authorization = `Bearer ${githubToken}`;
  }
  return headers;
}

function extractVersionNotes(
  releases: GitHubRelease[],
  tagPrefix: string,
): VersionNotes[] {
  return releases
    .map((r) => ({
      version: r.tag_name.slice(tagPrefix.length),
      notes: r.body ? stripDownloadSection(r.body) : "",
    }))
    .filter((n) => n.notes.length > 0);
}

function publicSemanticReleases(
  releases: GitHubRelease[],
  tagPrefix: string,
  releaseKind: "release" | "prerelease" = "release",
): GitHubRelease[] {
  const matching = releases.filter(
    (release) =>
      !release.draft &&
      (releaseKind === "prerelease"
        ? release.prerelease === true
        : !release.prerelease) &&
      release.tag_name.startsWith(tagPrefix),
  );
  for (const release of matching) {
    const version = release.tag_name.slice(tagPrefix.length);
    if (!isValidVersion(version)) {
      throw new Error(`${release.tag_name}: release version is invalid`);
    }
  }
  return matching.sort((a, b) =>
    compareVersions(
      b.tag_name.slice(tagPrefix.length),
      a.tag_name.slice(tagPrefix.length),
    ),
  );
}

/** Walk every page so frequent previews cannot hide a product's Stable release. */
async function listReleases(
  product: ProductConfig,
  githubToken: string,
): Promise<GitHubRelease[]> {
  const releases: GitHubRelease[] = [];
  for (let page = 1; page <= 100; page++) {
    const response = await fetch(
      `https://api.github.com/repos/${product.githubRepo}/releases?per_page=100${page === 1 ? "" : `&page=${page}`}`,
      {
        headers: makeHeaders(product, githubToken),
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!response.ok)
      throw new Error(
        `GitHub API returned ${response.status}: ${response.statusText}`,
      );
    const batch = (await response.json()) as GitHubRelease[];
    releases.push(...batch);
    if (batch.length < 100) return releases;
  }
  throw new Error(`${product.id}: release pagination limit exceeded`);
}

/** Fetch releases for a Tauri product (has latest.json asset with platform binaries). */
export async function fetchTauriReleases(
  product: ProductConfig,
  githubToken: string,
  channel = "stable",
): Promise<TauriFetchResult | null> {
  const releases = await listReleases(product, githubToken);
  const rule = channelsFor(product)[channel];
  if (!rule) throw new Error(`Unsupported channel ${product.id}/${channel}`);
  const filtered = publicSemanticReleases(
    releases.filter(
      (release) =>
        rule.requiredAsset === undefined ||
        release.assets.some((asset) => asset.name === rule.requiredAsset),
    ),
    rule.tagPrefix,
    rule.releaseKind,
  );

  const latestRelease = filtered[0];
  if (!latestRelease) return null;

  const asset = latestRelease.assets.find((a) => a.name === "latest.json");
  if (!asset) return null;

  const jsonRes = await fetch(asset.browser_download_url, {
    headers: { "User-Agent": `${product.id}-update-server` },
    redirect: "follow",
    signal: AbortSignal.timeout(15_000),
  });
  if (!jsonRes.ok) {
    throw new Error(`Failed to fetch latest.json: ${jsonRes.status}`);
  }

  if (Number(jsonRes.headers.get("content-length")) > 64 * 1024)
    throw new Error("Oversized latest.json");
  const reader = jsonRes.body?.getReader();
  if (!reader) throw new Error("Missing latest.json body");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 64 * 1024) throw new Error("Oversized latest.json");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  const latest = JSON.parse(
    Buffer.concat(chunks).toString("utf8"),
  ) as LatestJson;
  if (
    latest.version !== latestRelease.tag_name.slice(rule.tagPrefix.length) ||
    !isValidVersion(latest.version) ||
    !latest.platforms
  ) {
    throw new Error(`${product.id}/${channel}: latest.json identity mismatch`);
  }
  if (latest.compatibility !== undefined) {
    latest.compatibility = validateCompatibility(
      latest.compatibility,
      latest.version,
    );
  } else if (
    product.compatibilityRequiredFrom &&
    compareVersions(latest.version, product.compatibilityRequiredFrom) >= 0
  ) {
    throw new Error(
      `${product.id}/${channel}: missing release compatibility metadata`,
    );
  }
  const freshNotes = extractVersionNotes(filtered, rule.tagPrefix);

  return {
    latest: {
      ...latest,
      releaseTag: latestRelease.tag_name,
      releaseAssets: latestRelease.assets.map((asset) => ({
        name: asset.name,
        browser_download_url: asset.browser_download_url,
      })),
    },
    freshNotes,
  };
}

/** Fetch releases for a non-Tauri product (just version + notes from tags). */
export async function fetchSimpleReleases(
  product: ProductConfig,
  githubToken: string,
): Promise<SimpleFetchResult | null> {
  const headers = makeHeaders(product, githubToken);

  const res = await fetch(
    `https://api.github.com/repos/${product.githubRepo}/releases?per_page=100`,
    { headers },
  );
  if (!res.ok) {
    throw new Error(`GitHub API returned ${res.status}: ${res.statusText}`);
  }

  const releases = (await res.json()) as GitHubRelease[];
  const filtered = publicSemanticReleases(releases, product.tagPrefix);

  const latestRelease = filtered[0];
  if (!latestRelease) return null;

  const version = latestRelease.tag_name.slice(product.tagPrefix.length);
  const latest: SimpleRelease = {
    version,
    notes: latestRelease.body ? stripDownloadSection(latestRelease.body) : "",
    pub_date: latestRelease.published_at || new Date().toISOString(),
  };

  const freshNotes = extractVersionNotes(filtered, product.tagPrefix);

  return { latest, freshNotes };
}

/** Read a locally hosted exact manifest/signature pair for one channel without reserializing bytes. */
export function loadLocalArtifactManifest(
  product: ProductConfig,
  channel = "stable",
): ArtifactManifestFetchResult | null {
  const artifactManifest = product.artifactManifest;
  if (!artifactManifest?.localDir) {
    throw new Error(
      `${product.id} has no localDir artifactManifest configuration`,
    );
  }
  const channelDir = path.join(artifactManifest.localDir, "channels", channel);
  const manifestPath = path.join(channelDir, artifactManifest.manifestAsset);
  const signaturePath = path.join(channelDir, artifactManifest.signatureAsset);
  if (!fs.existsSync(manifestPath) || !fs.existsSync(signaturePath)) {
    return null;
  }
  const mStat = fs.statSync(manifestPath);
  const sStat = fs.statSync(signaturePath);
  if (
    !mStat.isFile() ||
    !sStat.isFile() ||
    mStat.size <= 0 ||
    sStat.size <= 0 ||
    mStat.size > MAX_ARTIFACT_MANIFEST_BYTES ||
    sStat.size > MAX_ARTIFACT_MANIFEST_BYTES
  ) {
    throw new Error(
      `${product.id}/${channel}: invalid local artifact manifest size`,
    );
  }
  const manifest = fs.readFileSync(manifestPath);
  const signature = fs.readFileSync(signaturePath);
  const parsed = JSON.parse(manifest.toString("utf8")) as {
    version?: unknown;
    publishedAt?: unknown;
  };
  if (typeof parsed.version !== "string" || !isValidVersion(parsed.version)) {
    throw new Error(
      `${product.id}/${channel}: invalid version in local manifest`,
    );
  }
  const pub_date =
    typeof parsed.publishedAt === "string" && parsed.publishedAt.length > 0
      ? parsed.publishedAt
      : mStat.mtime.toISOString();
  return {
    latest: {
      version: parsed.version,
      pub_date,
      manifest: manifest.toString("base64"),
      signature: signature.toString("base64"),
    },
  };
}

/** Fetch an exact manifest/signature pair from one immutable GitHub release (or localDir). */
export async function fetchArtifactManifestRelease(
  product: ProductConfig,
  githubToken: string,
  channel = "stable",
): Promise<ArtifactManifestFetchResult | null> {
  const artifactManifest = product.artifactManifest;
  if (!artifactManifest) {
    throw new Error(`${product.id} has no artifactManifest configuration`);
  }
  if (artifactManifest.localDir) {
    return loadLocalArtifactManifest(product, channel);
  }
  const headers = makeHeaders(product, githubToken);
  const response = await fetch(
    `https://api.github.com/repos/${product.githubRepo}/releases?per_page=100`,
    { headers },
  );
  if (!response.ok) {
    throw new Error(
      `GitHub API returned ${response.status}: ${response.statusText}`,
    );
  }

  const releases = (await response.json()) as GitHubRelease[];
  const rule = channelsFor(product)[channel];
  if (!rule) throw new Error(`Unsupported channel ${product.id}/${channel}`);
  const latestRelease = publicSemanticReleases(
    releases,
    rule.tagPrefix,
    rule.releaseKind,
  )[0];
  if (!latestRelease) return null;

  const version = latestRelease.tag_name.slice(rule.tagPrefix.length);
  const manifestAsset = latestRelease.assets.find(
    (asset) => asset.name === artifactManifest.manifestAsset,
  );
  const signatureAsset = latestRelease.assets.find(
    (asset) => asset.name === artifactManifest.signatureAsset,
  );
  if (!manifestAsset || !signatureAsset) return null;

  const [manifest, signature] = await Promise.all([
    fetchReleaseAsset(product, manifestAsset.browser_download_url),
    fetchReleaseAsset(product, signatureAsset.browser_download_url),
  ]);
  let pub_date = latestRelease.published_at || new Date().toISOString();
  try {
    const parsed = JSON.parse(manifest.toString("utf8")) as {
      publishedAt?: unknown;
    };
    if (typeof parsed.publishedAt === "string" && parsed.publishedAt.length > 0) {
      pub_date = parsed.publishedAt;
    }
  } catch {
    // Non-JSON manifest assets keep GitHub's release timestamp.
  }
  return {
    latest: {
      version,
      pub_date,
      manifest: manifest.toString("base64"),
      signature: signature.toString("base64"),
    },
  };
}

/** Aggregate release notes for all versions newer than currentVersion. */
export function aggregateNotes(
  allNotes: VersionNotes[],
  currentVersion: string,
): string {
  const relevant = allNotes.filter(
    (n) =>
      isValidVersion(n.version) &&
      compareVersions(n.version, currentVersion) > 0,
  );
  if (relevant.length === 0) return "";
  if (relevant.length === 1) return relevant[0].notes;
  return relevant.map((n) => `## ${n.version}\n${n.notes}`).join("\n\n");
}

export function findPlatformUpdate(
  latest: LatestJson,
  target: string,
  arch: string,
  notes: string,
): PlatformUpdate | null {
  const key = `${target}-${arch}`;
  const platform = latest.platforms[key];
  if (!platform) return null;

  return {
    version: latest.version,
    notes,
    pub_date: latest.pub_date,
    url: platform.url,
    signature: platform.signature,
    ...(latest.compatibility ? { compatibility: latest.compatibility } : {}),
  };
}
