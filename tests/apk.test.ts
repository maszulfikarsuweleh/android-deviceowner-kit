import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { inspectAppFile, sha256Hex } from "../src/apk/apk";
import { parseAxml } from "../src/apk/axml";

const here = dirname(fileURLToPath(import.meta.url));
const manifest = new Uint8Array(readFileSync(join(here, "fixtures/appium-settings.AndroidManifest.xml.bin")));

const fileOf = (bytes: Uint8Array, name: string) => new File([bytes as BlobPart], name);
// Synthetic signing entries test presence detection; Android validates the cryptography.
const apkWith = (m: Uint8Array, signed = true) => zipSync({
  "AndroidManifest.xml": m, "classes.dex": new Uint8Array([1, 2, 3]),
  ...(signed ? { "META-INF/MANIFEST.MF": new Uint8Array([1]), "META-INF/CERT.SF": new Uint8Array([1]), "META-INF/CERT.RSA": new Uint8Array([1]) } : {}),
});

function withSigningBlock(apk: Uint8Array, id: number) {
  const end = apk.length - 22;
  const offset = new DataView(apk.buffer, apk.byteOffset).getUint32(end + 16, true);
  const block = new Uint8Array(45);
  const view = new DataView(block.buffer);
  view.setBigUint64(0, 37n, true);
  view.setBigUint64(8, 5n, true);
  view.setUint32(16, id, true);
  block[20] = 1;
  view.setBigUint64(21, 37n, true);
  block.set(new TextEncoder().encode("APK Sig Block 42"), 29);
  const bytes = new Uint8Array(apk.length + block.length);
  bytes.set(apk.subarray(0, offset));
  bytes.set(block, offset);
  bytes.set(apk.subarray(offset), offset + block.length);
  new DataView(bytes.buffer).setUint32(end + block.length + 16, offset + block.length, true);
  return bytes;
}

describe("parseAxml", () => {
  it("reads elements and resolves framework attribute names", () => {
    const els = parseAxml(manifest);
    const root = els.find((e) => e.tag === "manifest")!;
    expect(root.attrs.package).toBe("io.appium.settings");
    expect(root.attrs.versionName).toBe("8.4.1");
    expect(root.attrs.versionCode).toBe(199);
    const services = els.filter((e) => e.tag === "service").map((e) => e.attrs.name);
    expect(services).toContain("io.appium.settings.LocationService");
  });

  it("rejects text that isn't binary XML", () => {
    expect(() => parseAxml(new TextEncoder().encode("<manifest/>"))).toThrow(/binary AndroidManifest/);
  });
});

describe("inspectAppFile", () => {
  it("reads package details from an APK", async () => {
    const pkg = await inspectAppFile(fileOf(apkWith(manifest), "settings.apk"));
    expect(pkg).toMatchObject({ packageName: "io.appium.settings", versionName: "8.4.1", versionCode: 199, testOnly: false, adminReceivers: [] });
    expect(pkg.parts).toHaveLength(1);
  });

  it("reads a split bundle and keeps every APK as a part", async () => {
    const bundle = zipSync({ "splits/base-master.apk": apkWith(manifest), "splits/base-arm64_v8a.apk": apkWith(manifest) });
    const pkg = await inspectAppFile(fileOf(bundle, "app.apks"));
    expect(pkg.packageName).toBe("io.appium.settings");
    expect(pkg.parts.map((p) => p.name).sort()).toEqual(["base-arm64_v8a.apk", "base-master.apk"]);
  });

  it("explains when the file is not an APK", async () => {
    await expect(inspectAppFile(fileOf(zipSync({ "readme.txt": new Uint8Array([1]) }), "x.apk"))).rejects.toThrow(/AndroidManifest/);
  });

  it("rejects an unsigned APK before upload", async () => {
    await expect(inspectAppFile(fileOf(apkWith(manifest, false), "release.apk"))).rejects.toThrow(/unsigned.*signed/i);
  });

  it.each([0x7109871a, 0xf05368c0, 0x1b93ad61])("accepts signing block scheme %s without v1 entries and preserves bytes", async (id) => {
    const file = fileOf(withSigningBlock(apkWith(manifest, false), id), "release.apk");
    const pkg = await inspectAppFile(file);
    expect(pkg.parts[0].blob).toBe(file);
  });

  it("rejects an unrelated signing block", async () => {
    await expect(inspectAppFile(fileOf(withSigningBlock(apkWith(manifest, false), 0x12345678), "x.apk"))).rejects.toThrow(/unsigned/i);
  });

  it.each(["header", "footer", "entry"] as const)("rejects malformed signing block %s lengths", async (part) => {
    const bytes = withSigningBlock(apkWith(manifest, false), 0x7109871a);
    const view = new DataView(bytes.buffer);
    const central = view.getUint32(bytes.length - 6, true);
    const offset = part === "header" ? central - 45 : part === "footer" ? central - 24 : central - 37;
    view.setBigUint64(offset, 0xffffffffffffffffn, true);
    await expect(inspectAppFile(fileOf(bytes, "broken.apk"))).rejects.toThrow(/signing data is malformed/i);
  });

  it("rejects a v1 signature file without a certificate block", async () => {
    const bytes = zipSync({ "AndroidManifest.xml": manifest, "META-INF/MANIFEST.MF": new Uint8Array([1]), "META-INF/CERT.SF": new Uint8Array([1]) });
    await expect(inspectAppFile(fileOf(bytes, "incomplete.apk"))).rejects.toThrow(/unsigned/i);
  });

  it("rejects an unsigned split even when the base has signing data", async () => {
    const bundle = zipSync({ "base.apk": apkWith(manifest), "split.apk": apkWith(manifest, false) });
    await expect(inspectAppFile(fileOf(bundle, "app.apks"))).rejects.toThrow(/split.apk.*unsigned/i);
  });

  it("hashes files with SHA-256", async () => {
    expect(await sha256Hex(new Blob(["abc"]))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});
