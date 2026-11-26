import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";

const repository = process.env.YAH_RELEASE_REPOSITORY;
const base = process.env.YAH_SITE_BASE || "/";
const site = process.env.YAH_SITE_URL;

export default defineConfig({
  output: "static",
  site,
  base,
  trailingSlash: "always",
  devToolbar: { enabled: false },
  integrations: [
    starlight({
      title: "Yet Another Harness",
      description: "A local multi-provider AI coding harness.",
      favicon: "/favicon.svg",
      social: repository ? [{ icon: "github", label: "GitHub", href: "https://github.com/" + repository }] : [],
      sidebar: [
        { label: "Quickstart", slug: "docs/quickstart" },
        { label: "Providers", slug: "docs/providers" },
        { label: "Commands and permissions", slug: "docs/commands" },
        { label: "Configuration and troubleshooting", slug: "docs/configuration" },
      ],
      customCss: ["./src/styles/theme.css", "./src/styles/docs.css"],
    }),
  ],
});
