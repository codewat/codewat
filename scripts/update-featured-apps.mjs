import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

const USERNAME = process.env.GITHUB_USERNAME || "codewat";
const TOKEN = process.env.GITHUB_TOKEN || "";
const REFRESH_SCREENSHOTS = process.env.REFRESH_SCREENSHOTS === "true";
const SKIP_SCREENSHOTS = process.env.SKIP_SCREENSHOTS === "true";
const LOCAL_REPOS_FILE = process.env.LOCAL_REPOS_FILE || "";

const ROOT_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const README_PATH = path.join(ROOT_DIR, "README.md");
const CONFIG_PATH = path.join(ROOT_DIR, "featured-apps.json");
const PREVIEWS_DIR = path.join(ROOT_DIR, "previews");

const START_MARKER = "<!-- FEATURED_APPS:START -->";
const END_MARKER = "<!-- FEATURED_APPS:END -->";

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    return { topic: "featured", excludeRepos: [USERNAME], apps: [] };
  }
  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  return {
    topic: (raw.topic || "featured").toLowerCase(),
    excludeRepos: (raw.excludeRepos || [USERNAME]).map((r) => r.toLowerCase()),
    apps: Array.isArray(raw.apps) ? raw.apps : [],
  };
}

function normalizeUrl(url) {
  if (!url || typeof url !== "string") return "";
  const trimmed = url.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

function slugify(name) {
  return name.toLowerCase().replace(/[^a-z0-9-_]+/g, "-");
}

function prettifyRepoName(name) {
  return name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

function escapeCell(text) {
  return String(text || "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeAttr(text) {
  return escapeCell(text).replace(/"/g, "&quot;");
}

function truncate(text, maxLen = 140) {
  const clean = escapeCell(text);
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

async function fetchUserRepos() {
  if (LOCAL_REPOS_FILE && fs.existsSync(LOCAL_REPOS_FILE)) {
    return JSON.parse(fs.readFileSync(LOCAL_REPOS_FILE, "utf8"));
  }

  const repos = [];
  let page = 1;

  while (true) {
    const url = `https://api.github.com/users/${encodeURIComponent(USERNAME)}/repos?type=owner&sort=pushed&per_page=100&page=${page}`;
    const headers = {
      Accept: "application/vnd.github+json",
      "User-Agent": `${USERNAME}-profile-updater`,
    };
    if (TOKEN) {
      headers.Authorization = `Bearer ${TOKEN}`;
    }

    const res = await fetch(url, { headers });
    if (!res.ok) {
      throw new Error(`GitHub API error (${res.status}): ${await res.text()}`);
    }

    const batch = await res.json();
    if (!Array.isArray(batch) || batch.length === 0) break;
    repos.push(...batch);
    if (batch.length < 100) break;
    page += 1;
  }

  return repos;
}

function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_PATH,
    "playwright",
    "/tmp/pw/node_modules/playwright",
  ].filter(Boolean);

  for (const mod of candidates) {
    try {
      return require(mod);
    } catch {
      // try next candidate
    }
  }
  return null;
}

async function inspectAndCapture(apps) {
  if (SKIP_SCREENSHOTS) return;

  const needsBrowser = apps.some((app) => {
    const needsScreenshot = !app.externalPreview && (!fs.existsSync(app.previewFilePath) || REFRESH_SCREENSHOTS);
    const needsMeta = !app.hasExplicitTitle || !app.hasExplicitDescription;
    return needsScreenshot || needsMeta;
  });

  if (!needsBrowser) return;

  const pw = loadPlaywright();
  if (!pw) {
    console.warn("Playwright not found; skipping screenshot & live metadata capture.");
    return;
  }

  fs.mkdirSync(PREVIEWS_DIR, { recursive: true });

  const browser = await pw.chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      deviceScaleFactor: 1,
    });

    for (const app of apps) {
      const needsScreenshot = !app.externalPreview && (!fs.existsSync(app.previewFilePath) || REFRESH_SCREENSHOTS);
      const needsMeta = !app.hasExplicitTitle || !app.hasExplicitDescription;

      if (!needsScreenshot && !needsMeta) continue;

      const page = await context.newPage();
      try {
        console.log(`Visiting ${app.repo} -> ${app.liveUrl}`);
        try {
          await page.goto(app.liveUrl, { waitUntil: "networkidle", timeout: 25000 });
        } catch {
          await page.goto(app.liveUrl, { waitUntil: "load", timeout: 25000 });
        }

        // Allow client-side hydration, fonts, and transitions to settle
        await page.waitForTimeout(1500);

        if (needsMeta) {
          const meta = await page.evaluate(() => {
            const title = (document.title || "").trim();
            const descEl =
              document.querySelector('meta[name="description"]') ||
              document.querySelector('meta[property="og:description"]');
            const description = (descEl?.getAttribute("content") || "").trim();
            return { title, description };
          });

          if (!app.hasExplicitTitle && meta.title) {
            app.title = meta.title;
          }
          if (!app.hasExplicitDescription && meta.description) {
            app.description = truncate(meta.description);
          }
        }

        if (needsScreenshot) {
          await page.screenshot({
            path: app.previewFilePath,
            type: "png",
            fullPage: false,
          });
          console.log(`Captured preview: ${path.relative(ROOT_DIR, app.previewFilePath)}`);
        }
      } catch (err) {
        console.warn(`Failed to inspect/capture ${app.repo} (${app.liveUrl}): ${err.message}`);
      } finally {
        await page.close();
      }
    }

    await context.close();
  } finally {
    await browser.close();
  }
}

function cleanupStalePreviews(apps) {
  if (!fs.existsSync(PREVIEWS_DIR)) return;

  const activeFiles = new Set(
    apps
      .filter((app) => !app.externalPreview)
      .map((app) => path.basename(app.previewFilePath))
  );

  for (const file of fs.readdirSync(PREVIEWS_DIR)) {
    if (!file.endsWith(".png")) continue;
    if (!activeFiles.has(file)) {
      fs.unlinkSync(path.join(PREVIEWS_DIR, file));
      console.log(`Removed stale preview: previews/${file}`);
    }
  }
}

function buildTable(apps) {
  const header = [
    "| Preview | Application | What It Does | Links |",
    "| :---: | :--- | :--- | :--- |",
  ];

  const rows = apps.map((app) => {
    const title = escapeCell(app.title);
    const description = escapeCell(app.description || "Live web application");
    const alt = escapeAttr(app.title);

    let previewImg;
    if (app.externalPreview) {
      previewImg = `<img src="${app.externalPreview}" width="160" alt="${alt}" />`;
    } else if (fs.existsSync(app.previewFilePath)) {
      const fileName = path.basename(app.previewFilePath);
      const rawUrl = `https://raw.githubusercontent.com/${USERNAME}/${USERNAME}/main/previews/${fileName}`;
      previewImg = `<img src="${rawUrl}" width="160" alt="${alt}" />`;
    } else {
      previewImg = `<img src="https://img.shields.io/badge/Live_Preview-0ea5e9?style=for-the-badge&logo=vercel&logoColor=white" width="140" alt="${alt}" />`;
    }

    const links = `[Live App](${app.liveUrl}) · [Code](${app.repoUrl})`;
    return `| ${previewImg} | **${title}** | ${description} | ${links} |`;
  });

  return [...header, ...rows].join("\n");
}

function updateReadme(tableMarkdown) {
  const readme = fs.readFileSync(README_PATH, "utf8");
  const startIdx = readme.indexOf(START_MARKER);
  const endIdx = readme.indexOf(END_MARKER);

  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    throw new Error(`Could not find ${START_MARKER} ... ${END_MARKER} markers in README.md`);
  }

  const before = readme.slice(0, startIdx + START_MARKER.length);
  const after = readme.slice(endIdx);
  const updated = `${before}\n${tableMarkdown}\n${after}`;

  fs.writeFileSync(README_PATH, updated, "utf8");
}

async function main() {
  const config = loadConfig();
  const repos = await fetchUserRepos();

  const repoMap = new Map(repos.map((r) => [r.name.toLowerCase(), r]));
  const configMap = new Map(config.apps.map((a) => [a.repo.toLowerCase(), a]));
  const excludeSet = new Set(config.excludeRepos);

  // 1. Auto-discovered repos tagged with the configured topic (newest pushed first)
  const autoDiscovered = repos
    .filter((repo) => {
      const key = repo.name.toLowerCase();
      if (repo.fork || repo.archived || repo.private) return false;
      if (excludeSet.has(key)) return false;

      const topics = (repo.topics || []).map((t) => t.toLowerCase());
      if (!topics.includes(config.topic)) return false;

      const override = configMap.get(key);
      if (override?.pinned) return false; // handled in pinned section

      const liveUrl = normalizeUrl(override?.liveUrl || repo.homepage);
      return Boolean(liveUrl);
    })
    .sort((a, b) => new Date(b.pushed_at || 0) - new Date(a.pushed_at || 0))
    .map((repo) => {
      const key = repo.name.toLowerCase();
      const override = configMap.get(key) || {};
      const slug = slugify(repo.name);
      return {
        repo: repo.name,
        repoUrl: repo.html_url || `https://github.com/${USERNAME}/${repo.name}`,
        liveUrl: normalizeUrl(override.liveUrl || repo.homepage),
        title: override.title || prettifyRepoName(repo.name),
        hasExplicitTitle: Boolean(override.title),
        description: override.description || repo.description || "",
        hasExplicitDescription: Boolean(override.description || repo.description),
        externalPreview: override.preview || "",
        previewFilePath: path.join(PREVIEWS_DIR, `${slug}.png`),
      };
    });

  // 2. Pinned entries from featured-apps.json (in configured order)
  const pinnedApps = config.apps
    .filter((entry) => entry.pinned !== false)
    .map((entry) => {
      const ghRepo = repoMap.get(entry.repo.toLowerCase());
      const liveUrl = normalizeUrl(entry.liveUrl || ghRepo?.homepage);
      if (!liveUrl) return null;

      const repoName = ghRepo?.name || entry.repo;
      const slug = slugify(repoName);
      return {
        repo: repoName,
        repoUrl: ghRepo?.html_url || `https://github.com/${USERNAME}/${repoName}`,
        liveUrl,
        title: entry.title || prettifyRepoName(repoName),
        hasExplicitTitle: Boolean(entry.title),
        description: entry.description || ghRepo?.description || "",
        hasExplicitDescription: Boolean(entry.description || ghRepo?.description),
        externalPreview: entry.preview || "",
        previewFilePath: path.join(PREVIEWS_DIR, `${slug}.png`),
      };
    })
    .filter(Boolean);

  const combined = [...autoDiscovered, ...pinnedApps];

  if (combined.length === 0) {
    console.warn("No featured apps found; leaving README unchanged.");
    return;
  }

  await inspectAndCapture(combined);
  cleanupStalePreviews(combined);

  const tableMarkdown = buildTable(combined);
  updateReadme(tableMarkdown);

  console.log(`Updated README.md with ${combined.length} featured live apps (${autoDiscovered.length} auto-discovered, ${pinnedApps.length} pinned).`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
