import { unzipSync, zipSync, strFromU8, strToU8 } from "fflate";
import type { MindMap } from "./types";
import { ICON_PRESETS } from "./presets";

const PRESET_KEYS = new Set(ICON_PRESETS.map((p) => p.key));

type IconTarget = "node" | "spec";

type IconPackEntry = {
  target: IconTarget;
  id: string;
  file: string;
};

type IconManifest = {
  version: 1;
  icons: IconPackEntry[];
};

function isCustomIcon(icon?: string): icon is string {
  return !!icon && !PRESET_KEYS.has(icon);
}

function extForMime(mime: string): string {
  if (mime.includes("png")) return "png";
  if (mime.includes("jpeg") || mime.includes("jpg")) return "jpg";
  if (mime.includes("webp")) return "webp";
  if (mime.includes("gif")) return "gif";
  return "img";
}

function mimeForExt(ext: string): string {
  if (ext === "png") return "image/png";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "gif") return "image/gif";
  if (ext === "webp") return "image/webp";
  return "application/octet-stream";
}

function dataUrlToBytes(dataUrl: string): { data: Uint8Array; ext: string } | null {
  const comma = dataUrl.indexOf(",");
  if (!dataUrl.startsWith("data:") || comma < 0) return null;
  const meta = dataUrl.slice(5, comma);
  const payload = dataUrl.slice(comma + 1);
  const ext = extForMime(meta);
  if (!meta.includes("base64")) {
    return { data: strToU8(decodeURIComponent(payload)), ext };
  }
  const bin = atob(payload);
  const data = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i);
  return { data, ext };
}

function bytesToDataUrl(bytes: Uint8Array, ext: string): string {
  let bin = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return `data:${mimeForExt(ext)};base64,${btoa(bin)}`;
}

async function iconToBytes(
  icon: string
): Promise<{ data: Uint8Array; ext: string } | null> {
  const inline = dataUrlToBytes(icon);
  if (inline) return inline;
  if (!icon.startsWith("http://") && !icon.startsWith("https://")) return null;
  try {
    const res = await fetch(icon);
    if (!res.ok) return null;
    const mime = res.headers.get("content-type") ?? "";
    return {
      data: new Uint8Array(await res.arrayBuffer()),
      ext: extForMime(mime),
    };
  } catch {
    return null;
  }
}

/** Zip of every uploaded icon, named so it can be put back on the same box. */
export async function buildIconZip(map: MindMap): Promise<Uint8Array | null> {
  const files: Record<string, Uint8Array> = {};
  const icons: IconPackEntry[] = [];
  let n = 0;

  async function add(target: IconTarget, id: string, icon: string) {
    const packed = await iconToBytes(icon);
    if (!packed) return;
    const file = `icons/${n}.${packed.ext}`;
    n += 1;
    files[file] = packed.data;
    icons.push({ target, id, file });
  }

  for (const node of map.nodes) {
    if (isCustomIcon(node.icon)) await add("node", node.id, node.icon);
  }
  for (const spec of map.specs ?? []) {
    if (isCustomIcon(spec.icon)) await add("spec", spec.id, spec.icon);
  }
  if (icons.length === 0) return null;

  const manifest: IconManifest = { version: 1, icons };
  files["manifest.json"] = strToU8(JSON.stringify(manifest, null, 2));
  return zipSync(files);
}

/**
 * Put each image in the zip back onto the box or specialization it was
 * exported from. Ids that are not on this tree are skipped.
 */
export function applyIconZip(
  map: MindMap,
  zipBytes: Uint8Array
): { map: MindMap; applied: number; skipped: number } {
  const files = unzipSync(zipBytes);
  const raw = files["manifest.json"];
  if (!raw) throw new Error("Missing manifest");
  const manifest = JSON.parse(strFromU8(raw)) as IconManifest;
  if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.icons)) {
    throw new Error("Not an icon pack");
  }

  const nodeIcons = new Map<string, string>();
  const specIcons = new Map<string, string>();
  let skipped = 0;

  for (const entry of manifest.icons) {
    const file = files[entry.file];
    if (
      !file ||
      !entry.id ||
      (entry.target !== "node" && entry.target !== "spec")
    ) {
      skipped += 1;
      continue;
    }
    const ext = entry.file.split(".").pop()?.toLowerCase() || "webp";
    const url = bytesToDataUrl(file, ext);
    if (entry.target === "node") nodeIcons.set(entry.id, url);
    else specIcons.set(entry.id, url);
  }

  let applied = 0;
  const nodes = map.nodes.map((node) => {
    const icon = nodeIcons.get(node.id);
    if (!icon) return node;
    applied += 1;
    nodeIcons.delete(node.id);
    return { ...node, icon };
  });
  const specs = (map.specs ?? []).map((spec) => {
    const icon = specIcons.get(spec.id);
    if (!icon) return spec;
    applied += 1;
    specIcons.delete(spec.id);
    return { ...spec, icon };
  });
  skipped += nodeIcons.size + specIcons.size;
  return { map: { ...map, nodes, specs }, applied, skipped };
}
