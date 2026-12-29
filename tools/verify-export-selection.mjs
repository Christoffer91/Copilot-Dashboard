#!/usr/bin/env node

// Offline: NODE_PATH=<dev node_modules> node tools/verify-export-selection.mjs <cdn-cache>
// Requires Playwright with Chromium. Cache the six jsDelivr scripts from the HTML
// and the lazy gif.js by basename. The browser still checks their shipped SRI hashes.
import assert from "node:assert/strict";
import { createCipheriv, pbkdf2Sync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(import.meta.url)("playwright");
const root = fileURLToPath(new URL("../", import.meta.url));
const cache = process.argv[2];
assert(cache, "Pass the directory containing the cached CDN scripts");
const csv = readFileSync(join(root, "samples/copilot-sample.csv"), "utf8");
const password = "synthetic-fixture";

// The date input itself rejects malformed dates. Import them through the actual
// encrypted snapshot dialog, including the worker-based CSV parser.
function snapshot(name, bounds, data = csv) {
  const payload = {
    version: 1, dataset: { data, meta: { name } },
    filters: { timeframe: "custom", ...bounds }
  };
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const iterations = 150000;
  const key = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final(), cipher.getAuthTag()]);
  return JSON.stringify({
    kdf: { iterations, salt: salt.toString("base64") },
    iv: iv.toString("base64"), ciphertext: encrypted.toString("base64")
  });
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ timezoneId: "UTC" });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const click = selector => page.locator(selector).evaluate(button => button.click());
  const average = '[data-trend-view="average"]';
  const total = '[data-trend-view="total"]';
  const origin = "https://dashboard.test";
  await page.route("**/*", async route => {
    const { origin: host, pathname } = new URL(route.request().url());
    if (host === "https://cdn.jsdelivr.net") {
      // The first animation must stop even if the user switches back before load.
      if (basename(pathname) === "gif.js") {
        await click(average);
        assert.equal(await page.getAttribute(average, "aria-pressed"), "true");
        await click(total);
      }
      return route.fulfill({ path: join(cache, basename(pathname)), headers: { "Access-Control-Allow-Origin": "*" } });
    }
    if (host === origin && pathname.startsWith("/app/")) {
      return route.fulfill({ path: join(root, pathname.slice("/app/".length)) });
    }
    // Optional parent-site theme and external font assets are outside the repo.
    return route.abort();
  });
  await page.goto(origin + "/app/copilot-dashboard.html");
  await page.evaluate(() => {
    window.showSaveFilePicker = undefined;
    window.files = [];
    document.addEventListener("click", event => {
      if (event.target.download) {
        event.preventDefault();
        window.files.push(event.target.download.split(".").pop());
      }
    }, true);
    // Render the animated sections once, then use small placeholder canvases
    // for the timing tests. Keep jsPDF and dashboard control flow throughout.
    const capture = window.html2canvas;
    window.clonedSections = [];
    window.html2canvas = async (element, options) => {
      if (window.clonedSections.length < 2 && element.matches(".summary-grid, .group-card")) {
        return capture(element, {
          ...options, scale: 0.5,
          onclone(doc, copy) {
            options.onclone(doc, copy);
            const style = doc.defaultView.getComputedStyle(copy);
            const bars = Array.from(copy.querySelectorAll(".group-bar span"));
            const header = copy.querySelector(".group-table thead");
            const firstRow = copy.querySelector(".group-table tbody tr");
            const position = header && doc.defaultView.getComputedStyle(header).position;
            window.clonedSections.push([
              copy.matches(".summary-grid") ? "summary" : "groups", style.opacity, style.animationName,
              bars.every(bar => doc.defaultView.getComputedStyle(bar).animationName === "none"),
              position, !header || position === "absolute" ||
                (firstRow && header.getBoundingClientRect().bottom <= firstRow.getBoundingClientRect().top + 1)
            ]);
          }
        });
      }
      return document.createElement("canvas");
    };
  });
  const takeFiles = () => page.evaluate(() => window.files.splice(0));
  const clearToasts = () => page.locator("[data-toast-container]").evaluate(node => node.replaceChildren());
  const stopped = async title => {
    await page.getByText(title, { exact: true }).waitFor({ state: "attached" });
    assert.deepEqual(await takeFiles(), []);
    await clearToasts();
  };
  async function load(name, bounds, data) {
    await click("[data-snapshot-load]");
    await page.fill("[data-snapshot-import-text]", snapshot(name, bounds, data));
    await page.fill("[data-snapshot-import-password]", password);
    await click("[data-snapshot-import-submit]");
    await page.locator("[data-upload-meta]", { hasText: name }).waitFor({ state: "attached" });
    assert.equal(await page.inputValue("#timeframeFilter"), "custom");
    return page.evaluate(() => JSON.parse(localStorage.getItem("copilotFilterPrefs")));
  }

  const start = "2024-11-03";
  const end = "2025-01-19";
  const openStart = await load("open-start.csv", { customEnd: end });
  assert.deepEqual([openStart.customStart, openStart.customEnd], [null, end]);
  assert.equal(await page.inputValue("#customRangeStart"), "");
  for (const [name, bounds] of [
    ["rollover.csv", { customStart: "2025-02-30", customEnd: end }],
    ["invalid.csv", { customStart: start, customEnd: false }]
  ]) {
    assert.deepEqual(await load(name, bounds), openStart, "invalid dates must not overwrite saved preferences");
    assert.match(await page.textContent("[data-custom-range-hint]"), /invalid/i);
    await click("[data-export-excel]");
    await stopped("Export stopped");
  }
  await click("[data-snapshot-save]");
  await page.fill("[data-snapshot-password]", password);
  await page.fill("[data-snapshot-password-confirm]", password);
  await click("[data-snapshot-generate]");
  await page.locator("[data-snapshot-error]", { hasText: /fix the custom date range/i }).waitFor();
  assert.equal(await page.inputValue("[data-snapshot-output-text]"), "");
  await click("[data-snapshot-cancel]");
  const openEnd = await load("open-end.csv", { customStart: start });
  assert.deepEqual([openEnd.customStart, openEnd.customEnd], [start, null]);
  assert.equal(await page.inputValue("#customRangeEnd"), "");
  console.log("PASS snapshot bounds and persistence");

  // Dispatch both changes and the export in one browser task, before the debounce
  // can fire. Wait for persistence from the completed redraw instead of sleeping.
  for (const id of ["organizationFilter", "countryFilter"]) {
    await page.evaluate(id => {
      const select = document.getElementById(id);
      localStorage.removeItem("copilotFilterPrefs");
      for (const value of [Array.from(select.options).find(o => o.value !== "all").value, "all"]) {
        select.value = value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      }
      document.querySelector("[data-export-excel]").click();
    }, id);
    await stopped("Export stopped");
    await page.waitForFunction(() => localStorage.getItem("copilotFilterPrefs") !== null);
    await click("[data-export-excel]");
    assert.deepEqual(await takeFiles(), ["xlsx"]);
  }
  console.log("PASS debounced filter changes and retry");

  // The temporary "no values" style must be restored even without a 2D context.
  const failedCanvas = await page.evaluate(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    let refused = false;
    HTMLCanvasElement.prototype.getContext = function (...args) {
      if (!this.isConnected && args[0] === "2d") {
        refused = true;
        return null;
      }
      return original.apply(this, args);
    };
    try {
      document.querySelector("[data-enabled-licenses-export-no-values]").click();
      return refused;
    } finally {
      HTMLCanvasElement.prototype.getContext = original;
    }
  });
  assert.equal(failedCanvas, true);
  assert.deepEqual(await takeFiles(), []);
  await click("[data-export-excel]");
  assert.deepEqual(await takeFiles(), ["xlsx"]);
  console.log("PASS failed PNG does not block subsequent reports");

  await click("[data-export-video]");
  await stopped("Export stopped");
  assert.equal(await page.getAttribute(total, "aria-pressed"), "true");
  // Exercise chart rendering on retry without buffering or encoding large frames.
  await page.evaluate(() => {
    GIF.prototype.addFrame = () => {};
    GIF.prototype.render = function () { this.emit("finished", new Blob([], { type: "image/gif" })); };
  });
  await click("[data-export-video]");
  await page.waitForFunction(() => window.files.length);
  assert.deepEqual(await takeFiles(), ["gif"]);
  console.log("PASS GIF library load, A → B → A and retry");

  await page.evaluate(() => {
    GIF.prototype.render = function () {
      window.finishGif = () => this.emit("finished", new Blob([], { type: "image/gif" }));
    };
  });
  await click("[data-export-video]");
  await page.waitForFunction(() => typeof window.finishGif === "function");
  await click(average);
  await page.evaluate(() => { window.finishGif(); delete window.finishGif; });
  await stopped("Export stopped");
  await click(total);
  console.log("PASS GIF cancellation during encoding");

  // When the live table has scrolled past, a sticky header can cover an exported row.
  await page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" }));
  await page.waitForFunction(() => document.querySelector(".group-table").getBoundingClientRect().bottom < 0);
  await click("[data-export-pdf]");
  await page.waitForFunction(() => window.files.length);
  assert.deepEqual(await takeFiles(), ["pdf"]);
  assert.deepEqual(await page.evaluate(() => window.clonedSections), [
    ["summary", "1", "none", true, null, true], ["groups", "1", "none", true, "static", true]
  ]);
  console.log("PASS PDF captures fully visible metrics and group breakdown");

  async function pendingPdf(label, change) {
    await page.evaluate(() => {
      const capture = window.html2canvas;
      window.html2canvas = element => {
        window.html2canvas = capture;
        return new Promise(resolve => { window.resumePdf = () => resolve(capture(element)); });
      };
      document.querySelector("[data-export-pdf]").click();
    });
    await page.waitForFunction(() => typeof window.resumePdf === "function");
    await change();
    await page.evaluate(() => { window.resumePdf(); delete window.resumePdf; });
    await stopped("PDF export stopped");
    await click("[data-export-pdf]");
    await page.waitForFunction(() => window.files.length);
    assert.deepEqual(await takeFiles(), ["pdf"]);
    console.log("PASS PDF cancellation and retry:", label);
  }
  for (const selector of [average, '[data-usage-trend-mode="percentage"]', '[data-returning-interval="monthly"]']) {
    await pendingPdf(selector, async () => {
      await click(selector);
      assert.match(await page.getAttribute(selector, "class"), /\bis-active\b/);
    });
  }
  await pendingPdf("usage month", async () => {
    const month = page.locator(".usage-month-toggle[data-month]").first();
    const before = await month.getAttribute("class");
    await month.evaluate(button => button.click());
    assert.notEqual(await month.getAttribute("class"), before);
  });
  await pendingPdf("chart legend A → B → A", async () => {
    const chart = page.locator("[data-usage-trend-chart]");
    for (const visible of [false, true]) {
      const position = await chart.evaluate(canvas => {
        const box = Chart.getChart(canvas).legend.legendHitBoxes[0];
        return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
      });
      await chart.click({ position });
      await page.waitForFunction(visible => Chart.getChart("usageTrendChart").isDatasetVisible(0) === visible, visible);
    }
  });

  // Cross the table's 100-row cutoff with a different first row after sorting.
  const agents = [
    "Agent ID,Agent name,Creator type,Active users (licensed),Active users (unlicensed),Responses sent to users,Last activity date (UTC)",
    ...Array.from({ length: 101 }, (_, i) => `id-${i},Agent ${101 - i},Custom,3,2,11,2025-01-19`)
  ];
  await click("[data-agent-toggle]");
  await click('[data-agent-tab="agents"]');
  await page.setInputFiles('[data-agent-hub-input="agents"]', {
    name: "DeclarativeAgents_Agents_test.csv", mimeType: "text/csv", buffer: Buffer.from(agents.join("\n"))
  });
  const rows = page.locator('[data-agent-hub-tbody="agents"] tr');
  await rows.nth(99).waitFor({ state: "attached" });
  assert.equal(await rows.count(), 100);
  await pendingPdf("agent sort", async () => {
    const before = await rows.first().textContent();
    await click('[data-agent-hub-sort-context="agents"][data-agent-hub-sort-key="agentName"]');
    assert.notEqual(await rows.first().textContent(), before);
  });
  await pendingPdf("agent expansion", async () => {
    await click('[data-agent-hub-toggle="agents"]');
    assert.equal(await rows.count(), 101);
  });
  await pendingPdf("agent search", async () => {
    await page.fill("#agentAgentsFilter", "Agent 101");
    assert.equal(await rows.count(), 1);
  });

  // A repeated person and an hours-only user distinguish the group's rate
  // from both its action count and the latest week's adoption percentage.
  const activity = [
    csv.split(/\r?\n/)[0],
    "U1,North,Norway,north.test,2025-01-12,3,0.3,1,1,1,1,1",
    "U2,North,Norway,north.test,2025-01-12,7,1.7,1,2,1,1,1",
    "U3,North,Norway,north.test,2025-01-12,0,1,0,0,0,0,1",
    "U1,North,Norway,north.test,2025-01-19,4,0.5,1,1,1,1,1"
  ].join("\n");
  await load("units.csv", { customStart: "2025-01-01" }, activity);
  const groupValue = () => page.textContent("[data-group-body] .value-cell");
  const latest = () => page.textContent("[data-summary-latest-metric]");
  await click('[data-filter-metric-button="adoption"]');
  assert.equal(await groupValue(), "66.7%");
  assert.equal(await latest(), "100%");
  assert.match(await page.textContent("[data-summary-latest-note]"), /33\.3 pp/);
  await click('[data-filter-metric-button="hours"]');
  assert.equal(await groupValue(), "3.5 hrs");
  assert.equal(await latest(), "0.5 hrs");
  await click('[data-filter-metric-button="actions"]');
  assert.equal(await groupValue(), "14");
  assert.equal(await latest(), "4");
  console.log("PASS adoption, hours and actions in the group table and latest-period card");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => { window.clonedSections = []; });
  await click("[data-export-pdf]");
  await page.waitForFunction(() => window.files.length);
  assert.deepEqual(await takeFiles(), ["pdf"]);
  assert.deepEqual(await page.evaluate(() => window.clonedSections[1]),
    ["groups", "1", "none", true, "absolute", true]);
  console.log("PASS PDF preserves the mobile group card layout");
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
