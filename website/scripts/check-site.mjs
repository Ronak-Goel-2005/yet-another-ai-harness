import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";

const output = new URL("../dist/", import.meta.url);
const read = (file) => readFile(new URL(file, output), "utf8");
const pages = [
  "index.html", "docs/quickstart/index.html", "docs/providers/index.html",
  "docs/commands/index.html", "docs/configuration/index.html",
];
const html = await Promise.all(pages.map(read));
const base = (process.env.YAH_SITE_BASE ?? "").replace(/\/$/, "");
const home = html[0];
assert.match(home, /Yet Another Harness/);
assert.match(home, /Check exited with code 0/);
const fixTranscript = home.match(/aria-label="yah demo transcript"[^>]*><code[^>]*>([\s\S]*?)<\/code>/)?.[1];
assert.ok(fixTranscript, "Missing the readable bug-fix transcript.");
assert.equal(fixTranscript.match(/Approve\? \[y\/N\] y/g)?.length, 3, "The walkthrough must show all three CLI approvals.");
assert.match(fixTranscript, /\/diff\s+Harness edits: math\.mjs/, "The walkthrough must show the result of /diff.");
assert.match(home, /id="site-theme"/, "Missing the homepage theme control.");
assert.match(home, /starlight-theme/, "Homepage must use the same stored preference as the docs.");
for (const theme of ["auto", "light", "dark"]) assert.ok(home.includes('value="' + theme + '"'), "Missing theme: " + theme);
for (const example of ["fix", "models", "permissions"]) {
  assert.ok(home.includes('data-recording="' + example + '"'), "Missing terminal example: " + example);
}
assert.match(home, /data-playback-control/, "Missing pause and replay control.");
assert.match(home, /data-prompt-art/, "Missing the opening prompt artwork.");
assert.match(home, /data-intro-replay/, "Missing the opening animation replay control.");
assert.match(home, /href="#demo"/, "Missing the demo jump link.");
for (const route of pages.slice(1)) {
  assert.ok(home.includes(base + "/" + route.replace("index.html", "")), "Missing homepage route: " + route);
}
assert.match(html[1], /node --test math\.test\.mjs/);
assert.match(html[2], /GOOGLE_GENERATIVE_AI_API_KEY/);
assert.match(html[3], /auto-edit/);
assert.match(html[4], /Streamable HTTP/);
assert.ok((await readdir(new URL("pagefind/", output))).length, "Missing docs search index.");
if (process.env.YAH_RELEASE_REPOSITORY) {
  const version = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")).version;
  const release = "https://github.com/" + process.env.YAH_RELEASE_REPOSITORY + "/releases/download/v"
    + version + "/yet-another-harness-" + version + ".tgz";
  for (const page of html.slice(0, 2)) {
    assert.ok(page.includes(release), "Missing versioned install link.");
    assert.match(page, /yah demo/, "Missing the demo command for the installed CLI.");
  }
} else {
  for (const page of html.slice(0, 2)) {
    assert.match(page, /pnpm install --frozen-lockfile/, "Missing the locked source install command.");
    assert.match(page, /node dist\/cli\.js demo/, "Missing the demo command for a checkout.");
  }
  assert.ok(html[1].includes("absolute-harness-checkout"), "Source quickstart must explain launching the CLI from a different repository.");
}
for (const page of html) {
  for (const [, link] of page.matchAll(/(?:href|src)="(\/[^"#?]*)"/g)) {
    if (base && !link.startsWith(base + "/") && link !== base) throw new Error("Link omits base path: " + link);
    const relative = link.slice(base.length).replace(/^\/+/, "");
    const expected = relative.endsWith("/") || relative === "" ? relative + "index.html" : relative;
    await readFile(new URL(expected, output))
      .catch(() => { throw new Error("Missing built asset: " + link); });
  }
}
console.log("Verified homepage, four documentation pages, versioned install links, and search assets.");
