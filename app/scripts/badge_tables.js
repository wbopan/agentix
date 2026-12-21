// Builds Swarm/Web/badge-data.js and hub/src/badges.ts, the agent badges Agentix draws (Swift and the page alike).
// Run with node from app:  node scripts/badge_tables.js
// Every glyph is drawn here from scratch on a 24 grid (Agentix's own set):
// a badge is a tinted disc with a two-tone line glyph that says what the agent does (no face: two ink-dot eyes
// were tried and taken out again the same day). Each glyph is a `fill` (the palette's mid tone) under a `stroke`
// (the dark ink, round caps and joins), both written out as absolute M/L/C/Z so Swift reads them without an SVG
// parser (`Badge` in Marks.swift).
// `rules` pick a glyph from an agent's id, name and brief when nobody picked one: hits in the id or name count
// twice (capped at 2 per rule), in the brief 1.2x (capped at 2 per rule), times the rule's weight; highest score
// wins, ties go to the earlier rule, nothing matched is the asterisk.
const fs = require("fs");
const path = require("path");

const PALETTE = [
  // name, tint (disc), fill (glyph's mid tone), ink (lines; the stored color)
  ["rose", "#F7DEE5", "#EBA3B3", "#9A3550"],
  ["peach", "#FBE3D4", "#F3B392", "#A24A26"],
  ["amber", "#F8EAC6", "#EEC66E", "#875A0B"],
  ["olive", "#E7EECC", "#BCD27E", "#51661A"],
  ["green", "#D8EEDD", "#93D1A6", "#22663A"],
  ["teal", "#D3ECE8", "#86CABF", "#1B695E"],
  ["sky", "#D9EAF7", "#94C3EA", "#215B8B"],
  ["indigo", "#DFE2FA", "#A6AFF0", "#39429E"],
  ["violet", "#EAE1F8", "#C3ABEA", "#5C3C96"],
  ["slate", "#E3E6EB", "#B6BEC9", "#45505E"],
];

const R = (x, y, w, h, r) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}"/>`;
const C = (x, y, r) => `<circle cx="${x}" cy="${y}" r="${r}"/>`;
const P = d => `<path d="${d}"/>`;
const cogStroke = (() => { let d = ""; for (let k = 0; k < 8; k++) { const a = k * Math.PI / 4, c = Math.cos(a), s = Math.sin(a); d += `M${(12 + c * 7.2).toFixed(2)} ${(12 + s * 7.2).toFixed(2)}L${(12 + c * 9).toFixed(2)} ${(12 + s * 9).toFixed(2)}`; } return P(d) + C(12, 12, 5.6) + C(12, 12, 2); })();

// name: [label, fill, stroke]
const G = {
  // build and code (34)
  terminal: ["Terminal", R(4, 5, 16, 14, 2.5), R(4, 5, 16, 14, 2.5) + P("M8 10l2.5 2-2.5 2M12.5 14.5h3.5")],
  code: ["Code", R(7, 8, 10, 8, 2.5), P("M9 7l-5 5 5 5M15 7l5 5-5 5M13.2 6l-2.4 12")],
  branch: ["Branch", C(7, 6, 2.2) + C(7, 18, 2.2) + C(17, 8, 2.2), C(7, 6, 2.2) + C(7, 18, 2.2) + C(17, 8, 2.2) + P("M7 8.2v7.6M17 10.2c0 4.2-10 2.2-10 5.6")],
  bug: ["Bug", P("M8 10a4 4 0 0 1 8 0v4a4 4 0 0 1-8 0z"), P("M8 10a4 4 0 0 1 8 0v4a4 4 0 0 1-8 0zM12 10v8M8 12H4.5M16 12h3.5M8.5 16.5l-3 2M15.5 16.5l3 2M9 7.5L6.5 5M15 7.5L17.5 5")],
  flame: ["Incident", P("M12 3.2c2.5 2.8 6.3 5.8 6.3 10.3a6.3 6.3 0 1 1-12.6 0c0-2.7 1.4-4.8 2.8-6.4-.2 1.8.6 3.1 1.7 3.4-.3-2.5.6-5.2 1.8-7.3z"), P("M12 3.2c2.5 2.8 6.3 5.8 6.3 10.3a6.3 6.3 0 1 1-12.6 0c0-2.7 1.4-4.8 2.8-6.4-.2 1.8.6 3.1 1.7 3.4-.3-2.5.6-5.2 1.8-7.3zM12 19.8c-1.8 0-3-1.2-3-2.8 0-1.5 1.3-2.6 3-4.1 1.7 1.5 3 2.6 3 4.1 0 1.6-1.2 2.8-3 2.8z")],
  cog: ["Config", C(12, 12, 5.6), cogStroke],
  sliders: ["Tuning", C(8.5, 7, 2) + C(15.5, 12, 2) + C(10, 17, 2), P("M4 7h2.5M10.5 7H20M4 12h9.5M17.5 12H20M4 17h4M12 17h8") + C(8.5, 7, 2) + C(15.5, 12, 2) + C(10, 17, 2)],
  wrench: ["Maintenance", P("M14.5 4a5 5 0 0 0-4.6 6.9L4 16.8 7.2 20l5.9-5.9A5 5 0 0 0 20 9.5l-3 3-3-.5-.5-3 3-3a5 5 0 0 0-2-.5z"), P("M14.5 4a5 5 0 0 0-4.6 6.9L4 16.8 7.2 20l5.9-5.9A5 5 0 0 0 20 9.5l-3 3-3-.5-.5-3 3-3a5 5 0 0 0-2-.5z")],
  database: ["Database", P("M5 6.5c0 1.7 3.1 3 7 3s7-1.3 7-3-3.1-3-7-3-7 1.3-7 3z"), P("M5 6.5c0-1.7 3.1-3 7-3s7 1.3 7 3v11c0 1.7-3.1 3-7 3s-7-1.3-7-3zM5 6.5c0 1.7 3.1 3 7 3s7-1.3 7-3M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3")],
  drive: ["Storage", R(4, 13, 16, 6.5, 2), P("M6.5 5.5h11l2.5 7.5H4z") + R(4, 13, 16, 6.5, 2) + P("M14.5 16.25h2.5M7.5 16.25h.01")],
  folder: ["Folder", P("M3.5 7.5a2 2 0 0 1 2-2h4.2l2 2H18.5a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"), P("M3.5 7.5a2 2 0 0 1 2-2h4.2l2 2H18.5a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2zM3.5 10.5h17")],
  cloud: ["Cloud", P("M7 18.5a4 4 0 0 1-.5-8 5.5 5.5 0 0 1 10.6-1.5A4.5 4.5 0 0 1 17.5 18.5z"), P("M7 18.5a4 4 0 0 1-.5-8 5.5 5.5 0 0 1 10.6-1.5A4.5 4.5 0 0 1 17.5 18.5z")],
  globe: ["Network", C(12, 12, 8.5), C(12, 12, 8.5) + P("M3.5 12h17M12 3.5c-3.2 3.2-3.2 13.8 0 17M12 3.5c3.2 3.2 3.2 13.8 0 17")],
  link: ["Link", `<g transform="rotate(-45 12 12)">${R(3.5, 8.5, 9, 7, 3.5)}${R(11.5, 8.5, 9, 7, 3.5)}</g>`, `<g transform="rotate(-45 12 12)">${P("M10.5 8.5H7a3.5 3.5 0 0 0 0 7h3.5M13.5 8.5H17a3.5 3.5 0 0 1 0 7h-3.5M8.5 12h7")}</g>`],
  plug: ["Provider", P("M6.5 7.5h11v3a5.5 5.5 0 0 1-11 0z"), P("M9 3.5v4M15 3.5v4M6.5 7.5h11v3a5.5 5.5 0 0 1-11 0zM12 16v4.5")],
  chip: ["Compute", R(6.5, 6.5, 11, 11, 2), R(6.5, 6.5, 11, 11, 2) + R(9.5, 9.5, 5, 5, 1) + P("M9.5 3.5v3M14.5 3.5v3M9.5 17.5v3M14.5 17.5v3M3.5 9.5h3M3.5 14.5h3M17.5 9.5h3M17.5 14.5h3")],
  bolt: ["Performance", P("M13.2 3.5L5.8 13h5.4l-1.4 7.5 8.4-10h-5.4z"), P("M13.2 3.5L5.8 13h5.4l-1.4 7.5 8.4-10h-5.4z")],
  gauge: ["Usage", P("M4.5 16.5a8 8 0 1 1 15 0z"), P("M4.5 16.5a8 8 0 1 1 15 0M4.5 16.5h15M12 16.5l3.8-4.5") + C(12, 16.5, 1.5)],
  sync: ["Migration", C(12, 12, 5.5), P("M18.5 9.5A7 7 0 0 0 6.5 7.5M18.5 5v4.5H14M5.5 14.5a7 7 0 0 0 12 2M5.5 19v-4.5H10")],
  cube: ["Build", P("M12 3.5l8 4.5-8 4.5-8-4.5z"), P("M12 3.5l8 4.5v8l-8 4.5-8-4.5V8zM4 8l8 4.5 8-4.5M12 12.5v8")],
  modules: ["Architecture", R(4, 4, 6.8, 6.8, 1.6) + R(4, 13.2, 6.8, 6.8, 1.6) + R(13.2, 13.2, 6.8, 6.8, 1.6) + `<g transform="rotate(14 16.6 7.4)">${R(13.5, 4.3, 6.2, 6.2, 1.4)}</g>`, R(4, 4, 6.8, 6.8, 1.6) + R(4, 13.2, 6.8, 6.8, 1.6) + R(13.2, 13.2, 6.8, 6.8, 1.6) + `<g transform="rotate(14 16.6 7.4)">${R(13.5, 4.3, 6.2, 6.2, 1.4)}</g>`],
  rocket: ["Release", P("M12 3c3 2 4.5 5 4.5 9l-1.5 4h-6l-1.5-4c0-4 1.5-7 4.5-9z"), P("M12 3c3 2 4.5 5 4.5 9l-1.5 4h-6l-1.5-4c0-4 1.5-7 4.5-9zM9 16l-2.5 1 .5-3.5M15 16l2.5 1-.5-3.5M12 18.5V21") + C(12, 10, 1.6)],
  laptop: ["Desktop", R(4.5, 5, 15, 10.5, 2), R(4.5, 5, 15, 10.5, 2) + P("M2.5 18.5h19M4.5 15.5l-2 3M19.5 15.5l2 3")],
  phone: ["Mobile", R(7, 3, 10, 18, 2.5), R(7, 3, 10, 18, 2.5) + P("M10.5 18h3")],
  layout: ["Interface", R(3.5, 4.5, 17, 4.5, 2), R(3.5, 4.5, 17, 15, 2) + P("M3.5 9h17M9.5 9v10.5")],
  browser: ["Web", R(3.5, 4.5, 17, 4, 2), R(3.5, 4.5, 17, 15, 2) + P("M3.5 8.5h17M7.5 12.5h9M7.5 15.5h6")],
  palette: ["Design", P("M12 3.5a8.5 8.5 0 0 0 0 17c1.3 0 2-.8 2-1.8 0-1.2-1-1.7-1-2.8 0-1 .8-1.9 2-1.9h2.2a3.3 3.3 0 0 0 3.3-3.3C20.5 6.8 16.7 3.5 12 3.5z"), P("M12 3.5a8.5 8.5 0 0 0 0 17c1.3 0 2-.8 2-1.8 0-1.2-1-1.7-1-2.8 0-1 .8-1.9 2-1.9h2.2a3.3 3.3 0 0 0 3.3-3.3C20.5 6.8 16.7 3.5 12 3.5zM8 11.5h.01M10 7.5h.01M14.5 7.5h.01")],
  puzzle: ["Plugin", P("M5 5h4.5a2 2 0 1 1 4 0H18v4.5a2 2 0 1 1 0 4V19h-4.5a2 2 0 1 0-4 0H5v-4.5a2 2 0 1 0 0-4z"), P("M5 5h4.5a2 2 0 1 1 4 0H18v4.5a2 2 0 1 1 0 4V19h-4.5a2 2 0 1 0-4 0H5v-4.5a2 2 0 1 0 0-4z")],
  lock: ["Privacy", R(5, 10.5, 14, 10, 2.5), R(5, 10.5, 14, 10, 2.5) + P("M8 10.5V8a4 4 0 0 1 8 0v2.5M12 14.5v2")],
  key: ["Credentials", C(8, 15.5, 4), C(8, 15.5, 4) + P("M11 12.5l8-8M16.5 7l2.5 2.5M14 9.5l2 2")],
  codeSearch: ["Audit", C(10.5, 10.5, 6.5), C(10.5, 10.5, 6.5) + P("M15.3 15.3l5 5M9 8.5l-2 2 2 2M12 8.5l2 2-2 2")],
  tube: ["Testing", C(12, 12, 8.5), C(12, 12, 8.5) + P("M8 12.3l2.8 2.8 5.2-5.6")],
  server: ["Server", R(4, 4, 16, 7, 2), R(4, 4, 16, 7, 2) + R(4, 13, 16, 7, 2) + P("M7.5 7.5h.01M7.5 16.5h.01M11 7.5h5.5M11 16.5h5.5")],
  broom: ["Cleanup", P("M8 12h8l1.5 8.5h-11z"), P("M16.5 3.5L12 12M8 12h8l1.5 8.5h-11zM10.5 16v4.5M13.5 16v4.5")],

  // research (27)
  doc: ["Paper", P("M6.5 3.5h7.5l4 4v13h-11.5z"), P("M6.5 3.5h7.5l4 4v13h-11.5zM14 3.5v4h4M9.5 12h5M9.5 15.5h5")],
  slides: ["Slides", R(3.5, 4.5, 17, 11, 2), R(3.5, 4.5, 17, 11, 2) + P("M12 15.5v4.5M8.5 20l3.5-2.5L15.5 20M7.5 9h5M7.5 12h8")],
  scroll: ["Spec", P("M6.5 4.5h11a2 2 0 0 1 2 2v2H17v11H6.5a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2z"), P("M17 17.5V6.5a2 2 0 0 1 3.5-1.3V8.5H17M6.5 4.5h12M6.5 4.5a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2H15a2 2 0 0 0 2-2v-1H8.5v1a2 2 0 0 1-2 2M8 9.2h5.5M8 12.8h5.5")],
  book: ["Reading", P("M3.5 6c3-1 6-1 8.5 1v12c-2.5-2-5.5-2-8.5-1zM20.5 6c-3-1-6-1-8.5 1v12c2.5-2 5.5-2 8.5-1z"), P("M3.5 6c3-1 6-1 8.5 1v12c-2.5-2-5.5-2-8.5-1zM20.5 6c-3-1-6-1-8.5 1v12c2.5-2 5.5-2 8.5-1z")],
  award: ["Conference", C(12, 9.2, 5.2), C(12, 9.2, 5.2) + P("M9 13.5l-1.5 7 4.5-2.3 4.5 2.3-1.5-7")],
  scale: ["Review", P("M3.5 13.5a3 2.5 0 0 0 6 0zM14.5 13.5a3 2.5 0 0 0 6 0z"), P("M12 4.5v15M8 19.5h8M5 7.5h14M6.5 7.5L3.5 13.5h6L6.5 7.5M17.5 7.5l-3 6h6l-3-6M3.5 13.5a3 2.5 0 0 0 6 0M14.5 13.5a3 2.5 0 0 0 6 0")],
  flask: ["Experiment", P("M7.4 14.5h9.2l2.4 4c.6 1-.1 2-1.2 2H6.2c-1.1 0-1.8-1-1.2-2z"), P("M9.5 3.5h5M10.5 3.5V9L5 18.5c-.6 1 .1 2 1.2 2h11.6c1.1 0 1.8-1 1.2-2L13.5 9V3.5")],
  atom: ["Science", C(12, 12, 3.2), C(12, 12, 1.3) + `<g transform="rotate(45 12 12)">${P("M3.2 12a8.8 3.4 0 1 0 17.6 0 8.8 3.4 0 1 0-17.6 0z")}</g>` + `<g transform="rotate(-45 12 12)">${P("M3.2 12a8.8 3.4 0 1 0 17.6 0 8.8 3.4 0 1 0-17.6 0z")}</g>`],
  microscope: ["Deep Dive", `<g transform="rotate(28 11.5 8.5)">${R(9.2, 4, 4.6, 8.5, 1.3)}</g>`, `<g transform="rotate(28 11.5 8.5)">${R(9.2, 4, 4.6, 8.5, 1.3)}</g>` + P("M14.5 9.5a5.5 5.5 0 0 1 1.5 10.3M5 20h14M6.5 15h6.5")],
  lightbulb: ["Ideas", P("M7.5 9.5a4.5 4.5 0 1 1 9 0c0 1.8-1.2 2.9-1.7 4.4H9.2c-.5-1.5-1.7-2.6-1.7-4.4z"), P("M7.5 9.5a4.5 4.5 0 1 1 9 0c0 1.8-1.2 2.9-1.7 4.4H9.2c-.5-1.5-1.7-2.6-1.7-4.4zM9.5 16.8h5M10.3 19.6h3.4")],
  map: ["Map", P("M9.5 6.5l5-2v13l-5 2z"), P("M4 6.5l5.5-2 5 2 5.5-2v13l-5.5 2-5-2-5.5 2zM9.5 4.5v13M14.5 6.5v13")],
  target: ["Benchmark", C(12, 12, 5.2), C(12, 12, 8.5) + C(12, 12, 5.2) + C(12, 12, 1.6)],
  sparkle: ["Training", P("M10 3.5c.6 4.3 2.2 5.9 6.5 6.5-4.3.6-5.9 2.2-6.5 6.5-.6-4.3-2.2-5.9-6.5-6.5 4.3-.6 5.9-2.2 6.5-6.5z"), P("M10 3.5c.6 4.3 2.2 5.9 6.5 6.5-4.3.6-5.9 2.2-6.5 6.5-.6-4.3-2.2-5.9-6.5-6.5 4.3-.6 5.9-2.2 6.5-6.5zM17.5 15v5M15 17.5h5")],
  layers: ["Pipeline", P("M12 4l8.5 4.5L12 13 3.5 8.5z"), P("M12 4l8.5 4.5L12 13 3.5 8.5zM3.5 12.5L12 17l8.5-4.5M3.5 16.5L12 21l8.5-4.5")],
  table: ["Dataset", R(3.5, 5, 17, 5, 2), R(3.5, 5, 17, 14, 2) + P("M3.5 10h17M3.5 14.5h17M9.5 5v14")],
  lineChart: ["Trends", P("M7.5 15l3.5-4 3 2.5 5-6V20H7.5z"), P("M4 4v16h16M7.5 15l3.5-4 3 2.5 5-6")],
  chart: ["Metrics", R(4.5, 13, 3.5, 7, 1) + R(10.25, 8, 3.5, 12, 1) + R(16, 4.5, 3.5, 15.5, 1), R(4.5, 13, 3.5, 7, 1) + R(10.25, 8, 3.5, 12, 1) + R(16, 4.5, 3.5, 15.5, 1)],
  image: ["Figures", P("M3.5 16l5-5 4 4 3-3 5 5v1.5a1.5 1.5 0 0 1-1.5 1.5h-14A1.5 1.5 0 0 1 3.5 17.5z"), R(3.5, 5, 17, 14, 2) + P("M3.5 16l5-5 4 4 3-3 5 5") + C(15.5, 9, 1.4)],
  magnifier: ["Research", C(10.5, 10.5, 6), C(10.5, 10.5, 6) + P("M15 15l5 5")],
  pen: ["Writing", P("M12 21l-5-8 2-6h6l2 6z"), P("M12 21l-5-8 2-6h6l2 6zM12 21v-6.5M9 4h6") + C(12, 13, 1.4)],
  pencil: ["Editing", P("M15.5 4.5l4 4L9 19l-5 1 1-5z"), P("M15.5 4.5l4 4L9 19l-5 1 1-5zM13.5 6.5l4 4")],
  cap: ["Teaching", P("M2.5 9.5L12 5l9.5 4.5L12 14z"), P("M2.5 9.5L12 5l9.5 4.5L12 14zM6.5 11.5V16c3 2.5 8 2.5 11 0v-4.5M21.5 9.5v5")],
  clipboard: ["Quality", R(5, 4.5, 14, 16.5, 2.5), R(5, 4.5, 14, 16.5, 2.5) + R(9, 3, 6, 3.5, 1.2) + P("M8.5 12l2 2 4-4M8.5 17h7")],
  sprout: ["Sourcing", P("M12 12.5c0-4-3-6.5-7.5-6.5 0 4 3 6.5 7.5 6.5zM12 10.5c0-3.5 2.5-6 6.5-6 0 3.5-2.5 6-6.5 6z"), P("M12 20.5v-8M12 12.5c0-4-3-6.5-7.5-6.5 0 4 3 6.5 7.5 6.5zM12 10.5c0-3.5 2.5-6 6.5-6 0 3.5-2.5 6-6.5 6zM7 20.5h10")],
  funnel: ["Filtering", P("M4 5h16l-6 7.5V19l-4 1.5v-8z"), P("M4 5h16l-6 7.5V19l-4 1.5v-8z")],
  building: ["Building", P("M12 9h7v11.5h-7z"), P("M5 20.5V6l7-2.5v17M12 9h7v11.5M3.5 20.5h17M8 9h.01M8 12.5h.01M8 16h.01M15.5 12.5h.01M15.5 16h.01")],
  shield: ["Security", P("M12 3.5l7.5 3v5.5c0 4.5-3.2 7.6-7.5 9-4.3-1.4-7.5-4.5-7.5-9V6.5z"), P("M12 3.5l7.5 3v5.5c0 4.5-3.2 7.6-7.5 9-4.3-1.4-7.5-4.5-7.5-9V6.5zM8.8 12.2l2.2 2.2 4.2-4.4")],

  // run the team (11)
  swarm: ["Swarm", C(12, 6, 2.5) + C(6.2, 16.5, 2.5) + C(17.8, 16.5, 2.5), C(12, 6, 2.5) + C(6.2, 16.5, 2.5) + C(17.8, 16.5, 2.5) + P("M10.7 8.2L7.5 14.2M13.3 8.2l3.2 6M8.7 16.5h6.6")],
  compass: ["Coordinator", P("M15.5 8.5l-2 5-5 2 2-5z"), C(12, 12, 8.5) + P("M15.5 8.5l-2 5-5 2 2-5z")],
  checklist: ["Checklist", R(4, 4, 16, 16, 3), R(4, 4, 16, 16, 3) + P("M7.5 9l1.5 1.5 2.5-3M13.5 9h3M7.5 15l1.5 1.5 2.5-3M13.5 15h3")],
  eye: ["Monitor", P("M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z"), P("M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z") + C(12, 12, 2.6)],
  bell: ["Alerts", P("M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15z"), P("M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0")],
  clock: ["Schedule", C(12, 12, 8.2), C(12, 12, 8.2) + P("M12 7.5v4.8l3.2 2")],
  inbox: ["Inbox", P("M4 13.5h4.5l1.3 2.2h4.4l1.3-2.2H20V18a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"), P("M4 13.5l1.5-5.5A1.8 1.8 0 0 1 7.2 6.8H8.5M20 13.5l-1.5-5.5a1.8 1.8 0 0 0-1.7-1.2H15.5M4 13.5V18a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4.5M4 13.5h4.5l1.3 2.2h4.4l1.3-2.2H20M12 4v7.2M9.2 8.6L12 11.4l2.8-2.8")],
  flag: ["Milestone", P("M6 5h12.5l-2.4 4.5 2.4 4.5H6z"), P("M6 4v16.5M6 5h12.5l-2.4 4.5 2.4 4.5H6")],
  archive: ["Archive", R(4.5, 8.5, 15, 11, 1.8), R(3.5, 4.5, 17, 4, 1.3) + P("M5 8.5v9.2A1.8 1.8 0 0 0 6.8 19.5h10.4A1.8 1.8 0 0 0 19 17.7V8.5M9.5 12.5h5")],
  bookmark: ["Memory", P("M7 3.5h10v17l-5-3.5-5 3.5z"), P("M7 3.5h10v17l-5-3.5-5 3.5z")],
  asterisk: ["General", C(12, 12, 3.4), P("M12 4.5v15M5.5 8.25l13 7.5M5.5 15.75l13-7.5")],

  // daily life (21)
  envelope: ["Mail", R(3.5, 6, 17, 12, 2), R(3.5, 6, 17, 12, 2) + P("M4.5 7.5l7.5 5.5 7.5-5.5")],
  chat: ["Chat", P("M5 5h14a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 19 17h-8l-4.5 3.5V17H5a1.5 1.5 0 0 1-1.5-1.5v-9A1.5 1.5 0 0 1 5 5z"), P("M5 5h14a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 19 17h-8l-4.5 3.5V17H5a1.5 1.5 0 0 1-1.5-1.5v-9A1.5 1.5 0 0 1 5 5z")],
  coffee: ["Meetup", P("M4.5 9.5h11v6.2a4.3 4.3 0 0 1-4.3 4.3H8.8a4.3 4.3 0 0 1-4.3-4.3z"), P("M4.5 9.5h11v6.2a4.3 4.3 0 0 1-4.3 4.3H8.8a4.3 4.3 0 0 1-4.3-4.3zM15.5 10.5H18a2.2 2.2 0 0 1 0 4.4h-2.5M8 4.5c0 1.2 1 1.5 1 2.7M12 4.5c0 1.2 1 1.5 1 2.7")],
  people: ["People", C(9, 8, 3) + P("M3.5 19.5c0-3.5 2.5-5.5 5.5-5.5s5.5 2 5.5 5.5z"), C(9, 8, 3) + P("M3.5 19.5c0-3.5 2.5-5.5 5.5-5.5s5.5 2 5.5 5.5zM16.5 11.5a2.5 2.5 0 1 0 0-5M17 14.2c2.2.3 3.5 2 3.5 4.8")],
  briefcase: ["Career", R(3.5, 8, 17, 11.5, 2.2), R(3.5, 8, 17, 11.5, 2.2) + P("M9 8V6a1.8 1.8 0 0 1 1.8-1.8h2.4A1.8 1.8 0 0 1 15 6v2M3.5 13h17M10.8 13v2h2.4v-2")],
  megaphone: ["Social", P("M4 10v4a1 1 0 0 0 1 1h2l8 4.5v-15L7 9H5a1 1 0 0 0-1 1z"), P("M4 10v4a1 1 0 0 0 1 1h2l8 4.5v-15L7 9H5a1 1 0 0 0-1 1zM7 15l1 4.5h2.5L10 15.5M18 9.5a3.5 3.5 0 0 1 0 5")],
  newspaper: ["News", R(4, 5, 12.5, 14.5, 1.8), P("M4 6.8A1.8 1.8 0 0 1 5.8 5h8.9a1.8 1.8 0 0 1 1.8 1.8v12.7H5.8A1.8 1.8 0 0 1 4 17.7zM16.5 9.5H19a1.5 1.5 0 0 1 1.5 1.5v6.7a1.8 1.8 0 0 1-1.8 1.8H16.5M7.2 9h6M7.2 12.5h6M7.2 15.8h4")],
  calendar: ["Calendar", R(4, 10, 16, 10, 2), R(4, 5.5, 16, 14.5, 2.5) + P("M4 10h16M8.5 3.5v4M15.5 3.5v4")],
  coin: ["Finance", C(12, 12, 8.5), C(12, 12, 8.5) + P("M14.6 9.3c-.5-1-1.5-1.6-2.6-1.6-1.5 0-2.5.8-2.5 2s1 1.7 2.5 2 2.7.8 2.7 2.1-1.2 2-2.7 2c-1.2 0-2.2-.6-2.7-1.6M12 6v1.6M12 16.4V18")],
  receipt: ["Billing", P("M5.5 4.5h13v15.5l-2.2-1.8-2.1 1.8-2.2-1.8-2.2 1.8-2.1-1.8-2.2 1.8z"), P("M5.5 4.5h13v15.5l-2.2-1.8-2.1 1.8-2.2-1.8-2.2 1.8-2.1-1.8-2.2 1.8zM8.5 9h7M8.5 12.5h7M8.5 16h4")],
  cart: ["Shopping", P("M7.2 7.5h12.8l-2 8H8.7z"), P("M3.5 4.5H6l2 11h10l2-8H7") + C(9.5, 19, 1.5) + C(16.5, 19, 1.5)],
  plane: ["Travel", P("M21 13.5l-7.5-2.5V5.5a1.5 1.5 0 0 0-3 0V11L3 13.5v2l7.5-1.5v4l-2 1.5v1l3.5-.8 3.5.8v-1l-2-1.5v-4l7.5 1.5z"), P("M21 13.5l-7.5-2.5V5.5a1.5 1.5 0 0 0-3 0V11L3 13.5v2l7.5-1.5v4l-2 1.5v1l3.5-.8 3.5.8v-1l-2-1.5v-4l7.5 1.5z")],
  passport: ["Passport", R(5.5, 3.5, 13, 17, 2), R(5.5, 3.5, 13, 17, 2) + C(12, 10.5, 3.2) + P("M8.8 10.5h6.4M9 16.8h6")],
  house: ["Personal", P("M6 9.5L12 4.5l6 5V20H6z"), P("M4 11l8-7 8 7M6 9.5V20h12V9.5M10 20v-5h4v5")],
  heart: ["Health", P("M12 20s-8-4.8-8-10.5A4.5 4.5 0 0 1 12 7a4.5 4.5 0 0 1 8 2.5C20 15.2 12 20 12 20z"), P("M12 20s-8-4.8-8-10.5A4.5 4.5 0 0 1 12 7a4.5 4.5 0 0 1 8 2.5C20 15.2 12 20 12 20z")],
  dumbbell: ["Fitness", R(5.5, 7.5, 3, 9, 1) + R(15.5, 7.5, 3, 9, 1), R(5.5, 7.5, 3, 9, 1) + R(15.5, 7.5, 3, 9, 1) + P("M3.5 10v4M20.5 10v4M8.5 12h7")],
  fork: ["Dining", P("M13.5 11c0-3.5 1-6.5 3-7.5V11z"), P("M7 3.5v6a2 2 0 0 0 4 0v-6M9 3.5v17M16.5 20.5v-17c-2 1-3 4-3 7.5h3")],
  mic: ["Voice", R(9, 3.5, 6, 11, 3), R(9, 3.5, 6, 11, 3) + P("M6 11.5a6 6 0 0 0 12 0M12 17.5v3M9 20.5h6")],
  camera: ["Media", P("M4 9.5a2 2 0 0 1 2-2h2.2l1.3-2h5l1.3 2H18a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"), P("M4 9.5a2 2 0 0 1 2-2h2.2l1.3-2h5l1.3 2H18a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z") + C(12, 13.5, 3.2)],
  moon: ["Night", P("M18.8 14.5A7.5 7.5 0 0 1 9.5 5.2a7.5 7.5 0 1 0 9.3 9.3z"), P("M18.8 14.5A7.5 7.5 0 0 1 9.5 5.2a7.5 7.5 0 1 0 9.3 9.3zM16.5 5.2v3M15 6.7h3")],
  pin: ["Events", P("M12 21s-6.5-6-6.5-11a6.5 6.5 0 0 1 13 0c0 5-6.5 11-6.5 11z"), P("M12 21s-6.5-6-6.5-11a6.5 6.5 0 0 1 13 0c0 5-6.5 11-6.5 11z") + C(12, 10, 2.3)],
};

// Category -> glyph rules (92 rules covering all non-asterisk glyphs).
// Domain/object nouns carry higher weight (1.5-2.0); generic action verbs (fix/audit/test/lead/study) carry
// lower weight (1.0-1.2) so specific subjects beat generic verbs. Per-field hit counts are capped at 2.
const RULES = [
  [/\bpptx?\b|\bslides?\b|幻灯片|组会|演示稿|\bdeck\b|\bkeynote\b/gi, "slides", 2.0],
  [/签证|美签|申根|过签|\bvisa\b|\bpassport\b|通行证|通关|护照/gi, "passport", 2.0],
  [/\biclr\b|\bneurips\b|\bicml\b|\bcvpr\b|\bemnlp\b|\bacl\b|\baaai\d*\b|\bnaacl\b|顶会|录用|\bworkshop\b|\boral\b|\bposter\b|\bconference\b/gi, "award", 1.8],
  [/发版|\btestflight\b|\bpromote\b|\brelease\b|正式版|\bbeta\b|上线发布/gi, "rocket", 1.8],
  [/安全|红队|攻防|\bguardrail\b|\bred.?team\b|\bsecurity\b|\bjailbreak\b|\bhijack\b|\binject|注入|hack|越狱|泄露|\bbreach\b/gi, "shield", 1.8],
  [/盲审|审稿|\brebuttal\b|同行评审|盲读|裁判|\bjudge\b|\bblind.?review\b|\bpeer.?review\b|\bpr\s*#?\d+.*review|\bpr\d+-review\b/gi, "scale", 1.8],
  [/报销|发票|账单|计费|扣费|费用|\binvoice\b|\breimburse|\breceipt\b|\bbilling\b|\bbill\b|\bcost\b/gi, "receipt", 1.9],
  [/财务|预算|支付|续费|充值|扣款|省钱|花费|开销|欠款|学费|宿舍费|投资|股票|\bfinance\b|\bpayment\b|\bbudget\b|\bmoney\b|\btopup\b|\bdebt\b|\bfee\b/gi, "coin", 1.7],
  [/画图|重绘|主图|\bfigure\b|\bfigs?\b|\bplot\b|配图|插图/gi, "image", 1.8],
  [/图表|可视化|柱状图|指标板|\bchart\b/gi, "chart", 1.6],
  [/曲线|趋势|分布|规律|\btimeline\b|\btrend\b|\bpattern\b/gi, "lineChart", 1.5],
  [/视觉设计|交互设计|ui设计|交互稿|原型|配色|头像|排版|图标|\bmockup\b|\bprototype\b|\bavatar\b|\bicons?\b|\bpalette\b|\bfigma\b/gi, "palette", 1.8],
  [/论文|\bpaper\b|稿件|\barxiv\b|\blatex\b|\bcamera.?ready\b/gi, "doc", 1.7],
  [/文献|引用|书单|阅读|\bliterature\b|\bcitation\b|\bbib\b|\bbook\b/gi, "book", 1.6],
  [/记忆|\bwiki\b|笔记|\bmemory\b|\bnotes\b|\brecall\b/gi, "bookmark", 1.8],
  [/收件箱|收件|分拣|\binbox\b|\btriage\b/gi, "inbox", 1.7],
  [/邮件|邮箱|\be-?mail\b|\bgmail\b|\boutlook\b/gi, "envelope", 1.8],
  [/日程|日历|\bcalendar\b|\bschedule\b|会议日程/gi, "calendar", 1.8],
  [/约会|约见|订座|咖啡|见面|闲聊|聊天跟进|\bmeetup\b|\bcoffee\b|\bdating\b|\breservation\b/gi, "coffee", 1.7],
  [/微信|聊天|消息回复|\bwechat\b|\bchat\b/gi, "chat", 1.6],
  [/求职|面试|简历|实习|\boffer\b|招聘|\bhr\b|\bcareer\b|\bjob\b|\binterview\b|\bresume\b|\bintern\b/gi, "briefcase", 1.8],
  [/人际|社交|交友|人脉|\bcontact\b|\bpeople\b|\bsocial\b/gi, "people", 1.5],
  [/小红书|\bxhs\b|自媒体|发帖|公众号|\blinkedin\b|\btwitter\b|运营|公告/gi, "megaphone", 1.8],
  [/新闻|资讯|\brss\b|\bfeeds?\b|经济学人|\bwsj\b|\bnewsletter\b|订阅状态|\barticle\b/gi, "newspaper", 1.8],
  [/出行|行程|机票|酒店|值机|旅行|\btravel\b|\btrip\b|\bflight\b|\bbooking\b|\binsurance\b|旅行险/gi, "plane", 1.7],
  [/地点|活动|报名|门票|买票|\bticket\b|\bevent\b|\bvenue\b/gi, "pin", 1.6],
  [/招生|\bphd\b|学习|讲解|教学|课程|\blearning\b|\bteaching\b|\bcourse\b|\bstudent\b/gi, "cap", 1.6],
  [/健身|训练计划|力量|\bfitness\b|\bworkout\b|\bgym\b|\bhevy\b/gi, "dumbbell", 1.8],
  [/饮食|餐厅|晚餐|午餐|早餐|菜单|\bfood\b|\bdining\b|\brestaurant\b|\bmenu\b|\bmeal\b|\bdiet\b/gi, "fork", 1.8],
  [/健康|医疗|心理|咨询|\bhealth\b|\bmedical\b|\bcounsel/gi, "heart", 1.7],
  [/睡眠|夜间|过夜|休眠|回收|\bsleep\b|\bnight\b|\bovernight\b|\bdream\b|\brecycle\b|\bidle\b/gi, "moon", 1.6],
  [/购物|淘宝|比价|京东|闲鱼|\bshopping\b|\bprice\b/gi, "cart", 1.8],
  [/声纹|录音|语音|转写|音频|\bspeaker\b|\bvoice\b|\baudio\b|\bdiariz|\bmic\b|\bvolume\b/gi, "mic", 1.7],
  [/截图|截屏|录屏|屏幕|回看|照片|摄影|相册|\bscreenshot\b|\bscreen\b|\brewind\b|\bphoto\b|\bcamera\b|\bvideo\b/gi, "camera", 1.7],
  [/个人事务|\bpersonal\b|家居|智能家居|公寓|宿舍|\bhouse\b/gi, "house", 1.6],
  [/建筑|\bbim\b|\bifc\b|\bbuilding\b|场地|地标/gi, "building", 1.9],

  // Compute / infra / swarm / software objects
  [/\d+卡|\bgpu\b|\bcuda\b|\bvllm\b|\bsglang\b|算力|显卡|芯片|推理服务|\bserve\b|\bserving\b|\ba100\b|\bh100\b|\bh800\b/gi, "chip", 1.8],
  [/热切|熔断|提速|加速|延迟|吞吐|并发|\bhot.?swap\b|\bfast\b|\blatency\b|\bperf\b|\bspeed\b|\bthrottl|\b429\b/gi, "bolt", 1.7],
  [/用量|负载|流量|额度|限额|承载|余量|配额|高可用|\bquota\b|\busage\b|\btraffic\b|\bload\b|\bbattery\b|电量|功耗|\bcapacity\b|\bha\b|\brate.?limit\b/gi, "gauge", 1.6],
  [/\bswarm\b|\bharness\b|\bagentix\b|多.?agent|集群|召唤|置顶|工作流/gi, "swarm", 1.6],
  [/迁移|迁离|同步|切流|搬离|搬上云|\bmigrat|\bsync\b|\bcutover\b|\bswitchover\b|off-cf/gi, "sync", 1.7],
  [/架构|重构|拆解|模块化|协议层|\barch\b|\barchitecture\b|\brefactor|\bmodular/gi, "modules", 1.6],
  [/调优|参数|阈值|排序|选择器|限流|\btuning\b|\bthreshold\b|\brank\b|\border\b|\bpicker\b/gi, "sliders", 1.6],
  [/连接|连接器|中继|转发|桥接|路由|\bwebhook\b|\brelay\b|\bbridge\b|\bconnector\b|\brouting\b|\blink\b/gi, "link", 1.6],
  [/磁盘|腾盘|硬盘|缓存|快照|\bdisk\b|\bcache\b|\bsnapshot\b|\bvolume\b/gi, "drive", 1.6],
  [/闪退|崩溃|紧急|急修|卡死|掉线|\bp0\b|\bcrash\b|\boutage\b|\bincident\b|\bhang\b|\bstuck\b/gi, "flame", 1.8],
  [/\bmac\b|\bmacos\b|\bmacbook\b|\bappkit\b|桌面|电脑|快捷键|\blaptop\b|\bdesktop\b|\bshortcut\b/gi, "laptop", 1.7],
  [/\bios\b|\biphone\b|\bipad\b|手机|客户端|\bapp\b/gi, "phone", 1.4],
  [/前端|界面|侧栏|输入框|气泡|滚动|布局|页面|交互|\breact\b|\bfrontend\b|\bsidebar\b|\blayout\b|\bcomposer\b|\bui\b/gi, "layout", 1.5],
  [/网页|浏览器|爬取|抓取|web壳|\bchrome\b|\bbrowser\b|\bscrape\b|\bcrawl\b|\bexpose\b/gi, "browser", 1.6],
  [/分支|合并|合入|仓库|开源|公开仓|\bpull.?request\b|\bgit\b|\bbranch\b|\bmerge\b|\boss\b|\brepo\b/gi, "branch", 1.5],
  [/终端|命令行|\bshell\b|\bbash\b|\bssh\b|\bcli\b|\bterminal\b|\bcwd\b/gi, "terminal", 1.6],
  [/数据库|存储|\bsqlite\b|\bd1\b|\br2\b|\bsql\b|\bdatabase\b|\bschema\b|\bstorage\b/gi, "database", 1.7],
  [/目录|网盘|\bdrive\b|挂载|收集文档|资产|\bcatalog\b|\bfolder\b|\bfiles?\b/gi, "folder", 1.6],
  [/归档|留存|下线|退役|冷备|\barchive\b|\bdeprecat|\bretire\b|\bsunset\b|\bbackup\b/gi, "archive", 1.6],
  [/表格|数据集|\bcsv\b|\bexcel\b|\bsheet\b|\btable\b|\bdataset\b|汇总表/gi, "table", 1.6],
  [/凭据|密钥|\btoken\b|密码|\bcookie\b|登录|账号|\boauth\b|\bkey\b|\bsecret\b|\bcredential|\bauth\b|\bappeal\b/gi, "key", 1.6],
  [/权限|加密|锁|隐私|合规|脱敏|\block\b|\bpermission\b|\bencrypt|\bprivacy\b|\bredact\b/gi, "lock", 1.6],
  [/插件|技能|\bskills?\b|\bplugins?\b|\bmcp\b|\bhooks?\b|\bextension\b|扩展/gi, "puzzle", 1.6],
  [/打包|构建|编译|容器镜像|\bdocker\b|\bbuild\b|\bbundle\b|\bpackage\b|\bsubmodule\b|\brpath\b/gi, "cube", 1.5],
  [/\bcloudflare\b|\bcf.?worker\b|\bdurable.?object\b|上云|云端|\bicloud\b|\bcloud\b/gi, "cloud", 1.5],
  [/代理|出口|节点|隧道|\bdns\b|\btls\b|\bproxy\b|\begress\b|\btunnel\b|\bsurge\b|\bnetwork\b|网络|\bhk\b|\bsg\b|\btw\b/gi, "globe", 1.6],
  [/部署|容器|沙盒|工作区|远程桌面|自托管|托管|宿主机|\bdeploy\b|\bworktree\b|\bsandbox\b|\bhosting\b|\bself.?host\b|\bsystemd\b|\bcaddy\b|\bserver\b/gi, "server", 1.5],
  [/模型接入|通道|端点|订阅槽位|\bprovider\b|\bendpoint\b|\bgateway\b|网关模型|api接入/gi, "plug", 1.6],
  [/\binfra\b|配置|环境配置|\bsettings?\b|\bconfig\b|\bdotfiles\b/gi, "cog", 1.5],
  [/维护|工具|适配|升级|修复工具|\bwrench\b|\bmaint|\btools?\b|\bcompat\b/gi, "wrench", 1.3],
  [/提醒|通知|推送|告警|\balert\b|\bnotify\b|\bnotification|\bbell\b/gi, "bell", 1.6],
  [/清单|进度|待办|\btodo\b|\bchecklist\b|\bprogress\b|\bthings\b/gi, "checklist", 1.6],
  [/定时|时区|时间戳|排程|\bcron\b|\btimer\b|\btimezone\b|\btimestamp\b/gi, "clock", 1.6],
  [/里程碑|冲刺|公开发布|立项|启动|达标|推进|\bmilestone\b|\bsprint\b|\blaunch\b|\bdeliver|\bkickoff\b/gi, "flag", 1.6],

  // AI / ML / Data / Research workflows
  [/agents\.md|\bprompt\b|提示词|规范|指南|规则|守则|\brubric\b|\bspec\b|\bguideline|\breadme\b/gi, "scroll", 1.6],
  [/物理|化学|生物|分子|蛋白|地震|海洋|大气|\bpde\b|\bcfd\b|仿真|\bphysics\b|\bchem|\bbio|\bprotein\b|\bcif\b|\bsimulat/gi, "atom", 1.7],
  [/深挖|考古|溯源|轨迹分析|白盒|\bforensic\b|\bdeep.?dive\b|\btrace\b|\barchaeolog/gi, "microscope", 1.6],
  [/盘点|图谱|路线|分类|拓扑|全貌|\blandscape\b|\broadmap\b|\btaxonomy\b|\bmapper\b|\binventory\b/gi, "map", 1.5],
  [/\bsft\b|\brl\b|后训练|蒸馏|训练|微调|\bposttrain|\bdistill|\brollout\b|\btraining\b|\bfinetune\b|\bcheckpoint\b/gi, "sparkle", 1.7],
  [/质检|质量|抽检|覆盖度|同质|\bqc\b|\bwhitebox\b|验收标准/gi, "clipboard", 1.6],
  [/清洗|门禁|去重|过滤|入库|去指纹|\bdedup|\bgate\b|\bmask|\bfilter\b|\bclean(?!up)\b/gi, "funnel", 1.5],
  [/合成|出题|备料|跑盘|管线|\bpipeline\b|\bsynth|\btrajectory\b|轨迹/gi, "layers", 1.5],
  [/采种|母包|数据源|采集|收割|\bseed|\bdatasource\b|\bsourcing\b/gi, "sprout", 1.6],
  [/基准|\bbenchmark\b|校验器|\bverifier\b|长程环境|环境构建/gi, "target", 1.6],
  [/思维链|\bcot\b|策略探索|构想|规划|机制设计|方案设计|\bideas?\b|\bplan\b|\bbrainstorm\b|\bstrategy\b|\bscout\b|探索/gi, "lightbulb", 1.5],
  [/实验(?!室)|消融|打分|评估|复盘|\bexperiment|\beval\b|\breward\b|\bablation\b|\bpilot\b|\bpostmortem\b/gi, "flask", 1.4],

  // Monitoring & cleanup
  [/值守|监控|巡检|守卫|看门狗|看守|盯控|\bwatch\b|\bmonitor\b|\bguard\b|监工/gi, "eye", 1.5],
  [/瘦身|清理|简化|死代码|精简|\bsimplif|\bslim\b|\bcleanup\b|\bprune\b/gi, "broom", 1.5],

  // Writing / Editing / Coding / Generic verbs (lower weight so domain objects win)
  [/编辑|修改|改写|润色|精修|\bcopy\b|\bedit|\bpolish\b|\brewrite\b/gi, "pencil", 1.1],
  [/撰写|文档|总结|周报|翻译|写作|\bsummary\b|\btranslate\b|\breport\b|\bbrief\b|\bdoc\b|\bessay\b/gi, "pen", 1.2],
  [/后端|协议|运行时|上下文|压缩|会话|回合|\bswarmd\b|\brunner\b|\bbackend\b|\bprotocol\b|\bruntime\b|\bswe\b|代码|\bcode\b/gi, "code", 1.1],
  [/探针|验证|实测|冒烟|验收|端到端|\bprobe\b|\bsmoke\b|\be2e\b|\bverify\b|\btest(?!flight)/gi, "tube", 1.1],
  [/调研|研究|选型|可行性|调查|分析|\bresearch\b|\bsurvey\b|\bstudy\b|\banalysis\b/gi, "magnifier", 1.1],
  [/审计|审查|体检|兼容|核查|核对|\breview\b|\baudit\b|\bcode.?health\b|\bcheck\b/gi, "codeSearch", 1.0],
  [/统筹|协调|管理|组织|负责人|把关|外务|\bcoordinat|\blead\b|\bmanage|\bliaison\b|\borchestr/gi, "compass", 1.1],
  [/修|排查|根因|报错|故障|排队|\bfix\b|\b(?:de)?bugs?\b|\berror\b|\brca\b|\btroubleshoot/gi, "bug", 1.0],
];

const GROUPS = {
  dev: [
    "bug", "flame", "plug", "laptop", "phone", "layout", "browser", "codeSearch", "tube", "code", "modules",
    "server", "sync", "bolt", "gauge", "palette", "rocket", "globe", "link", "cog", "sliders", "broom",
    "terminal", "branch", "database", "drive", "folder", "cloud", "cube", "puzzle", "lock", "key", "wrench", "chip",
  ],
  research: [
    "magnifier", "microscope", "sprout", "flask", "atom", "doc", "slides", "scroll", "award", "scale",
    "lightbulb", "map", "target", "building", "funnel", "clipboard", "shield", "sparkle", "chart", "pen",
    "layers", "table", "lineChart", "image", "book", "pencil", "cap",
  ],
  team: [
    "swarm", "compass", "bookmark", "eye", "inbox", "checklist", "flag", "clock", "bell", "archive", "asterisk",
  ],
  life: [
    "envelope", "calendar", "chat", "coffee", "coin", "receipt", "plane", "passport", "fork", "pin",
    "house", "people", "briefcase", "megaphone", "newspaper", "cart", "heart", "dumbbell", "mic", "camera", "moon",
  ],
};

// ---- SVG shapes to absolute M/L/C/Z ----
const K = 0.5522847498;
const f2 = (v) => +v.toFixed(3);
function circle(cx, cy, r) {
  const k = r * K;
  return `M${f2(cx + r)} ${f2(cy)}C${f2(cx + r)} ${f2(cy + k)} ${f2(cx + k)} ${f2(cy + r)} ${f2(cx)} ${f2(cy + r)}` +
    `C${f2(cx - k)} ${f2(cy + r)} ${f2(cx - r)} ${f2(cy + k)} ${f2(cx - r)} ${f2(cy)}` +
    `C${f2(cx - r)} ${f2(cy - k)} ${f2(cx - k)} ${f2(cy - r)} ${f2(cx)} ${f2(cy - r)}` +
    `C${f2(cx + k)} ${f2(cy - r)} ${f2(cx + r)} ${f2(cy - k)} ${f2(cx + r)} ${f2(cy)}Z`;
}
function rect(x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  return `M${x + r} ${y}H${x + w - r}A${r} ${r} 0 0 1 ${x + w} ${y + r}V${y + h - r}A${r} ${r} 0 0 1 ${x + w - r} ${y + h}` +
    `H${x + r}A${r} ${r} 0 0 1 ${x} ${y + h - r}V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}Z`;
}
// arc endpoint parameterization to cubic segments (SVG 1.1 F.6.5)
function arcToCubics(x1, y1, rx, ry, phi, fa, fs, x2, y2) {
  if (rx === 0 || ry === 0) return [[x1, y1, x2, y2, x2, y2]];
  const rad = phi * Math.PI / 180, cos = Math.cos(rad), sin = Math.sin(rad);
  const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
  const x1p = cos * dx + sin * dy, y1p = -sin * dx + cos * dy;
  rx = Math.abs(rx); ry = Math.abs(ry);
  const lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); }
  const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
  const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
  let co = Math.sqrt(Math.max(0, num / den)); if (fa === fs) co = -co;
  const cxp = co * rx * y1p / ry, cyp = -co * ry * x1p / rx;
  const cx = cos * cxp - sin * cyp + (x1 + x2) / 2, cy = sin * cxp + cos * cyp + (y1 + y2) / 2;
  const ang = (ux, uy, vx, vy) => { const a = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy); return a; };
  const t1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dt = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!fs && dt > 0) dt -= 2 * Math.PI; else if (fs && dt < 0) dt += 2 * Math.PI;
  const n = Math.max(1, Math.ceil(Math.abs(dt) / (Math.PI / 2))), d = dt / n, out = [];
  const pt = (t) => [cx + rx * Math.cos(t) * cos - ry * Math.sin(t) * sin, cy + rx * Math.cos(t) * sin + ry * Math.sin(t) * cos];
  const dpt = (t) => [-rx * Math.sin(t) * cos - ry * Math.cos(t) * sin, -rx * Math.sin(t) * sin + ry * Math.cos(t) * cos];
  const al = 4 / 3 * Math.tan(d / 4);
  for (let i = 0; i < n; i++) {
    const a = t1 + i * d, b = a + d, p0 = pt(a), p3 = pt(b), d0 = dpt(a), d3 = dpt(b);
    out.push([p0[0] + al * d0[0], p0[1] + al * d0[1], p3[0] - al * d3[0], p3[1] - al * d3[1], p3[0], p3[1]]);
  }
  return out;
}
function normalize(d) {
  const toks = d.match(/[a-zA-Z]|-?(?:\d*\.\d+|\d+\.?)(?:e[-+]?\d+)?/g);
  let i = 0, cmd = "", x = 0, y = 0, sx = 0, sy = 0, lcx = null, lcy = null, lqx = null, lqy = null;
  const out = [];
  const num = () => parseFloat(toks[i++]);
  const isNum = () => i < toks.length && !/^[a-zA-Z]$/.test(toks[i]);
  const flag = () => { // arc flags may be packed ("01")
    const t = toks[i];
    if (t.length > 1 && /^[01]/.test(t) && !t.includes(".")) { toks[i] = t.slice(1); return +t[0]; }
    i++; return +t;
  };
  while (i < toks.length) {
    if (/^[a-zA-Z]$/.test(toks[i])) cmd = toks[i++];
    const rel = cmd === cmd.toLowerCase() && cmd !== "z" && cmd !== "Z", C = cmd.toUpperCase();
    const ox = rel ? x : 0, oy = rel ? y : 0;
    let resetC = true, resetQ = true;
    if (C === "M") { x = ox + num(); y = oy + num(); sx = x; sy = y; out.push(`M${f2(x)} ${f2(y)}`); cmd = rel ? "l" : "L"; }
    else if (C === "L") { x = ox + num(); y = oy + num(); out.push(`L${f2(x)} ${f2(y)}`); }
    else if (C === "H") { x = ox + num(); out.push(`L${f2(x)} ${f2(y)}`); }
    else if (C === "V") { y = (rel ? y : 0) + num(); out.push(`L${f2(x)} ${f2(y)}`); }
    else if (C === "C") { const a = ox + num(), b = oy + num(), c = ox + num(), e = oy + num(); x = ox + num(); y = oy + num(); out.push(`C${f2(a)} ${f2(b)} ${f2(c)} ${f2(e)} ${f2(x)} ${f2(y)}`); lcx = c; lcy = e; resetC = false; }
    else if (C === "S") { const a = lcx == null ? x : 2 * x - lcx, b = lcy == null ? y : 2 * y - lcy; const c = ox + num(), e = oy + num(); x = ox + num(); y = oy + num(); out.push(`C${f2(a)} ${f2(b)} ${f2(c)} ${f2(e)} ${f2(x)} ${f2(y)}`); lcx = c; lcy = e; resetC = false; }
    else if (C === "Q" || C === "T") {
      let qx, qy;
      if (C === "Q") { qx = ox + num(); qy = oy + num(); } else { qx = lqx == null ? x : 2 * x - lqx; qy = lqy == null ? y : 2 * y - lqy; }
      const nx = ox + num(), ny = oy + num();
      out.push(`C${f2(x + 2 / 3 * (qx - x))} ${f2(y + 2 / 3 * (qy - y))} ${f2(nx + 2 / 3 * (qx - nx))} ${f2(ny + 2 / 3 * (qy - ny))} ${f2(nx)} ${f2(ny)}`);
      x = nx; y = ny; lqx = qx; lqy = qy; resetQ = false;
    }
    else if (C === "A") {
      const rx = num(), ry = num(), phi = num(), fa = flag(), fsw = flag(), nx = ox + num(), ny = oy + num();
      for (const c of arcToCubics(x, y, rx, ry, phi, fa, fsw, nx, ny)) out.push(`C${c.map(f2).join(" ")}`);
      x = nx; y = ny;
    }
    else if (C === "Z") { out.push("Z"); x = sx; y = sy; }
    else throw new Error("path command " + cmd);
    if (resetC) { lcx = lcy = null; }
    if (resetQ) { lqx = lqy = null; }
    if (C === "Z" && isNum()) continue;
  }
  return out.join("");
}
// Elements (<path d>, <circle>, <rect>, optionally in <g transform="rotate(a cx cy)">) to one path.
function toPath(svg) {
  const parts = [];
  const rotate = (d, a, cx, cy) => {
    const r = a * Math.PI / 180, c = Math.cos(r), s = Math.sin(r);
    return d.replace(/(-?\d*\.?\d+(?:e[-+]?\d+)?) (-?\d*\.?\d+(?:e[-+]?\d+)?)/g, (_, X, Y) => {
      const px = +X - cx, py = +Y - cy;
      return `${f2(cx + px * c - py * s)} ${f2(cy + px * s + py * c)}`;
    });
  };
  const re = /<g transform="rotate\(([-\d.]+) ([-\d.]+) ([-\d.]+)\)">([\s\S]*?)<\/g>|<path d="([^"]+)"\/>|<circle cx="([-\d.]+)" cy="([-\d.]+)" r="([-\d.]+)"\/>|<rect x="([-\d.]+)" y="([-\d.]+)" width="([-\d.]+)" height="([-\d.]+)" rx="([-\d.]+)"\/>/g;
  let m, seen = 0;
  while ((m = re.exec(svg))) {
    seen += m[0].length;
    if (m[4] != null) parts.push(rotate(toPath(m[4]), +m[1], +m[2], +m[3]));
    else if (m[5]) parts.push(normalize(m[5]));
    else if (m[6]) parts.push(circle(+m[6], +m[7], +m[8]));
    else parts.push(normalize(rect(+m[9], +m[10], +m[11], +m[12], +m[13])));
  }
  if (seen !== svg.length) throw new Error("unparsed glyph markup: " + svg);
  return parts.join("");
}

const order = Object.values(GROUPS).flat();
for (const n of Object.keys(G)) if (!order.includes(n)) throw new Error("glyph without a group: " + n);
for (const n of order) if (!G[n]) throw new Error("group names a missing glyph: " + n);
const glyphs = {};
for (const n of order) {
  glyphs[n] = { label: G[n][0], fill: toPath(G[n][1]), stroke: toPath(G[n][2]) };
}
// Convert \b at alternative boundaries to ASCII alphanumeric lookarounds so JS RegExp and Swift/ICU
// NSRegularExpression agree on mixed CJK+ASCII text like "GPU测试" and "做PPT" (ICU treats CJK as \w).
const asciiBounds = (src) => src
  .replace(/(^|\|)\\b/g, "$1(?<![a-z0-9])")
  .replace(/\\b($|\|)/g, "(?![a-z0-9])$1");

const data = {
  palette: PALETTE.map(([name, tint, fill, ink]) => ({ name, tint, fill, ink })),
  groups: GROUPS,
  glyphs,
  rules: RULES.map(([re, glyph, w = 1]) => [asciiBounds(re.source), glyph, w]),
};
for (const [src] of data.rules) {
  if (/\\b/.test(src)) throw new Error("unconverted \\b in rule: " + src);
}
for (const [, g] of data.rules) if (!glyphs[g]) throw new Error("rule names a missing glyph: " + g);
const covered = new Set(data.rules.map(([, g]) => g));
const uncovered = order.filter((g) => g !== "asterisk" && !covered.has(g));
if (uncovered.length) throw new Error("non-asterisk glyphs without rules: " + uncovered.join(", "));
const out = path.join(__dirname, "..", "Swarm", "Web", "badge-data.js");
fs.writeFileSync(out, `window.BADGE_DATA = ${JSON.stringify(data)};\n`);
console.log(`wrote ${out}: ${order.length} glyphs, ${data.rules.length} rules`);

// Hub stores each agent's glyph when it is created (from its id, name and brief) and checks `spawn`/`update`.
const hubDir = fs.existsSync(path.join(__dirname, "..", "..", "hub")) ? "hub" : "swarmd";
const ts = path.join(__dirname, "..", "..", hubDir, "src", "badges.ts");
const autoInks = PALETTE.slice(0, -1).map(([, , , ink]) => ink);
fs.writeFileSync(ts, `// Generated by app/scripts/badge_tables.js; do not edit.
/** The badge glyphs an agent can wear, in the picker's order. */
export const GLYPHS: readonly string[] = ${JSON.stringify(order)};
/** Badge colors by name: the ink tone, which is what the app stores. */
export const BADGE_COLORS: Readonly<Record<string, string>> = ${JSON.stringify(Object.fromEntries(PALETTE.map(([n, , , ink]) => [n, ink])))};
/** Automatic palette ink tones (every swatch except slate, which is kept for unknown ids). */
export const AUTO_COLORS: readonly string[] = ${JSON.stringify(autoInks)};
/** [pattern, glyph, weight]: see rankGlyphs / autoGlyph. */
const RULES: readonly [string, string, number][] = ${JSON.stringify(data.rules)};
const compiled = RULES.map(([re, glyph, w]) => [new RegExp(re, "gi"), glyph, w] as const);

/** Stable hash matching Badge.hash in Marks.swift and looks.ts. */
export function badgeHash(key: string): number {
  let h = 7;
  for (const ch of key) h = (Math.imul(h, 31) + (ch.codePointAt(0) ?? 0)) >>> 0;
  return h;
}

/** Deterministic fallback color for an agent id (excludes slate). */
export function autoColor(key: string): string {
  return AUTO_COLORS[badgeHash(key) % AUTO_COLORS.length] ?? "#45505E";
}

/** Ranked matching glyphs for an agent's id, name and brief: hits in id/name count 2x and in brief 1.2x,
 *  each capped at 2 matches per rule so one repeated token never drowns out the actual subject. */
export function rankGlyphs(id: string, name = "", brief = ""): { glyph: string; score: number }[] {
  const strong = \`\${id} \${name}\`;
  const ranked: { glyph: string; score: number }[] = [];
  for (const [re, glyph, w] of compiled) {
    const s = Math.min((strong.match(re) ?? []).length, 2);
    const b = Math.min((brief.match(re) ?? []).length, 2);
    const score = w * (2 * s + 1.2 * b);
    if (score > 0) ranked.push({ glyph, score });
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked;
}

/** The top glyph for an agent nobody picked one for, or "asterisk" when no rule matched. */
export function autoGlyph(id: string, name = "", brief = ""): string {
  return rankGlyphs(id, name, brief)[0]?.glyph ?? "asterisk";
}
`);
console.log(`wrote ${ts}`);
