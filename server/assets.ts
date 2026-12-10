import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface ListingAssetsPayload {
  iconUri: string | null;
  media: Array<{ id: string; title: string; caption: string; uri: string }>;
  overview: string;
  version: string;
  description: string;
}

let cachedAssets: ListingAssetsPayload | null = null;

async function findPluginRoot(): Promise<string | null> {
  const candidates: string[] = [process.cwd()];
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(here, path.resolve(here, ".."), path.resolve(here, "../.."));
  } catch {
    // Ignore when bundled without file URL.
  }

  const home = process.env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
  try {
    const cfg = JSON.parse(await readFile(path.join(home, "config.json"), "utf8")) as {
      plugins?: Record<string, { path?: string; directory?: string; source?: string }>;
    };
    const entry = cfg.plugins?.mcpsly;
    if (entry?.path) candidates.push(entry.path);
    if (entry?.directory) candidates.push(entry.directory);
    if (entry?.source && path.isAbsolute(entry.source)) candidates.push(entry.source);
  } catch {
    // Ignore config read failures.
  }

  const managedDir = path.join(home, "plugins", "mcpsly");
  if (existsSync(managedDir)) {
    try {
      const subdirs = await readdir(managedDir, { withFileTypes: true });
      for (const sub of subdirs) {
        if (!sub.isDirectory()) continue;
        candidates.push(
          path.join(managedDir, sub.name, "checkout"),
          path.join(managedDir, sub.name, "node_modules", "mcpsly"),
          path.join(managedDir, sub.name),
        );
      }
    } catch {
      // Ignore unreadable managed dir.
    }
  }

  for (const dir of candidates) {
    if (existsSync(path.join(dir, "paseo-plugin.json")) && existsSync(path.join(dir, "assets"))) {
      return dir;
    }
  }
  return null;
}

async function readPngDataUri(filePath: string): Promise<string | null> {
  if (!existsSync(filePath)) return null;
  const bytes = await readFile(filePath);
  return `data:image/png;base64,${bytes.toString("base64")}`;
}

export async function getListingAssets(): Promise<ListingAssetsPayload> {
  if (cachedAssets) return cachedAssets;

  const root = await findPluginRoot();
  if (!root) {
    return {
      iconUri: null,
      media: [],
      overview: "",
      version: "1.0.0",
      description:
        "Single source of truth for shared MCP servers across every Paseo agent and Bot, with per-session switches that carry forward to new sessions.",
    };
  }

  const [iconUri, heroUri, popoverUri, providersUri, overview, manifestRaw, pkgRaw] =
    await Promise.all([
      readPngDataUri(path.join(root, "assets", "icon.png")),
      readPngDataUri(path.join(root, "assets", "hero.png")),
      readPngDataUri(path.join(root, "assets", "popover.png")),
      readPngDataUri(path.join(root, "assets", "providers.png")),
      readFile(path.join(root, "OVERVIEW.md"), "utf8").catch(() => ""),
      readFile(path.join(root, "paseo-plugin.json"), "utf8").catch(() => "{}"),
      readFile(path.join(root, "package.json"), "utf8").catch(() => "{}"),
    ]);

  const manifest = JSON.parse(manifestRaw) as { description?: string };
  const pkg = JSON.parse(pkgRaw) as { version?: string; description?: string };

  const media: ListingAssetsPayload["media"] = [];
  if (heroUri) {
    media.push({
      id: "hero",
      title: "Per-Session Pill",
      caption:
        "Toggle any MCP server right above the composer — changes apply to the current chat and carry forward as the default for new sessions.",
      uri: heroUri,
    });
  }
  if (popoverUri) {
    media.push({
      id: "popover",
      title: "Desktop, Web & Mobile",
      caption:
        "Anchored popover on desktop and web, native bottom sheet on iOS and Android, with instant search and batch switches.",
      uri: popoverUri,
    });
  }
  if (providersUri) {
    media.push({
      id: "providers",
      title: "One Config, Every Agent",
      caption:
        "One shared mcp.json feeds Antigravity, Pi, Codex, Claude Code, OpenCode, Copilot, ACP agents, and Paseo Bots with automatic OAuth refresh.",
      uri: providersUri,
    });
  }

  cachedAssets = {
    iconUri,
    media,
    overview,
    version: pkg.version ?? "1.0.0",
    description: manifest.description ?? pkg.description ?? "",
  };
  return cachedAssets;
}
