// Shared stand-ins for the app's native side, used by every spec.
import zlib from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, Page } from "@playwright/test";

// The pages under test (served by serve.mjs).
export const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../app/Swarm/Web");

export function assert(cond, message) {
  if (!cond) throw new Error(`Assertion failed: ${message}`);
}

// The app's WKWebView has no CSS scroll anchoring; Chromium does, and would silently correct every
// jump the page itself causes. Scroll tests run without it.
export async function webkitPage(browser, options) {
  const page = await browser.newPage(options);
  await page.addInitScript(() => {
    document.addEventListener("DOMContentLoaded", () => {
      const style = document.createElement("style");
      style.textContent = "* { overflow-anchor: none !important; }";
      document.head.appendChild(style);
    });
  });
  return page;
}

// The composer is native (Composer.swift): the app tells the page how much of its foot the composer
// covers (`dock`), and the page reports what the composer shows (`composerState`). These stand in
// for the app. `panel` defaults to a 16 pt inset column across the window.
export async function sendDock(page, opts = {}) {
  await page.evaluate((o) => {
    const msg = Object.assign({ type: "dock", height: 120, keyboard: 0 }, o);
    if (!msg.panel) msg.panel = [16, innerWidth - 32, 112];
    window.SwarmChat.receive(msg);
  }, opts);
}

export async function sendCommand(page, name, payload) {
  await page.evaluate(({ name, payload }) => window.SwarmChat.receive({ type: "command", name, payload }), { name, payload });
}

// The latest `composerState` the page posted (null before the first one).
export async function composerState(page) {
  return page.evaluate(() => window.__composerState || null);
}

// The composer's top edge in page coordinates, as the dock message placed it.
export async function dockTop(page) {
  return page.evaluate(() => innerHeight - window.SwarmChat.getState().dock.covers);
}

// Code blocks wrap instead of scrolling sideways, keep their copy button, and are highlighted.
// A picture in your message takes its final size before it loads (from the w/h the runner or the
// composer sends), so the conversation keeps its length while it downloads (the user, build 353).
export function solidPng(w, h) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, 0x55)]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

export async function checkReadOnlyStatus(page, selector, expanded = false) {
  const target = page.locator(selector);
  const sent = await page.evaluate(() => window.__swarmSent.length);
  await target.click({ timeout: 2500 });
  const result = await page.evaluate((index) => {
    const right = document.querySelector(".live-head-main");
    const actions = window.__swarmSent.slice(index).filter(m => /^(open|agentMenu)/.test(m.action));
    return {
      actions, expanded: String(Boolean(window.__composerState?.progress?.expanded)),
      collapsed: right.closest(".live-area").classList.contains("collapsed"),
      interactive: [right, ...right.querySelectorAll("*")].some(el => {
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || el.closest(".live-tabs")) return false;
        return el.matches("button, a, [role=button], [role=link], [tabindex], [data-open-member], [aria-expanded], [data-pressing], [data-press-fade]") ||
          cs.cursor === "pointer";
      }),
    };
  }, sent);
  assert(!result.actions.length && !result.interactive && result.expanded === String(expanded) && result.collapsed === !expanded,
    `Read-only ${selector} must leave the card ${expanded ? "open" : "closed"}: ${JSON.stringify(result)}`);
}

// One agent span (DESIGN.md "Agent span"): every agent named on a page is the same capsule, the
// mark and name in the span fill, wherever it sits (text, source line, bubble, tool row, board,
// live status, progress). `min`: how many spans the page must show.
export async function assertAgentSpans(page, where, min) {
  const spans = await page.evaluate(() => [...document.querySelectorAll(".member-ref")].filter((el) => el.getClientRects().length).map((el) => {
    const cs = getComputedStyle(el), r = el.getBoundingClientRect();
    return { where: (el.parentElement.closest("[class]") || {}).className || "", h: r.height, radius: parseFloat(cs.borderTopLeftRadius),
      fill: cs.backgroundColor, weight: cs.fontWeight, mark: !!el.querySelector(".member-ref-icon svg") };
  }));
  assert(spans.length >= min, `${where}: expected at least ${min} agent spans, saw ${spans.length}`);
  // No fill and no capsule since 2026-12-17 (the user: "都不要再使用背景，就直接内联一个图标，加一小段可以点的名字").
  const bad = spans.filter((s) => !/rgba\(0, 0, 0, 0\)|transparent/.test(s.fill) || !s.mark);
  assert(!bad.length, `${where}: an agent shows outside the inline span: ${JSON.stringify(bad)}`);
}

