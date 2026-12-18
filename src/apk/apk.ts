import { unzipSync } from "fflate";
import { parseAxml } from "./axml";

/** One installable file: a plain APK, or the APKs inside a split bundle (.apks). */
export interface ApkPart {
  name: string;
  blob: Blob;
}

export interface AppPackage {
  fileName: string;
  packageName: string;
  versionName: string;
  versionCode: number | null;
  minSdk: number | null;
  testOnly: boolean;
  /** Fully qualified classes of receivers protected by BIND_DEVICE_ADMIN. */
  adminReceivers: string[];
  parts: ApkPart[];
  size: number;
}

const BIND_DEVICE_ADMIN = "android.permission.BIND_DEVICE_ADMIN";

/** Presence check only; Android still verifies certificates, signatures and update keys. */
function requireSigningData(bytes: Uint8Array, name: string): void {
  const entries = unzipSync(bytes, { filter: (f) => /^META-INF\/[^/]+$/i.test(f.name) });
  const names = Object.keys(entries).filter((n) => entries[n].length > 0).map((n) => n.toUpperCase());
  if (names.includes("META-INF/MANIFEST.MF") && names.some((n) => /\.(RSA|DSA|EC)$/.test(n) && names.includes(n.replace(/\.[^.]+$/, ".SF")))) return;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The ZIP comment is at most 65535 bytes; its length identifies the real end record.
  for (let end = bytes.length - 22; end >= Math.max(0, bytes.length - 22 - 65535); end--) {
    if (view.getUint32(end, true) !== 0x06054b50 || end + 22 + view.getUint16(end + 20, true) !== bytes.length) continue;
    const central = view.getUint32(end + 16, true);
    if (central < 32 || central > end || new TextDecoder().decode(bytes.subarray(central - 16, central)) !== "APK Sig Block 42") break;
    const size = Number(view.getBigUint64(central - 24, true));
    if (!Number.isSafeInteger(size) || size < 24 || size > central - 8) break;
    const start = central - size - 8;
    if (view.getBigUint64(start, true) !== BigInt(size)) break;
    let signed = false;
    let at = start + 8;
    const limit = central - 24;
    while (at + 12 <= limit) {
      const length = Number(view.getBigUint64(at, true));
      if (!Number.isSafeInteger(length) || length < 4 || length > limit - at - 8) break;
      const id = view.getUint32(at + 8, true);
      if (length > 4 && [0x7109871a, 0xf05368c0, 0x1b93ad61].includes(id)) signed = true;
      at += 8 + length;
    }
    if (at === limit && signed) return;
    break;
  }
  throw new Error(`${name}: APK is unsigned or its signing data is malformed. Load a signed APK; updates need a signing key compatible with the installed app.`);
}

function readManifest(apkBytes: Uint8Array) {
  const files = unzipSync(apkBytes, { filter: (f) => f.name === "AndroidManifest.xml" });
  const manifest = files["AndroidManifest.xml"];
  if (!manifest) throw new Error("This file has no AndroidManifest.xml. Is it an APK?");
  const elements = parseAxml(manifest);
  const find = (tag: string) => elements.find((e) => e.tag === tag)?.attrs ?? {};

  const pkg = String(find("manifest").package ?? "");
  if (!pkg) throw new Error("The APK manifest has no package name.");
  const qualify = (name: unknown) => {
    const n = String(name ?? "");
    return n.startsWith(".") ? pkg + n : n.includes(".") ? n : `${pkg}.${n}`;
  };
  const num = (v: unknown) => (typeof v === "number" ? v : v != null && v !== "" ? Number(v) : null);

  return {
    packageName: pkg,
    versionName: String(find("manifest").versionName ?? "unknown"),
    versionCode: num(find("manifest").versionCode),
    minSdk: num(find("uses-sdk").minSdkVersion),
    testOnly: find("application").testOnly === true,
    adminReceivers: elements
      .filter((e) => e.tag === "receiver" && e.attrs.permission === BIND_DEVICE_ADMIN)
      .map((e) => qualify(e.attrs.name)),
  };
}

/** Reads package details from an .apk, or from base.apk inside an .apks split bundle. */
export async function inspectAppFile(file: Blob & { name: string }): Promise<AppPackage> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const isBundle = /\.apks$/i.test(file.name);

  if (!isBundle) {
    const manifest = readManifest(bytes);
    requireSigningData(bytes, file.name);
    return { fileName: file.name, ...manifest, parts: [{ name: "base.apk", blob: file }], size: file.size };
  }

  const entries = unzipSync(bytes, { filter: (f) => /\.apk$/i.test(f.name) });
  const names = Object.keys(entries);
  const baseName = names.find((n) => /(^|\/)base(-master)?\.apk$/i.test(n)) ?? names.find((n) => !/split/i.test(n));
  if (!baseName) throw new Error("This .apks bundle has no base APK.");

  const parts: ApkPart[] = names.map((n) => ({
    name: n.split("/").pop() ?? n,
    blob: new Blob([entries[n] as BlobPart], { type: "application/vnd.android.package-archive" }),
  }));
  for (const name of names) requireSigningData(entries[name], name);
  return { fileName: file.name, ...readManifest(entries[baseName]), parts, size: file.size };
}

export async function sha256Hex(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
