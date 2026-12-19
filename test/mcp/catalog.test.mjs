import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { findMcpCatalogEntry, mcpCatalog } from "../../src/mcp/catalog.ts";
import { isSafeSvgIcon } from "../../src/plugins/icon.ts";

const ORIGINAL = ["brave-search", "github", "filesystem", "postgresql", "playwright", "slack", "google-drive", "chrome-devtools",
  "linear", "notion", "sentry", "memory", "sequential-thinking"];
const HOSTED = ["higgsfield", "elevenlabs", "figma", "cloudflare", "vercel", "firecrawl", "exa", "tavily", "context7", "stripe",
  "posthog", "supabase", "neon", "huggingface", "atlassian"];
const AUTH_TYPES = new Set(["api-key", "bearer", "oauth", "none", "server-config"]);
const TRANSPORTS = new Set(["stdio", "http"]);

const https = (value) => {
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password;
};

test("the catalog keeps its original entries first and adds the official hosted servers in order", () => {
  const { entries, categories } = mcpCatalog({});
  assert.deepEqual(entries.map(({ id }) => id), [...ORIGINAL, ...HOSTED]);
  assert.deepEqual(categories, [
    { id: "search", name: "Search and research" },
    { id: "development", name: "Development" },
    { id: "data", name: "Files and databases" },
    { id: "collaboration", name: "Collaboration" },
    { id: "media", name: "Media and creative" },
    { id: "design", name: "Design" },
    { id: "cloud", name: "Cloud and infrastructure" },
  ]);
  assert.ok(!entries.some(({ installation }) => installation.kind === "npm" && /elevenlabs/.test(installation.packageName)),
    "the deprecated local ElevenLabs server is not listed");
});

test("every entry has a unique ID, a known category, https links and consistent auth and transport contracts", () => {
  const { entries, categories } = mcpCatalog({});
  const categoryIds = new Set(categories.map(({ id }) => id));
  assert.equal(new Set(entries.map(({ id }) => id)).size, entries.length);
  assert.equal(new Set(categories.map(({ id }) => id)).size, categories.length);
  for (const entry of entries) {
    assert.ok(categoryIds.has(entry.category), `${entry.id} category`);
    assert.ok(entry.name && entry.description, `${entry.id} text`);
    assert.ok(https(entry.documentationUrl), `${entry.id} docs`);
    assert.ok(https(entry.installation.instructionsUrl), `${entry.id} instructions`);
    assert.ok(AUTH_TYPES.has(entry.authentication.type), `${entry.id} auth`);
    if (entry.authentication.environmentVariable) assert.match(entry.authentication.environmentVariable, /^[A-Z][A-Z0-9_]*$/);
    assert.ok(entry.compatibility.transports.length > 0, `${entry.id} transports`);
    assert.ok(entry.compatibility.transports.every((transport) => TRANSPORTS.has(transport)), `${entry.id} transports`);
    assert.ok(entry.permissions.includes("external-mcp"), `${entry.id} permissions`);
    if (entry.installation.kind === "hosted") {
      assert.ok(https(entry.installation.url), `${entry.id} hosted URL`);
      assert.ok(entry.compatibility.transports.includes("http"), `${entry.id} hosted servers speak HTTP`);
      assert.ok(entry.permissions.includes("outbound-network"), `${entry.id} hosted servers use the network`);
    }
    assert.equal(entry.installationStatus, "not-configured");
    assert.equal(entry.compatibility.runtimeStatus, "unchecked");
  }
});

test("the new hosted entries are official Streamable HTTP servers with their documented endpoints", () => {
  const byId = new Map(mcpCatalog({}).entries.map((entry) => [entry.id, entry]));
  const expected = {
    higgsfield: ["media", "https://mcp.higgsfield.ai/mcp", "oauth"],
    elevenlabs: ["media", "https://api.elevenlabs.io/v1/mcp", "oauth"],
    figma: ["design", "https://mcp.figma.com/mcp", "oauth"],
    cloudflare: ["cloud", "https://mcp.cloudflare.com/mcp", "oauth"],
    vercel: ["cloud", "https://mcp.vercel.com", "oauth"],
    firecrawl: ["search", "https://mcp.firecrawl.dev/v2/mcp", "bearer"],
    exa: ["search", "https://mcp.exa.ai/mcp", "api-key"],
    tavily: ["search", "https://mcp.tavily.com/mcp/", "oauth"],
    context7: ["development", "https://mcp.context7.com/mcp", "oauth"],
    stripe: ["development", "https://mcp.stripe.com", "oauth"],
    posthog: ["development", "https://mcp.posthog.com/mcp", "oauth"],
    supabase: ["data", "https://mcp.supabase.com/mcp", "oauth"],
    neon: ["data", "https://mcp.neon.tech/mcp", "oauth"],
    huggingface: ["data", "https://huggingface.co/mcp", "oauth"],
    atlassian: ["collaboration", "https://mcp.atlassian.com/v2/mcp", "oauth"],
  };
  for (const [id, [category, url, auth]] of Object.entries(expected)) {
    const entry = byId.get(id);
    assert.equal(entry.category, category, id);
    assert.equal(entry.provider.type, "official", id);
    assert.deepEqual(entry.installation, { ...entry.installation, kind: "hosted", url }, id);
    assert.equal(entry.authentication.type, auth, id);
    assert.ok(entry.authentication.detail, id);
    assert.deepEqual(entry.permissions, ["external-mcp", "outbound-network"], id);
  }
  assert.equal(byId.get("context7").provider.name, "Upstash");
  assert.equal(byId.get("firecrawl").authentication.environmentVariable, "FIRECRAWL_API_KEY");
  assert.equal(byId.get("exa").authentication.environmentVariable, "EXA_API_KEY");
  assert.equal(byId.get("tavily").authentication.environmentVariable, "TAVILY_API_KEY");
  assert.equal(byId.get("context7").authentication.environmentVariable, "CONTEXT7_API_KEY");
  for (const id of ["firecrawl", "exa", "tavily", "context7"]) assert.deepEqual(byId.get(id).compatibility.transports, ["http", "stdio"], id);
  for (const id of ["higgsfield", "elevenlabs", "figma", "cloudflare", "vercel", "stripe", "posthog", "supabase", "neon", "huggingface", "atlassian"]) {
    assert.deepEqual(byId.get(id).compatibility.transports, ["http"], id);
  }
});

test("configured servers report their catalog status and transport support", () => {
  const catalog = mcpCatalog({
    figma: { transport: "http", url: "https://mcp.figma.com/mcp", catalogId: "figma" },
    exaLocal: { transport: "stdio", command: "exa-mcp", catalogId: "exa", disabled: true },
  });
  const figma = catalog.entries.find(({ id }) => id === "figma");
  assert.equal(figma.installationStatus, "configured");
  assert.deepEqual(figma.configurations, [{ name: "figma", disabled: false, transport: "http", transportSupported: true }]);
  const exa = catalog.entries.find(({ id }) => id === "exa");
  assert.equal(exa.installationStatus, "disabled");
  assert.equal(exa.configurations[0].transportSupported, true);
});

test("all 28 MCP catalog entries have safe bundled provider logos registered in server assets and build", async () => {
  const { entries } = mcpCatalog({});
  const serverSource = await readFile(path.resolve("src/desktop/server.ts"), "utf8");
  const buildSource = await readFile(path.resolve("build.js"), "utf8");
  assert.equal(entries.length, 28);
  assert.equal(findMcpCatalogEntry("supabase")?.provider.logoUrl, "/provider-logos/supabase.svg");
  assert.equal(findMcpCatalogEntry("missing"), undefined);
  const diskLogos = new Set((await readdir(path.resolve("src/desktop/provider-logos"))).filter((name) => name.endsWith(".svg")));
  const expectedProviderFiles = new Set(
    entries.map((entry) => entry.provider.logoUrl.slice("/provider-logos/".length)).filter((file) => file !== "brave.svg"),
  );
  assert.deepEqual([...diskLogos].sort(), [...expectedProviderFiles].sort(), "provider-logos/ SVGs match MCP catalog 1:1");
  for (const entry of entries) {
    assert.match(entry.provider.logoUrl ?? "", /^\/provider-logos\/[a-z0-9-]+\.svg$/, `${entry.id} logoUrl`);
    const file = entry.provider.logoUrl.slice("/provider-logos/".length);
    const svgPath = file === "brave.svg"
      ? path.resolve("src/desktop/brave.svg")
      : path.resolve("src/desktop/provider-logos", file);
    assert.equal(isSafeSvgIcon(await readFile(svgPath)), true, `${entry.id} safe svg (${file})`);
    const serverAssetTarget = file === "brave.svg" ? "brave.svg" : `provider-logos/${file}`;
    assert.ok(serverSource.includes(`["${entry.provider.logoUrl}", ["${serverAssetTarget}", "image/svg+xml"]]`), `${entry.provider.logoUrl} in server.ts`);
    const buildEntry = file === "brave.svg" ? '"src/desktop/brave.svg"' : `"src/desktop/provider-logos/${file}"`;
    assert.ok(buildSource.includes(buildEntry), `${buildEntry} in build.js`);
  }
});
