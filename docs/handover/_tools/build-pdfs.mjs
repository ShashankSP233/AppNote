// Renders every NN-*.md in docs/handover/ to docs/handover/print/NN-*.pdf, and
// all of them together, in order, to one merged PDF in the same folder
// (docs/handover/print/<project name>-COMPLETE.pdf), each document starting on
// a new page.
//
// Usage (from the top folder of the repository):
//   node docs/handover/_tools/build-pdfs.mjs
//
// Needs: Node 18+, Google Chrome or Microsoft Edge, and markdown-it. markdown-it
// is not a dependency of this app, so point MARKDOWN_IT_PATH at an existing
// markdown-it folder outside the repo (see README.md). Nothing is installed
// into the repository.

import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const handoverDir = path.resolve(here, "..");
const repoTop = path.resolve(handoverDir, "..", "..");
const printDir = path.join(handoverDir, "print");
const tmpDir = path.join(here, ".tmp");

function loadMarkdownIt() {
  const candidates = [process.env.MARKDOWN_IT_PATH, repoTop].filter(Boolean);
  const pnpmStore = path.join(repoTop, "node_modules", ".pnpm");
  if (fs.existsSync(pnpmStore)) {
    for (const dir of fs.readdirSync(pnpmStore)) {
      if (dir.startsWith("markdown-it@")) {
        candidates.push(path.join(pnpmStore, dir, "node_modules", "markdown-it"));
      }
    }
  }
  for (const candidate of candidates) {
    try {
      const require = createRequire(path.join(candidate, "noop.js"));
      return require(fs.existsSync(path.join(candidate, "package.json")) ? candidate : "markdown-it");
    } catch {
      // try the next one
    }
  }
  throw new Error("markdown-it not found. Set MARKDOWN_IT_PATH to a markdown-it folder (see _tools/README.md).");
}

function findBrowser() {
  const options = [
    process.env.CHROME_PATH,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  ].filter(Boolean);
  const found = options.find((p) => fs.existsSync(p));
  if (!found) throw new Error("Chrome/Edge not found. Set CHROME_PATH.");
  return found;
}

const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const MarkdownIt = loadMarkdownIt();
const md = new MarkdownIt({ html: true, linkify: false, typographer: false });
const css = fs.readFileSync(path.join(here, "print.css"), "utf8");
const browser = findBrowser();

fs.mkdirSync(printDir, { recursive: true });
fs.mkdirSync(tmpDir, { recursive: true });

const files = fs.readdirSync(handoverDir).filter((f) => /^\d\d-.*\.md$/.test(f)).sort();
// Printed in every page header. Change this line when reusing the tool in another project.
const project = process.env.HANDOVER_TITLE || "AppNote Handover Pack";
// Name of the merged PDF, for example "AppNote-Handover-Pack-COMPLETE.pdf".
const mergedName = process.env.HANDOVER_FILE || `${project.trim().replace(/\s+/g, "-")}-COMPLETE.pdf`;
const stamp = new Date().toISOString().slice(0, 10);

function renderBody(file) {
  const source = fs.readFileSync(path.join(handoverDir, file), "utf8");
  const title = (source.match(/^#\s+(.+)$/m)?.[1] ?? file).trim();
  let body = md.render(source);
  // On paper, links to sibling .md files should read as plain document names.
  body = body.replace(/<a href="[^"]*\.md(#[^"]*)?">(.*?)<\/a>/g, "<strong>$2</strong>");
  body = body.replace(/\u2610/g, '<span class="box">&#x2610;</span>'); // checkbox character, if a document uses one
  // Short row numbers such as "A1" or "12" should not wrap in a narrow column.
  body = body.replace(/<td>([A-Z]?\d{1,2})<\/td>/g, '<td style="white-space:nowrap">$1</td>');
  // Blocks drawn with box characters are diagrams: keep their line layout.
  body = body.replace(/<pre>(<code[^>]*>[\s\S]*?<\/code>)<\/pre>/g, (whole, inner) =>
    /[─│┌┐└┘├┤┬┴┼▶▼▲◀]/.test(inner)
      // Consolas has the box lines but not the triangles; the fallback font
      // is wider and breaks alignment, so print the arrows as ASCII.
      ? `<pre class="diagram">${inner.replace(/▶/g, ">").replace(/◀/g, "<").replace(/▼/g, "v").replace(/▲/g, "^")}</pre>`
      : whole);
  const header = `<div class="doc-header"><span>${project}</span><span>${escapeHtml(file.replace(/\.md$/, ""))} · printed ${stamp}</span></div>`;
  return { title, html: `${header}\n${body}` };
}

function page(title, content) {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>${css}
/* Merged pack: every document after the first starts on a new page. */
section.doc + section.doc { break-before: page; page-break-before: always; }
</style></head>
<body>
${content}
</body></html>`;
}

function printPdf(htmlName, html, pdfPath) {
  const htmlPath = path.join(tmpDir, htmlName);
  fs.writeFileSync(htmlPath, html, "utf8");
  execFileSync(browser, [
    "--headless=new",
    "--disable-gpu",
    "--no-pdf-header-footer",
    `--print-to-pdf=${pdfPath}`,
    pathToFileURL(htmlPath).href,
  ], { stdio: "ignore" });
  console.log(`✔ ${path.relative(repoTop, pdfPath)}`);
}

const rendered = [];
for (const file of files) {
  const doc = renderBody(file);
  rendered.push(doc);
  printPdf(file.replace(/\.md$/, ".html"), page(doc.title, doc.html), path.join(printDir, file.replace(/\.md$/, ".pdf")));
}

// One merged PDF with every document, in file order, each starting a new page.
const merged = rendered.map((doc) => `<section class="doc">\n${doc.html}\n</section>`).join("\n");
printPdf("_merged.html", page(project, merged), path.join(printDir, mergedName));

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(`\n${files.length} PDF(s) and the merged ${mergedName} written to ${path.relative(repoTop, printDir)}`);
