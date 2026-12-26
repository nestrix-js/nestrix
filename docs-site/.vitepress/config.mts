import {
  copyFileSync,
  existsSync,
  globSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderMermaidSVG } from "beautiful-mermaid";
import { defineConfig } from "vitepress";
import llms from "vitepress-plugin-llms";

const REPOSITORY = "https://github.com/nestrix-js/nestrix";
const SITE = "https://nestrix-js.github.io";
const BASE = "/nestrix/";
const DESCRIPTION =
  "See what your NestJS app is doing: every request, the code and queries it ran, and where the time went. OpenTelemetry tracing with a dashboard served by your own app.";

const HERE = fileURLToPath(new URL("..", import.meta.url));
const ROOT = path.join(HERE, "..");
const { version } = JSON.parse(
  readFileSync(path.join(ROOT, "packages/nestjs/package.json"), "utf8"),
) as { version: string };

/** A Mermaid diagram, drawn at build: no script on the page, and the site's colours in both themes. */
const drawing = (code: string) =>
  renderMermaidSVG(code, {
    transparent: true,
    font: "inherit",
    bg: "var(--vp-c-bg)",
    fg: "var(--vp-c-text-1)",
    muted: "var(--vp-c-text-2)",
    line: "var(--vp-c-text-3)",
    accent: "var(--vp-c-brand-1)",
    surface: "var(--vp-c-bg-soft)",
    border: "var(--vp-c-border)",
  })
    .replace(/@import[^;]*;/, "") // Google Fonts: the site asks nobody else.
    .replace(/font-family: '?inherit'?[^;]*;/g, "font-family: inherit;")
    .replace(
      "<svg ",
      '<svg role="img" aria-label="Diagram; the text says the same" ',
    );

/** A page's first paragraph, as plain text: what a search result and `llms.txt` say of it. */
const summary = (page: string) =>
  /^# .+\n+((?!```)[^#\n|<!:-].*)/m
    .exec(page)?.[1]
    ?.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*`]/g, "");

/** Every link of the built site leads to a page, and to a heading that is there. VitePress checks only the first. */
function checkLinks(outDir: string) {
  const pages = new Map(
    globSync("**/*.html", { cwd: outDir }).map((file) => [
      BASE + file.replace(/(^|\/)index\.html$|\.html$/, "$1"),
      readFileSync(path.join(outDir, file), "utf8"),
    ]),
  );
  const broken = new Set<string>();
  for (const [page, html] of pages) {
    for (const [, href] of html.matchAll(/ (?:href|src)="([^"]+)"/g)) {
      const url = new URL(href as string, SITE + page);
      if (url.origin !== SITE || !url.pathname.startsWith(BASE)) continue;
      const target = pages.get(url.pathname);
      const id = decodeURIComponent(url.hash.slice(1));
      if (target === undefined) {
        const file = path.join(outDir, url.pathname.slice(BASE.length));
        if (!existsSync(file)) broken.add(`${page}: ${href}`);
      } else if (id !== "" && !target.includes(`id="${id}"`)) {
        broken.add(`${page}: ${href}`);
      }
    }
  }
  if (broken.size > 0)
    throw new Error(`Broken links:\n  ${[...broken].join("\n  ")}`);
}

export default defineConfig({
  title: "Nestrix",
  description: DESCRIPTION,
  lang: "en-US",
  base: BASE,
  cleanUrls: true,
  head: [
    ["link", { rel: "icon", type: "image/svg+xml", href: `${BASE}icon.svg` }],
    // What a chat or a social site shows of a link to the site.
    ["meta", { property: "og:type", content: "website" }],
    ["meta", { property: "og:site_name", content: "Nestrix" }],
    ["meta", { property: "og:image", content: `${SITE}${BASE}social.png` }],
    ["meta", { name: "twitter:card", content: "summary_large_image" }],
  ],
  sitemap: { hostname: SITE + BASE },
  transformPageData(page) {
    page.description =
      summary(readFileSync(path.join(HERE, page.filePath), "utf8")) ??
      page.description;
  },
  transformHead: ({ pageData, title, description }) => [
    ["meta", { property: "og:title", content: title }],
    ["meta", { property: "og:description", content: description }],
    [
      "meta",
      {
        property: "og:url",
        content: `${SITE}${BASE}${pageData.relativePath.replace(/(index)?\.md$/, "")}`,
      },
    ],
  ],
  ignoreDeadLinks: "localhostLinks",
  markdown: {
    config(md) {
      const { fence, image } = md.renderer.rules;
      if (!fence || !image) throw new Error("markdown-it has no such rule");
      md.renderer.rules.fence = (tokens, at, ...rest) =>
        tokens[at]?.info.trim() === "mermaid"
          ? `<div class="diagram" v-html="${md.utils.escapeHtml(JSON.stringify(drawing(tokens[at].content)))}"></div>\n`
          : fence(tokens, at, ...rest);
      // `x-light.webp` has an `x-dark.webp` next to it: the page shows the one of the reader's theme.
      md.renderer.rules.image = (tokens, at, options, env, self) => {
        const html = image(tokens, at, options, env, self);
        if (!html.includes("-light.")) return html;
        return (
          html.replace("<img", '<img class="light-only"') +
          html
            .replace("<img", '<img class="dark-only"')
            .replace("-light.", "-dark.")
        );
      };
    },
  },
  vite: {
    plugins: [
      llms({
        domain: SITE,
        title: "Nestrix",
        description: DESCRIPTION,
        // The index and a file per page are what an agent reads.
        generateLLMsFullTxt: false,
        injectLLMHint: false,
      }),
    ],
  },
  buildEnd({ outDir }) {
    copyFileSync(
      path.join(ROOT, "docs/images/social.png"),
      path.join(outDir, "social.png"),
    );
    checkLinks(outDir);
    // The plugin leaves the pages' own links as they are.
    for (const file of globSync("**/*.md", { cwd: outDir })) {
      const at = path.join(outDir, file);
      const text = readFileSync(at, "utf8").replace(
        // Code stays as it is.
        /```[\s\S]*?```|`[^`\n]*`|\]\((\.{0,2}\/[^)\s]+)\)/g,
        (whole, href: string | undefined) => {
          if (href === undefined) return whole;
          const { pathname, hash } = new URL(
            href.startsWith("/") ? BASE + href.slice(1) : href,
            `${SITE}${BASE}${file}`,
          );
          const page = `${pathname.slice(BASE.length).replace(/\.md$/, "")}.md`;
          return existsSync(path.join(outDir, page))
            ? `](${SITE}${BASE}${page}${hash})`
            : whole;
        },
      );
      writeFileSync(
        at,
        text.replace(
          /\]\((?:\.\.\/)+docs\/images\//g,
          `](https://raw.githubusercontent.com/nestrix-js/nestrix/main/docs/images/`,
        ),
      );
    }
    // Each line of the index says what its page answers. A page that is not there stops the build.
    const index = path.join(outDir, "llms.txt");
    writeFileSync(
      index,
      readFileSync(index, "utf8").replace(
        /^- \[.+\]\((.+)\)$/gm,
        (line, url: string) =>
          `${line}: ${summary(readFileSync(path.join(outDir, url.slice((SITE + BASE).length)), "utf8"))}`,
      ),
    );
  },
  themeConfig: {
    logo: { light: "/logo-light.svg", dark: "/logo-dark.svg", alt: "" },
    nav: [
      {
        text: "Guide",
        link: "/guide/getting-started",
        activeMatch: "^/guide/(?!mcp|ai-tools)",
      },
      {
        text: "Reference",
        link: "/reference/configuration",
        activeMatch: "^/reference/",
      },
      { text: "AI", link: "/guide/mcp", activeMatch: "^/guide/(mcp|ai-tools)" },
      { text: version, link: `${REPOSITORY}/releases` },
    ],
    sidebar: [
      {
        text: "Start",
        items: [
          { text: "Getting started", link: "/guide/getting-started" },
          { text: "How it works", link: "/guide/how-it-works" },
          { text: "Dashboard tour", link: "/guide/dashboard-tour" },
        ],
      },
      {
        text: "Trace your app",
        items: [
          { text: "Levels 1 to 3", link: "/guide/levels" },
          { text: "Microservices", link: "/guide/microservices" },
          { text: "Errors", link: "/guide/errors" },
          { text: "Logs and metrics", link: "/guide/logs-and-metrics" },
          { text: "Large traces", link: "/guide/large-traces" },
          { text: "Testing your app", link: "/guide/testing" },
        ],
      },
      {
        text: "Dashboard in your app",
        items: [
          { text: "Set up and limits", link: "/guide/dashboard" },
          { text: "What changed on a route", link: "/guide/route-detail" },
          { text: "Security model", link: "/guide/security" },
        ],
      },
      {
        text: "Standalone server",
        items: [
          { text: "Run the server", link: "/guide/standalone-server" },
          { text: "In production", link: "/guide/production" },
        ],
      },
      {
        text: "AI assistants",
        items: [
          { text: "MCP server", link: "/guide/mcp" },
          { text: "Set up with an AI tool", link: "/guide/ai-tools" },
        ],
      },
      {
        text: "Reference",
        items: [
          { text: "Configuration", link: "/reference/configuration" },
          { text: "Compatibility", link: "/reference/compatibility" },
          { text: "Upgrading", link: "/reference/upgrading" },
          {
            text: "Compared with hosted APMs",
            link: "/guide/compared-with-hosted-apms",
          },
          { text: "FAQ", link: "/faq" },
        ],
      },
    ],
    search: { provider: "local" },
    outline: [2, 3],
    socialLinks: [{ icon: "github", link: REPOSITORY }],
    editLink: {
      text: "Edit this page on GitHub",
      pattern: `${REPOSITORY}/edit/main/docs-site/:path`,
    },
    footer: {
      message: `Apache-2.0 licensed. These pages describe release ${version}.`,
    },
  },
});
