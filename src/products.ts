import * as fs from "node:fs";
import * as path from "node:path";
import { CHANNEL_ID, type ChannelConfig } from "./channels.js";
import { config } from "./config.js";
import { isValidVersion } from "./version.js";

export interface ProductConfig {
  /** Slug used in log filenames, URL paths, display */
  id: string;
  /** New releases at/above this version require authenticated database metadata. */
  compatibilityRequiredFrom?: string;
  channels?: Record<string, ChannelConfig>;
  /** Display name for stats dashboard */
  displayName: string;
  /** Hostnames that route to this product */
  hostnames: string[];
  /** GitHub owner/repo */
  githubRepo: string;
  /** Tag prefix to filter releases */
  tagPrefix: string;
  /** Whether this product uses Tauri update protocol (latest.json in GitHub releases) */
  tauriUpdates: boolean;
  /** Optional path prefix for products sharing a hostname (e.g. "/bridge"). Must start with "/". */
  pathPrefix?: string;
  /** Optional signed artifact-manifest assets for non-Tauri native clients. */
  artifactManifest?: {
    manifestAsset: string;
    signatureAsset: string;
    /** Optional local directory hosting `<localDir>/channels/<channel>/{manifestAsset,signatureAsset}` instead of GitHub Releases. */
    localDir?: string;
  };
  /** Optional stable installer asset patterns, keyed by public platform id. */
  downloads?: Record<string, { asset: string }>;
}

export function validateProduct(p: unknown, label: string): ProductConfig {
  if (typeof p !== "object" || p === null) {
    throw new Error(`${label}: must be an object`);
  }
  for (const key of ["id", "displayName", "githubRepo", "tagPrefix"]) {
    if (typeof (p as Record<string, unknown>)[key] !== "string") {
      throw new Error(`${label}.${key}: must be a string`);
    }
  }
  if (!Array.isArray((p as Record<string, unknown>).hostnames)) {
    throw new Error(`${label}.hostnames: must be an array of strings`);
  }
  if (typeof (p as Record<string, unknown>).tauriUpdates !== "boolean") {
    throw new Error(`${label}.tauriUpdates: must be a boolean`);
  }
  const pathPrefix = (p as Record<string, unknown>).pathPrefix;
  if (pathPrefix !== undefined) {
    if (typeof pathPrefix !== "string" || !pathPrefix.startsWith("/")) {
      throw new Error(
        `${label}.pathPrefix: must be a string starting with "/"`,
      );
    }
  }
  const artifactManifest = (p as Record<string, unknown>).artifactManifest;
  if (artifactManifest !== undefined) {
    if (
      typeof artifactManifest !== "object" ||
      artifactManifest === null ||
      typeof (artifactManifest as Record<string, unknown>).manifestAsset !==
        "string" ||
      typeof (artifactManifest as Record<string, unknown>).signatureAsset !==
        "string"
    ) {
      throw new Error(
        `${label}.artifactManifest: must contain manifestAsset and signatureAsset strings`,
      );
    }
    const localDir = (artifactManifest as Record<string, unknown>).localDir;
    if (localDir !== undefined) {
      if (
        typeof localDir !== "string" ||
        !path.isAbsolute(localDir) ||
        localDir.split(/[\\/]/).includes("..")
      ) {
        throw new Error(
          `${label}.artifactManifest.localDir: must be a clean absolute path`,
        );
      }
    }
    if ((p as Record<string, unknown>).tauriUpdates !== false) {
      throw new Error(
        `${label}: artifactManifest and tauriUpdates cannot both be enabled`,
      );
    }
  }
  const downloads = (p as Record<string, unknown>).downloads;
  if (downloads !== undefined) {
    if (
      (p as Record<string, unknown>).tauriUpdates !== true ||
      !downloads ||
      typeof downloads !== "object" ||
      Array.isArray(downloads) ||
      Object.keys(downloads).length === 0
    ) {
      throw new Error(
        `${label}.downloads: requires a Tauri product and platform patterns`,
      );
    }
    for (const [platform, rule] of Object.entries(downloads)) {
      if (
        !CHANNEL_ID.test(platform) ||
        !rule ||
        typeof rule !== "object" ||
        Array.isArray(rule) ||
        typeof (rule as Record<string, unknown>).asset !== "string" ||
        !(rule as { asset: string }).asset ||
        /[/\\]/.test((rule as { asset: string }).asset)
      ) {
        throw new Error(
          `${label}.downloads.${platform}: invalid asset pattern`,
        );
      }
    }
  }
  const product = p as ProductConfig;
  if (
    product.compatibilityRequiredFrom !== undefined &&
    (!product.tauriUpdates ||
      typeof product.compatibilityRequiredFrom !== "string" ||
      !isValidVersion(product.compatibilityRequiredFrom))
  ) {
    throw new Error(
      `${label}.compatibilityRequiredFrom: requires a Tauri product and numeric version`,
    );
  }
  if (product.channels !== undefined) {
    if (
      (!product.tauriUpdates && !product.artifactManifest) ||
      !product.channels ||
      Array.isArray(product.channels) ||
      typeof product.channels !== "object"
    ) {
      throw new Error(
        `${label}.channels: requires a Tauri or artifactManifest product and a channel registry`,
      );
    }
    for (const [id, channel] of Object.entries(product.channels)) {
      if (
        !CHANNEL_ID.test(id) ||
        !channel ||
        typeof channel.displayName !== "string" ||
        !channel.displayName.trim() ||
        typeof channel.tagPrefix !== "string" ||
        !channel.tagPrefix ||
        !["release", "prerelease"].includes(channel.releaseKind) ||
        (channel.automaticInstall !== undefined &&
          typeof channel.automaticInstall !== "boolean") ||
        (channel.automaticInstallTargets !== undefined &&
          (!Array.isArray(channel.automaticInstallTargets) ||
            channel.automaticInstallTargets.length > 32 ||
            new Set(channel.automaticInstallTargets).size !==
              channel.automaticInstallTargets.length ||
            channel.automaticInstallTargets.some(
              (target) =>
                typeof target !== "string" ||
                !/^[a-z][a-z0-9_]{0,31}-[a-z0-9][a-z0-9_-]{0,63}$/.test(target),
            ))) ||
        (channel.requiredAsset !== undefined &&
          (typeof channel.requiredAsset !== "string" ||
            !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(channel.requiredAsset)))
      ) {
        throw new Error(`${label}.channels.${id}: invalid channel rule`);
      }
    }
    if (
      product.channels.stable?.releaseKind !== "release" ||
      product.channels.stable.tagPrefix !== product.tagPrefix
    ) {
      throw new Error(
        `${label}.channels.stable: must preserve legacy Stable selection`,
      );
    }
  }
  return product;
}

/** Parse a JSON file that contains either a single product object or an array of products. */
function parseProductFile(filePath: string): ProductConfig[] {
  const raw = fs.readFileSync(filePath, "utf-8");
  const data: unknown = JSON.parse(raw);
  const fileName = path.basename(filePath);

  if (Array.isArray(data)) {
    return data.map((item, i) => validateProduct(item, `${fileName}[${i}]`));
  }
  return [validateProduct(data, fileName)];
}

function loadProducts(): ProductConfig[] {
  const configPath = path.resolve(config.productsConfig);

  let stat: fs.Stats;
  try {
    stat = fs.statSync(configPath);
  } catch {
    console.error(
      `\nFATAL: Cannot read products config: ${configPath}\n` +
        "Set PRODUCTS_CONFIG env var or create products.json (file) or products.d/ (directory).\n" +
        "See products.sample.json for the expected format.\n",
    );
    process.exit(1);
  }

  const allProducts: ProductConfig[] = [];

  if (stat.isDirectory()) {
    const files = fs
      .readdirSync(configPath)
      .filter((f) => f.endsWith(".json"))
      .sort();
    if (files.length === 0) {
      console.error(
        `\nFATAL: No .json files found in products directory: ${configPath}\n`,
      );
      process.exit(1);
    }
    for (const file of files) {
      try {
        allProducts.push(...parseProductFile(path.join(configPath, file)));
      } catch (err) {
        console.error(
          `\nFATAL: Invalid product config in ${path.join(configPath, file)}\n`,
          err,
        );
        process.exit(1);
      }
    }
  } else {
    try {
      allProducts.push(...parseProductFile(configPath));
    } catch (err) {
      console.error(`\nFATAL: Invalid products config: ${configPath}\n`, err);
      process.exit(1);
    }
  }

  if (allProducts.length === 0) {
    console.error("\nFATAL: No products defined in config\n");
    process.exit(1);
  }

  return allProducts;
}

export const products: ProductConfig[] = loadProducts();

/** Build hostname -> products lookup map (multiple products can share a hostname via pathPrefix) */
export const productsByHostname = new Map<string, ProductConfig[]>();
for (const p of products) {
  for (const h of p.hostnames) {
    const existing = productsByHostname.get(h) ?? [];
    existing.push(p);
    productsByHostname.set(h, existing);
  }
}

/** Build id -> product lookup map */
export const productById = new Map<string, ProductConfig>();
for (const p of products) {
  productById.set(p.id, p);
}

/**
 * Find the product for a hostname + pathname.
 * Products with a pathPrefix are checked first (longest prefix wins).
 * A product without a pathPrefix is the fallback for that hostname.
 */
export function findProduct(
  hostname: string,
  pathname: string,
): { product: ProductConfig; remainingPath: string } | undefined {
  const candidates = productsByHostname.get(hostname);
  if (!candidates) return undefined;

  // Sort: products with pathPrefix first (longest first), then without
  const sorted = [...candidates].sort((a, b) => {
    if (a.pathPrefix && !b.pathPrefix) return -1;
    if (!a.pathPrefix && b.pathPrefix) return 1;
    if (a.pathPrefix && b.pathPrefix)
      return b.pathPrefix.length - a.pathPrefix.length;
    return 0;
  });

  for (const p of sorted) {
    if (p.pathPrefix) {
      if (
        pathname === p.pathPrefix ||
        pathname.startsWith(`${p.pathPrefix}/`)
      ) {
        return {
          product: p,
          remainingPath: pathname.slice(p.pathPrefix.length) || "/",
        };
      }
    } else {
      return { product: p, remainingPath: pathname };
    }
  }

  return undefined;
}
