import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", () => ({
  config: { productsConfig: "products.sample.json" },
}));

import { loadLocalArtifactManifest } from "../src/github.js";
import { type ProductConfig, validateProduct } from "../src/products.js";

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeLocalProduct(localDir: string): ProductConfig {
  return validateProduct(
    {
      id: "vesper-test",
      displayName: "Vesper Test",
      hostnames: ["updates.example.com"],
      pathPrefix: "/vesper",
      githubRepo: "example/vesper",
      tagPrefix: "v",
      tauriUpdates: false,
      artifactManifest: {
        manifestAsset: "manifest.json",
        signatureAsset: "manifest.sig",
        localDir,
      },
      channels: {
        stable: {
          displayName: "Stable",
          tagPrefix: "v",
          releaseKind: "release",
        },
        latest: {
          displayName: "Latest",
          tagPrefix: "latest-v",
          releaseKind: "prerelease",
        },
      },
    },
    "fixture",
  );
}

describe("local artifact manifest feeds", () => {
  it("loads exact raw manifest and signature bytes per channel without reserializing", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "saus-local-"));
    tmpDirs.push(root);
    const stableDir = path.join(root, "channels", "stable");
    fs.mkdirSync(stableDir, { recursive: true });
    const rawManifest =
      '{\n  "schemaVersion": 1,\n  "version": "0.1.1",\n  "publishedAt": "2026-12-23T00:00:00Z"\n}\n';
    const rawSig = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    fs.writeFileSync(path.join(stableDir, "manifest.json"), rawManifest);
    fs.writeFileSync(path.join(stableDir, "manifest.sig"), rawSig);

    const product = makeLocalProduct(root);
    const stable = loadLocalArtifactManifest(product, "stable");
    expect(stable).not.toBeNull();
    expect(stable?.latest.version).toBe("0.1.1");
    expect(stable?.latest.pub_date).toBe("2026-12-23T00:00:00Z");
    expect(
      Buffer.from(stable?.latest.manifest ?? "", "base64").toString("utf8"),
    ).toBe(rawManifest);
    expect(Buffer.from(stable?.latest.signature ?? "", "base64")).toEqual(
      rawSig,
    );
    expect(loadLocalArtifactManifest(product, "latest")).toBeNull();
  });

  it("rejects relative or traversing localDir values", () => {
    for (const bad of ["relative/path", "/srv/../etc"]) {
      expect(() =>
        validateProduct(
          {
            id: "bad",
            displayName: "Bad",
            hostnames: [],
            githubRepo: "o/r",
            tagPrefix: "v",
            tauriUpdates: false,
            artifactManifest: {
              manifestAsset: "m.json",
              signatureAsset: "m.sig",
              localDir: bad,
            },
          },
          "fixture",
        ),
      ).toThrow();
    }
  });
});
