import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const ASSETS_DIR = path.join(ROOT, "assets");
const config = JSON.parse(fs.readFileSync(path.join(ROOT, "profile.config.json"), "utf8"));
const T = config.theme;

const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

const wrapLines = (text, maxChars, maxLines = 2) => {
  const words = String(text ?? "").split(/\s+/).filter(Boolean);
  const lines = [];
  let current = "";
  for (const word of words) {
    if ((current + " " + word).trim().length <= maxChars) {
      current = (current + " " + word).trim();
    } else {
      if (current) lines.push(current);
      current = word;
      if (lines.length === maxLines) break;
    }
  }
  if (current && lines.length < maxLines) lines.push(current);
  if (lines.length === maxLines && words.join(" ").length > lines.join(" ").length) {
    lines[maxLines - 1] = lines[maxLines - 1].slice(0, maxChars - 3).trimEnd() + "...";
  }
  return lines;
};

async function fetchJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      "User-Agent": "Sosuke-d-Mahi-readme-generator",
      Accept: "application/json",
      ...options.headers,
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function fetchAvatarDataUri(avatarUrl) {
  const localPath = path.join(ROOT, config.avatarPath || "");
  if (config.avatarPath && fs.existsSync(localPath)) {
    const ext = path.extname(localPath).slice(1).toLowerCase() || "jpeg";
    const mime = ext === "jpg" ? "image/jpeg" : `image/${ext}`;
    return `data:${mime};base64,${fs.readFileSync(localPath).toString("base64")}`;
  }
  if (!avatarUrl) return null;
  try {
    const res = await fetch(avatarUrl);
    if (!res.ok) return null;
    const mime = res.headers.get("content-type") || "image/jpeg";
    const buf = Buffer.from(await res.arrayBuffer());
    return `data:${mime};base64,${buf.toString("base64")}`;
  } catch {
    return null;
  }
}

async function fetchGitHubData(username) {
  const token = process.env.GITHUB_TOKEN;
  if (token) {
    const query = `
      query($login: String!) {
        user(login: $login) {
          avatarUrl
          repositories(first: 100, ownerAffiliations: OWNER, privacy: PUBLIC, orderBy: {field: UPDATED_AT, direction: DESC}) {
            totalCount
            nodes {
              name
              description
              stargazerCount
              primaryLanguage { name }
              url
            }
          }
          contributionsCollection {
            contributionCalendar {
              totalContributions
              weeks {
                contributionDays {
                  date
                  contributionCount
                  contributionLevel
                }
              }
            }
          }
        }
      }
    `;
    const gql = await fetchJson("https://api.github.com/graphql", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables: { login: username } }),
    });
    if (gql.errors) throw new Error(gql.errors.map((e) => e.message).join("; "));
    const u = gql.data.user;
    const levelMap = { NONE: 0, FIRST_QUARTILE: 1, SECOND_QUARTILE: 2, THIRD_QUARTILE: 3, FOURTH_QUARTILE: 4 };
    const days = u.contributionsCollection.contributionCalendar.weeks.flatMap((w) =>
      w.contributionDays.map((d) => ({
        date: d.date,
        count: d.contributionCount,
        level: levelMap[d.contributionLevel] ?? 0,
      }))
    );
    return {
      avatarUrl: u.avatarUrl,
      publicRepos: u.repositories.totalCount,
      repos: u.repositories.nodes.map((r) => ({
        name: r.name,
        description: r.description,
        stars: r.stargazerCount,
        language: r.primaryLanguage?.name || null,
        url: r.url,
      })),
      days,
      totalContributions: u.contributionsCollection.contributionCalendar.totalContributions,
    };
  }

  // Public fallback when running locally without GITHUB_TOKEN
  const [user, repos, contrib] = await Promise.all([
    fetchJson(`https://api.github.com/users/${username}`),
    fetchJson(`https://api.github.com/users/${username}/repos?per_page=100&sort=updated`),
    fetchJson(`https://github-contributions-api.jogruber.de/v4/${username}?y=last`),
  ]);

  const days = (contrib.contributions || []).map((d) => ({
    date: d.date,
    count: d.count,
    level: d.level,
  }));
  const totalContributions =
    contrib.total?.lastYear ?? days.reduce((sum, d) => sum + d.count, 0);

  return {
    avatarUrl: user.avatar_url,
    publicRepos: user.public_repos,
    repos: repos.map((r) => ({
      name: r.name,
      description: r.description,
      stars: r.stargazers_count,
      language: r.language,
      url: r.html_url,
    })),
    days,
    totalContributions,
  };
}

function computeStreaks(days) {
  const sorted = [...days].sort((a, b) => a.date.localeCompare(b.date));
  let longest = 0;
  let running = 0;
  for (const d of sorted) {
    if (d.count > 0) {
      running += 1;
      if (running > longest) longest = running;
    } else {
      running = 0;
    }
  }
  // Current streak: allow today to be 0 if day isn't over yet
  let current = 0;
  let idx = sorted.length - 1;
  if (idx >= 0 && sorted[idx].count === 0) idx -= 1;
  while (idx >= 0 && sorted[idx].count > 0) {
    current += 1;
    idx -= 1;
  }
  return { current, longest };
}

function computeMonthlyTotals(days) {
  const map = new Map();
  for (const d of days) {
    const key = d.date.slice(0, 7); // YYYY-MM
    map.set(key, (map.get(key) || 0) + d.count);
  }
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(-12)
    .map(([ym, total]) => ({
      label: months[Number(ym.slice(5, 7)) - 1],
      total,
    }));
}

function svgShell(width, height, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" fill="none">
  <style>
    .h1 { font: 600 32px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif; fill: ${T.textPrimary}; letter-spacing: -0.5px; }
    .h2 { font: 600 18px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif; fill: ${T.textPrimary}; letter-spacing: -0.2px; }
    .h3 { font: 600 15px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif; fill: ${T.textPrimary}; }
    .sub { font: 400 14px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif; fill: ${T.textSecondary}; }
    .body { font: 400 12.5px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif; fill: ${T.textSecondary}; }
    .muted { font: 400 11.5px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif; fill: ${T.textMuted}; }
    .mono { font: 500 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; fill: ${T.textSecondary}; }
    .stat { font: 600 24px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif; fill: ${T.textPrimary}; }
  </style>
  <rect width="${width}" height="${height}" rx="12" fill="${T.surface}"/>
  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="11.5" stroke="${T.border}"/>
  ${body}
</svg>\n`;
}

function renderPills(items, startX, y, height = 24, fontSize = 11) {
  let x = startX;
  return items
    .map((label) => {
      const w = Math.max(44, label.length * 7 + 20);
      const pill = `<g transform="translate(${x}, ${y})">
        <rect width="${w}" height="${height}" rx="6" fill="${T.surfaceRaised}" stroke="${T.border}"/>
        <text x="${w / 2}" y="${height / 2 + 4}" text-anchor="middle" style="font: 500 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; fill: ${T.textSecondary};">${esc(label)}</text>
      </g>`;
      x += w + 8;
      return pill;
    })
    .join("\n  ");
}

function buildHeroSvg(avatarUri) {
  const W = 880;
  const H = 228;
  const portrait = avatarUri
    ? `<clipPath id="avatarClip"><rect x="692" y="28" width="160" height="172" rx="10"/></clipPath>
       <image href="${avatarUri}" x="692" y="28" width="160" height="172" preserveAspectRatio="xMidYMid slice" clip-path="url(#avatarClip)"/>
       <rect x="692" y="28" width="160" height="172" rx="10" fill="${T.accent}" fill-opacity="0.08"/>`
    : `<rect x="692" y="28" width="160" height="172" rx="10" fill="${T.surfaceRaised}"/>
       <text x="772" y="124" text-anchor="middle" class="h1" fill="${T.accent}">${esc(config.shortName)}</text>`;

  return svgShell(
    W,
    H,
    `
  <circle cx="34" cy="36" r="4" fill="${T.accent}"/>
  <text x="46" y="40" class="mono">${esc(config.location)} · ${esc(config.username)}</text>
  <text x="28" y="80" class="h1">${esc(config.name)}</text>
  <text x="28" y="106" class="sub">${esc(config.role)}</text>
  ${renderPills(config.heroTags, 28, 124, 24, 11)}
  <text x="28" y="184" class="body" font-style="italic">${esc(config.quote)}</text>
  ${portrait}
  <rect x="692.5" y="28.5" width="159" height="171" rx="9.5" stroke="${T.border}"/>`
  );
}

function buildBuildingSvg() {
  const W = 880;
  const H = 204;
  const cardW = 196;
  const gap = 14;
  const cards = config.building.slice(0, 4).map((item, i) => {
    const x = 28 + i * (cardW + gap);
    const lines = wrapLines(item.description, 26, 2);
    return `<g transform="translate(${x}, 60)">
      <rect width="${cardW}" height="118" rx="8" fill="${T.surfaceRaised}" stroke="${T.border}"/>
      <text x="14" y="26" class="h3">${esc(item.title)}</text>
      <text x="14" y="48" class="body">${esc(lines[0] || "")}</text>
      <text x="14" y="65" class="body">${esc(lines[1] || "")}</text>
      ${renderPills(item.tags.slice(0, 2), 14, 82, 22, 10)}
    </g>`;
  });

  return svgShell(
    W,
    H,
    `
  <text x="28" y="38" class="h2">Currently Building &amp; Exploring</text>
  ${cards.join("\n  ")}`
  );
}

function buildProjectsSvg(liveRepos) {
  const W = 880;
  const H = 212;
  const repoMap = new Map(liveRepos.map((r) => [r.name.toLowerCase(), r]));
  const cardW = 404;

  const cards = config.featuredProjects.slice(0, 2).map((proj, i) => {
    const x = 28 + i * (cardW + 16);
    const live = proj.repo ? repoMap.get(proj.repo.toLowerCase()) : null;
    const desc = live?.description || proj.description;
    const lines = wrapLines(desc, 54, 2);
    const tags = [...proj.tags];
    if (live?.language && !tags.includes(live.language)) tags.unshift(live.language);
    const meta = live ? `★ ${live.stars}` : "Venture";

    return `<g transform="translate(${x}, 60)">
      <rect width="${cardW}" height="126" rx="8" fill="${T.surfaceRaised}" stroke="${T.border}"/>
      <circle cx="20" cy="24" r="4" fill="${T.accent}"/>
      <text x="32" y="29" class="h3">${esc(proj.title)}</text>
      <text x="${cardW - 16}" y="28" text-anchor="end" class="mono">${esc(meta)}</text>
      <text x="16" y="54" class="body">${esc(lines[0] || "")}</text>
      <text x="16" y="72" class="body">${esc(lines[1] || "")}</text>
      ${renderPills(tags.slice(0, 4), 16, 88, 22, 10.5)}
    </g>`;
  });

  return svgShell(
    W,
    H,
    `
  <text x="28" y="38" class="h2">Products, not assignments</text>
  ${cards.join("\n  ")}`
  );
}

function buildTechSvg() {
  const W = 880;
  const H = 232;
  const rows = config.techStack.map((row, idx) => {
    const y = 66 + idx * 38;
    const divider =
      idx > 0
        ? `<line x1="28" y1="${y - 10}" x2="${W - 28}" y2="${y - 10}" stroke="${T.border}" stroke-opacity="0.6"/>`
        : "";
    return `${divider}
    <text x="28" y="${y + 15}" class="h3">${esc(row.category)}</text>
    ${renderPills(row.items, 152, y - 2, 26, 11)}`;
  });

  return svgShell(
    W,
    H,
    `
  <text x="28" y="38" class="h2">Production-Tested Technologies</text>
  ${rows.join("\n  ")}`
  );
}

function buildActivitySvg(gh) {
  const W = 880;
  const H = 356;
  const { current, longest } = computeStreaks(gh.days);
  const monthly = computeMonthlyTotals(gh.days);

  // Build 53-week x 7-day heatmap grid
  const weeks = [];
  for (let i = 0; i < gh.days.length; i += 7) {
    weeks.push(gh.days.slice(i, i + 7));
  }
  const displayWeeks = weeks.slice(-52);
  const cell = 12;
  const gap = 3.5;
  const startX = 48;
  const startY = 74;

  const monthLabels = [];
  let lastMonth = "";
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const cells = displayWeeks
    .map((week, wi) => {
      const x = startX + wi * (cell + gap);
      const first = week[0];
      if (first) {
        const m = months[Number(first.date.slice(5, 7)) - 1];
        if (m !== lastMonth) {
          monthLabels.push(`<text x="${x}" y="${startY - 10}" class="muted">${m}</text>`);
          lastMonth = m;
        }
      }
      return week
        .map((day, di) => {
          const y = startY + di * (cell + gap);
          const color = T.heatmap[Math.min(4, Math.max(0, day.level))];
          return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${cell}" height="${cell}" rx="2.5" fill="${color}"><title>${esc(day.date)}: ${day.count} contributions</title></rect>`;
        })
        .join("");
    })
    .join("");

  // Monthly area chart (bottom left)
  const chartX = 48;
  const chartY = 230;
  const chartW = 390;
  const chartH = 74;
  const maxVal = Math.max(1, ...monthly.map((m) => m.total));
  const pts = monthly.map((m, i) => {
    const px = chartX + (i / Math.max(1, monthly.length - 1)) * chartW;
    const py = chartY + chartH - (m.total / maxVal) * (chartH - 10);
    return { x: px, y: py, label: m.label };
  });
  const linePath = pts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
  const areaPath = `${linePath} L ${(chartX + chartW).toFixed(1)} ${chartY + chartH} L ${chartX} ${chartY + chartH} Z`;
  const chartLabels = pts
    .filter((_, i) => i % 2 === 0 || i === pts.length - 1)
    .map((p) => `<text x="${p.x.toFixed(1)}" y="${chartY + chartH + 16}" text-anchor="middle" class="muted">${p.label}</text>`)
    .join("");

  // Streak stats card (bottom right)
  const stats = [
    { value: gh.totalContributions.toLocaleString("en-US"), label: "Total Contributions" },
    { value: String(current), label: "Current Streak" },
    { value: String(longest), label: "Longest Streak" },
  ];
  const statCols = stats
    .map((s, i) => {
      const sx = 472 + i * 126;
      const divider = i > 0 ? `<line x1="${sx}" y1="240" x2="${sx}" y2="306" stroke="${T.border}"/>` : "";
      return `${divider}
      <text x="${sx + 63}" y="274" text-anchor="middle" class="stat">${esc(s.value)}</text>
      <text x="${sx + 63}" y="296" text-anchor="middle" class="muted">${esc(s.label)}</text>`;
    })
    .join("");

  const legend = T.heatmap
    .map((c, i) => `<rect x="${760 + i * 15}" y="190" width="11" height="11" rx="2" fill="${c}"/>`)
    .join("");

  return svgShell(
    W,
    H,
    `
  <defs>
    <linearGradient id="areaGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${T.accent}" stop-opacity="0.38"/>
      <stop offset="100%" stop-color="${T.accent}" stop-opacity="0.02"/>
    </linearGradient>
  </defs>
  <text x="28" y="38" class="h2">A year of building</text>
  <text x="852" y="38" text-anchor="end" class="mono">${gh.publicRepos} public repos</text>
  ${monthLabels.join("")}
  <text x="28" y="${startY + 25}" class="muted">Mon</text>
  <text x="28" y="${startY + 56}" class="muted">Wed</text>
  <text x="28" y="${startY + 87}" class="muted">Fri</text>
  ${cells}
  <text x="732" y="200" class="muted">Less</text>
  ${legend}
  <text x="840" y="200" class="muted">More</text>
  <rect x="28" y="216" width="424" height="114" rx="8" fill="${T.surfaceRaised}" stroke="${T.border}"/>
  <line x1="${chartX}" y1="${chartY + chartH}" x2="${chartX + chartW}" y2="${chartY + chartH}" stroke="${T.border}"/>
  <path d="${areaPath}" fill="url(#areaGrad)"/>
  <path d="${linePath}" stroke="${T.accent}" stroke-width="2" fill="none"/>
  ${chartLabels}
  <rect x="472" y="216" width="380" height="114" rx="8" fill="${T.surfaceRaised}" stroke="${T.border}"/>
  <text x="662" y="236" text-anchor="middle" class="mono">STREAK STATS</text>
  ${statCols}`
  );
}

function buildFooterSvg() {
  const W = 880;
  const H = 96;
  return svgShell(
    W,
    H,
    `
  <text x="440" y="44" text-anchor="middle" class="h2">${esc(config.shortName)}</text>
  <text x="440" y="68" text-anchor="middle" class="sub">${esc(config.role)}</text>`
  );
}

function buildReadme() {
  const badges = config.links
    .map(
      (l) =>
        `  <a href="${l.url}" target="_blank"><img src="https://img.shields.io/badge/${encodeURIComponent(l.label)}-${encodeURIComponent(l.value.replace(/-/g, "--"))}-13161C?style=for-the-badge&labelColor=0D0F13&logo=${l.logo}&logoColor=DC2626" alt="${l.label}"></a>`
    )
    .join("\n");

  return `<a href="${config.links[0].url}">
  <img src="assets/hero-card.svg" width="100%" alt="${config.name} — ${config.role}">
</a>

<p align="center">
${badges}
</p>

<img src="assets/building-card.svg" width="100%" alt="Currently Building & Exploring">

<img src="assets/projects-card.svg" width="100%" alt="Products, not assignments">

<p align="center">
  <a href="https://github.com/${config.username}/api-docs"><img src="https://img.shields.io/badge/Repository-api--docs-13161C?style=for-the-badge&labelColor=0D0F13&logo=github&logoColor=DC2626" alt="api-docs repository"></a>
  <a href="https://github.com/${config.username}?tab=repositories"><img src="https://img.shields.io/badge/View_All-Repositories-13161C?style=for-the-badge&labelColor=0D0F13&logo=github&logoColor=DC2626" alt="All repositories"></a>
</p>

<img src="assets/tech-card.svg" width="100%" alt="Production-Tested Technologies">

<img src="assets/activity-card.svg" width="100%" alt="Contribution Heatmap & Streak Stats">

<a href="${config.links[0].url}">
  <img src="assets/footer-card.svg" width="100%" alt="${config.name}">
</a>

<p align="center">
${badges}
</p>
`;
}

async function main() {
  fs.mkdirSync(ASSETS_DIR, { recursive: true });
  const gh = await fetchGitHubData(config.username);
  const avatarUri = await fetchAvatarDataUri(gh.avatarUrl);

  fs.writeFileSync(path.join(ASSETS_DIR, "hero-card.svg"), buildHeroSvg(avatarUri));
  fs.writeFileSync(path.join(ASSETS_DIR, "building-card.svg"), buildBuildingSvg());
  fs.writeFileSync(path.join(ASSETS_DIR, "projects-card.svg"), buildProjectsSvg(gh.repos));
  fs.writeFileSync(path.join(ASSETS_DIR, "tech-card.svg"), buildTechSvg());
  fs.writeFileSync(path.join(ASSETS_DIR, "activity-card.svg"), buildActivitySvg(gh));
  fs.writeFileSync(path.join(ASSETS_DIR, "footer-card.svg"), buildFooterSvg());
  fs.writeFileSync(path.join(ROOT, "README.md"), buildReadme());

  console.log(
    `Generated 6 SVGs + README.md for ${config.username} (${gh.totalContributions} contributions, ${gh.publicRepos} repos)`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
