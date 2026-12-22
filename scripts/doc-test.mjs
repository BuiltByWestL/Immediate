// Document viewer test: opens one long file of each kind in the built UI (headless Chrome or
// Edge, with the Rust side stubbed) and checks that it scrolls: by wheel, by keyboard without
// clicking first, and all the way to the end.
//
//   node scripts/doc-test.mjs

import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { build, preview } from "vite";
import * as XLSX from "xlsx";

const require = createRequire(import.meta.url);
const JSZip = createRequire(require.resolve("mammoth"))("jszip");

// ---- one long document of each kind ----

const N = 200;
const lines = (f) => Array.from({ length: N }, (_, i) => f(i + 1));
const markdown = ["# Contents", "[Jump](#part-150) [Twin](#twin-1)", ...lines((i) => `## Part ${i}\n\nSome text for part ${i}.`), "## Twin", "## Twin"].join("\n\n");

function pdf(pages) {
  const objs = ["<</Type/Catalog/Pages 2 0 R>>", `<</Type/Pages/Count ${pages}/Kids[${Array.from({ length: pages }, (_, i) => `${i + 3} 0 R`).join(" ")}]>>`];
  for (let i = 0; i < pages; i++) objs.push("<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<<>>>>");
  let out = "%PDF-1.4\n";
  const at = objs.map((o, i) => {
    const pos = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return pos;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((p) => `${String(p).padStart(10, "0")} 00000 n \n`).join("")}`;
  return Buffer.from(`${out}trailer\n<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`, "latin1");
}

function xlsx() {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["Name", "Value"], ...lines((i) => [`Row ${i}`, i])]), "One");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

function docx() {
  const zip = new JSZip();
  const rel = "http://schemas.openxmlformats.org";
  zip.file("[Content_Types].xml", `<Types xmlns="${rel}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
  zip.file("_rels/.rels", `<Relationships xmlns="${rel}/package/2006/relationships"><Relationship Id="r1" Type="${rel}/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file("word/document.xml", `<w:document xmlns:w="${rel}/wordprocessingml/2006/main"><w:body>${lines((i) => `<w:p><w:r><w:t>Paragraph ${i}</w:t></w:r></w:p>`).join("")}</w:body></w:document>`);
  return zip.generateAsync({ type: "nodebuffer" });
}

/** `scroller`: what must scroll. */
const CASES = {
  md: { text: markdown, scroller: "article.prose" },
  txt: { text: lines((i) => `Line ${i}`).join("\n"), scroller: "textarea" },
  csv: { text: ["Name,Value", ...lines((i) => `Row ${i},${i}`)].join("\n"), scroller: ".grid" },
  xlsx: { bytes: xlsx(), scroller: ".grid" },
  pdf: { bytes: pdf(12), scroller: ".pages" },
  docx: { bytes: await docx(), scroller: ".scroll" },
};

// ---- the app, with the Rust side stubbed ----

const outDir = mkdtempSync(join(tmpdir(), "immediate-doc-test-"));
await build({ logLevel: "error", build: { outDir, emptyOutDir: true } });
const server = await preview({ logLevel: "error", build: { outDir }, preview: { port: 0, strictPort: false, host: "127.0.0.1" } });
async function cleanUp() {
  await server.close();
  rmSync(outDir, { recursive: true, force: true });
}
const base = `http://127.0.0.1:${server.httpServer.address().port}`;

let browser;
for (const channel of ["chrome", "msedge", "chromium"]) {
  try {
    browser = await chromium.launch({ channel, headless: true });
    break;
  } catch {
    /* try the next browser */
  }
}
if (!browser) {
  await cleanUp();
  console.error("No Chrome or Edge found for the document test.");
  process.exit(1);
}

/** Runs in the page before the app: answers its calls to Rust. */
function stub({ ext, text }) {
  const file = (path) => ({ path, name: path.split("/").pop(), dir: "/docs", ext, kind: "document", editable: false, size: 1, modified: null, temporary: false });
  const path = `/docs/long.${ext}`;
  window.opened = [];
  let taken = false;
  const answers = {
    inbox_take: () => (taken ? [] : ((taken = true), [{ files: [path], append: false }])),
    open_path: (a) => (window.opened.push(a.path), file(a.path)),
    list_folder: () => [`/docs/a.${ext}`, path, `/docs/z.${ext}`],
    read_text: () => ({ text, encoding: "utf-8", eol: "\n" }),
    doc_images: (a) => a.srcs.map(() => null),
    recent_list: () => [],
    settings_set: (a) => a.settings,
    file_details: () => ({ created: null, exif: [], location: null }),
  };
  let id = 0;
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
    transformCallback: () => ++id,
    unregisterCallback: () => {},
    convertFileSrc: (p) => `/stub-file${p}`,
    invoke: async (cmd, args) => (cmd.startsWith("plugin:event|") ? ++id : (answers[cmd]?.(args) ?? null)),
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
}

async function open(ext, size = { width: 1000, height: 700 }) {
  const { text, bytes } = CASES[ext];
  const page = await browser.newPage({ viewport: size });
  page.errors = [];
  page.on("pageerror", (e) => page.errors.push(`page error: ${e.message}`));
  await page.route("**/stub-file/**", (r) => r.fulfill({ body: bytes ?? "", contentType: "application/octet-stream" }));
  await page.addInitScript(stub, { ext, text });
  await page.goto(base);
  return page;
}

async function check(ext) {
  const problems = [];
  const page = await open(ext);
  try {
    const el = page.locator(`.doc ${CASES[ext].scroller}`);
    await el.waitFor({ timeout: 10000 });
    // Content is in once the scroller (or, unfixed, the page) is taller than the window.
    await page.waitForFunction((s) => document.querySelector(s).scrollHeight > 1000, `.doc ${CASES[ext].scroller}`, { timeout: 10000 });
    const moved = async (what, from) => {
      try {
        await page.waitForFunction(([s, f]) => document.querySelector(s).scrollTop > f, [`.doc ${CASES[ext].scroller}`, from], { timeout: 2000 });
      } catch {
        problems.push(`${what} doesn’t scroll`);
      }
    };

    const fits = await el.evaluate((e) => e.getBoundingClientRect().bottom <= innerHeight + 1);
    if (!fits) problems.push("runs past the bottom of the window");

    await page.keyboard.press("PageDown");
    await moved("Page Down (without clicking first)", 0);

    await el.evaluate((e) => (e.scrollTop = 0));
    await page.mouse.move(500, 400);
    await page.mouse.wheel(0, 300);
    await moved("the wheel", 0);

    if (ext !== "txt") {
      // Home and End belong to the document, not to the folder.
      await page.keyboard.press("End");
      try {
        await page.waitForFunction((s) => ((e) => e.scrollTop > 0 && e.scrollTop + e.clientHeight >= e.scrollHeight - 2)(document.querySelector(s)), `.doc ${CASES[ext].scroller}`, { timeout: 3000 });
      } catch {
        problems.push("End doesn’t reach the end");
      }
      if ((await page.evaluate(() => window.opened.length)) !== 1) problems.push("End opened another file");
    }

    if (ext === "md") {
      for (const [link, heading] of [["Jump", "Part 150"], ["Twin", "Twin"]]) {
        await el.evaluate((e) => (e.scrollTop = 0));
        await page.getByRole("link", { name: link, exact: true }).click();
        await moved(`the #link to “${heading}”`, 1000);
      }
      // Edit: both halves scroll, and the formatted half keeps a readable width.
      await page.setViewportSize({ width: 1600, height: 700 });
      await page.getByRole("radio", { name: "Edit" }).click();
      const area = page.locator(".doc textarea");
      if (!(await area.evaluate((e) => e.clientHeight < innerHeight && e.scrollHeight > e.clientHeight))) problems.push("the Edit text doesn’t scroll");
      const w = await page.locator(".prose h2").first().evaluate((e) => e.getBoundingClientRect().width);
      if (w < 400) problems.push(`the formatted half is only ${Math.round(w)} px wide beside Edit`);
    }
  } catch (e) {
    problems.push(e.message.split("\n")[0]);
  } finally {
    await page.close();
  }
  problems.push(...page.errors);
  return problems;
}

let failed = false;
try {
  const kinds = Object.keys(CASES);
  const results = await Promise.all(kinds.map(check));
  kinds.forEach((k, i) => {
    if (results[i].length) failed = true;
    console.log(`${results[i].length ? "FAIL" : "ok  "} ${k.padEnd(5)} ${results[i].join("; ")}`);
  });
} finally {
  await browser.close();
  await cleanUp();
}
process.exit(failed ? 1 : 0);
