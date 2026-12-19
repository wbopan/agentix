// Builds Swarm/Web/badge-data.js, the agent badges Agentix draws (Swift and the page alike).
// Run with node from app:  node scripts/badge_tables.js
// Every glyph is drawn here from scratch on a 24 grid (Agentix's own set, 2026-12-17, avatar-redesign):
// a badge is a tinted disc with a two-tone line glyph that says what the agent does (no face: the user
// tried two ink-dot eyes and took them out again the same day). Each glyph is a `fill` (the palette's
// mid tone) under a `stroke` (the dark ink, round caps and joins), both written out as absolute
// M/L/C/Z so Swift reads them without an SVG parser (`Badge` in Marks.swift).
// `rules` pick a glyph from an agent's id, name and brief when nobody picked one: hits in the id or
// name count twice, in the brief once, times the rule's weight; most hits wins, ties go to the earlier
// rule, nothing matched is the asterisk. Categories and keywords come from a scan of 1151 agents'
// tasks (avatar-redesign#6).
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
  // build and code
  terminal: ["终端 / 命令行", R(4, 5, 16, 14, 2.5), R(4, 5, 16, 14, 2.5) + P("M8 10l2.5 2-2.5 2M12.5 14.5h3.5")],
  code: ["后端 / 写代码", R(7, 8, 10, 8, 2.5), P("M9 7l-5 5 5 5M15 7l5 5-5 5M13.2 6l-2.4 12")],
  branch: ["分支 / 合并", C(7, 6, 2.2) + C(7, 18, 2.2) + C(17, 8, 2.2), C(7, 6, 2.2) + C(7, 18, 2.2) + C(17, 8, 2.2) + P("M7 8.2v7.6M17 10.2c0 4.2-10 2.2-10 5.6")],
  bug: ["修 bug", P("M8 10a4 4 0 0 1 8 0v4a4 4 0 0 1-8 0z"), P("M8 10a4 4 0 0 1 8 0v4a4 4 0 0 1-8 0zM12 10v8M8 12H4.5M16 12h3.5M8.5 16.5l-3 2M15.5 16.5l3 2M9 7.5L6.5 5M15 7.5L17.5 5")],
  cog: ["Infra / 配置", C(12, 12, 5.6), cogStroke],
  wrench: ["维护 / 工具", P("M14.5 4a5 5 0 0 0-4.6 6.9L4 16.8 7.2 20l5.9-5.9A5 5 0 0 0 20 9.5l-3 3-3-.5-.5-3 3-3a5 5 0 0 0-2-.5z"), P("M14.5 4a5 5 0 0 0-4.6 6.9L4 16.8 7.2 20l5.9-5.9A5 5 0 0 0 20 9.5l-3 3-3-.5-.5-3 3-3a5 5 0 0 0-2-.5z")],
  database: ["数据库 / 存储", P("M5 6.5c0 1.7 3.1 3 7 3s7-1.3 7-3-3.1-3-7-3-7 1.3-7 3z"), P("M5 6.5c0-1.7 3.1-3 7-3s7 1.3 7 3v11c0 1.7-3.1 3-7 3s-7-1.3-7-3zM5 6.5c0 1.7 3.1 3 7 3s7-1.3 7-3M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3")],
  cloud: ["云服务 / 部署", P("M7 18.5a4 4 0 0 1-.5-8 5.5 5.5 0 0 1 10.6-1.5A4.5 4.5 0 0 1 17.5 18.5z"), P("M7 18.5a4 4 0 0 1-.5-8 5.5 5.5 0 0 1 10.6-1.5A4.5 4.5 0 0 1 17.5 18.5z")],
  globe: ["网络 / 代理", C(12, 12, 8.5), C(12, 12, 8.5) + P("M3.5 12h17M12 3.5c-3.2 3.2-3.2 13.8 0 17M12 3.5c3.2 3.2 3.2 13.8 0 17")],
  plug: ["模型接入 / 额度", P("M6.5 7.5h11v3a5.5 5.5 0 0 1-11 0z"), P("M9 3.5v4M15 3.5v4M6.5 7.5h11v3a5.5 5.5 0 0 1-11 0zM12 16v4.5")],
  chip: ["算力 / GPU", R(6.5, 6.5, 11, 11, 2), R(6.5, 6.5, 11, 11, 2) + R(9.5, 9.5, 5, 5, 1) + P("M9.5 3.5v3M14.5 3.5v3M9.5 17.5v3M14.5 17.5v3M3.5 9.5h3M3.5 14.5h3M17.5 9.5h3M17.5 14.5h3")],
  cube: ["打包 / 构建", P("M12 3.5l8 4.5-8 4.5-8-4.5z"), P("M12 3.5l8 4.5v8l-8 4.5-8-4.5V8zM4 8l8 4.5 8-4.5M12 12.5v8")],
  rocket: ["发版 / 上线", P("M12 3c3 2 4.5 5 4.5 9l-1.5 4h-6l-1.5-4c0-4 1.5-7 4.5-9z"), P("M12 3c3 2 4.5 5 4.5 9l-1.5 4h-6l-1.5-4c0-4 1.5-7 4.5-9zM9 16l-2.5 1 .5-3.5M15 16l2.5 1-.5-3.5M12 18.5V21") + C(12, 10, 1.6)],
  phone: ["App 客户端", R(7, 3, 10, 18, 2.5), R(7, 3, 10, 18, 2.5) + P("M10.5 18h3")],
  layout: ["前端 / 界面", R(3.5, 4.5, 17, 4.5, 2), R(3.5, 4.5, 17, 15, 2) + P("M3.5 9h17M9.5 9v10.5")],
  browser: ["网页 / 爬取", R(3.5, 4.5, 17, 4, 2), R(3.5, 4.5, 17, 15, 2) + P("M3.5 8.5h17M7.5 12.5h9M7.5 15.5h6")],
  palette: ["视觉设计", P("M12 3.5a8.5 8.5 0 0 0 0 17c1.3 0 2-.8 2-1.8 0-1.2-1-1.7-1-2.8 0-1 .8-1.9 2-1.9h2.2a3.3 3.3 0 0 0 3.3-3.3C20.5 6.8 16.7 3.5 12 3.5z"), P("M12 3.5a8.5 8.5 0 0 0 0 17c1.3 0 2-.8 2-1.8 0-1.2-1-1.7-1-2.8 0-1 .8-1.9 2-1.9h2.2a3.3 3.3 0 0 0 3.3-3.3C20.5 6.8 16.7 3.5 12 3.5zM8 11.5h.01M10 7.5h.01M14.5 7.5h.01")],
  puzzle: ["插件 / 技能", P("M5 5h4.5a2 2 0 1 1 4 0H18v4.5a2 2 0 1 1 0 4V19h-4.5a2 2 0 1 0-4 0H5v-4.5a2 2 0 1 0 0-4z"), P("M5 5h4.5a2 2 0 1 1 4 0H18v4.5a2 2 0 1 1 0 4V19h-4.5a2 2 0 1 0-4 0H5v-4.5a2 2 0 1 0 0-4z")],
  lock: ["安全", R(5, 10.5, 14, 10, 2.5), R(5, 10.5, 14, 10, 2.5) + P("M8 10.5V8a4 4 0 0 1 8 0v2.5M12 14.5v2")],
  key: ["凭据 / 密钥", C(8, 15.5, 4), C(8, 15.5, 4) + P("M11 12.5l8-8M16.5 7l2.5 2.5M14 9.5l2 2")],
  // research
  doc: ["论文 / 文档", P("M6.5 3.5h7.5l4 4v13h-11.5z"), P("M6.5 3.5h7.5l4 4v13h-11.5zM14 3.5v4h4M9.5 12h5M9.5 15.5h5")],
  book: ["文献 / 阅读", P("M3.5 6c3-1 6-1 8.5 1v12c-2.5-2-5.5-2-8.5-1zM20.5 6c-3-1-6-1-8.5 1v12c2.5-2 5.5-2 8.5-1z"), P("M3.5 6c3-1 6-1 8.5 1v12c-2.5-2-5.5-2-8.5-1zM20.5 6c-3-1-6-1-8.5 1v12c2.5-2 5.5-2 8.5-1z")],
  flask: ["实验", P("M7.4 14.5h9.2l2.4 4c.6 1-.1 2-1.2 2H6.2c-1.1 0-1.8-1-1.2-2z"), P("M9.5 3.5h5M10.5 3.5V9L5 18.5c-.6 1 .1 2 1.2 2h11.6c1.1 0 1.8-1 1.2-2L13.5 9V3.5")],
  target: ["评测 / 基准", C(12, 12, 5.2), C(12, 12, 8.5) + C(12, 12, 5.2) + C(12, 12, 1.6)],
  sparkle: ["模型训练", P("M10 3.5c.6 4.3 2.2 5.9 6.5 6.5-4.3.6-5.9 2.2-6.5 6.5-.6-4.3-2.2-5.9-6.5-6.5 4.3-.6 5.9-2.2 6.5-6.5z"), P("M10 3.5c.6 4.3 2.2 5.9 6.5 6.5-4.3.6-5.9 2.2-6.5 6.5-.6-4.3-2.2-5.9-6.5-6.5 4.3-.6 5.9-2.2 6.5-6.5zM17.5 15v5M15 17.5h5")],
  layers: ["数据管线", P("M12 4l8.5 4.5L12 13 3.5 8.5z"), P("M12 4l8.5 4.5L12 13 3.5 8.5zM3.5 12.5L12 17l8.5-4.5M3.5 16.5L12 21l8.5-4.5")],
  table: ["表格 / 数据集", R(3.5, 5, 17, 5, 2), R(3.5, 5, 17, 14, 2) + P("M3.5 10h17M3.5 14.5h17M9.5 5v14")],
  lineChart: ["分析 / 曲线", P("M7.5 15l3.5-4 3 2.5 5-6V20H7.5z"), P("M4 4v16h16M7.5 15l3.5-4 3 2.5 5-6")],
  chart: ["图表 / 指标", R(4.5, 13, 3.5, 7, 1) + R(10.25, 8, 3.5, 12, 1) + R(16, 4.5, 3.5, 15.5, 1), R(4.5, 13, 3.5, 7, 1) + R(10.25, 8, 3.5, 12, 1) + R(16, 4.5, 3.5, 15.5, 1)],
  image: ["画图 / 图表", P("M3.5 16l5-5 4 4 3-3 5 5v1.5a1.5 1.5 0 0 1-1.5 1.5h-14A1.5 1.5 0 0 1 3.5 17.5z"), R(3.5, 5, 17, 14, 2) + P("M3.5 16l5-5 4 4 3-3 5 5") + C(15.5, 9, 1.4)],
  magnifier: ["调研", C(10.5, 10.5, 6), C(10.5, 10.5, 6) + P("M15 15l5 5")],
  pen: ["写作 / 文案", P("M12 21l-5-8 2-6h6l2 6z"), P("M12 21l-5-8 2-6h6l2 6zM12 21v-6.5M9 4h6") + C(12, 13, 1.4)],
  pencil: ["编辑 / 修改", P("M15.5 4.5l4 4L9 19l-5 1 1-5z"), P("M15.5 4.5l4 4L9 19l-5 1 1-5zM13.5 6.5l4 4")],
  cap: ["教学 / 招生", P("M2.5 9.5L12 5l9.5 4.5L12 14z"), P("M2.5 9.5L12 5l9.5 4.5L12 14zM6.5 11.5V16c3 2.5 8 2.5 11 0v-4.5M21.5 9.5v5")],
  // run the team
  compass: ["统筹 / 协调", P("M15.5 8.5l-2 5-5 2 2-5z"), C(12, 12, 8.5) + P("M15.5 8.5l-2 5-5 2 2-5z")],
  checklist: ["清单 / 进度", R(4, 4, 16, 16, 3), R(4, 4, 16, 16, 3) + P("M7.5 9l1.5 1.5 2.5-3M13.5 9h3M7.5 15l1.5 1.5 2.5-3M13.5 15h3")],
  eye: ["监控 / 巡检", P("M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z"), P("M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z") + C(12, 12, 2.6)],
  bell: ["提醒 / 通知", P("M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15z"), P("M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0")],
  bookmark: ["记忆 / 笔记", P("M7 3.5h10v17l-5-3.5-5 3.5z"), P("M7 3.5h10v17l-5-3.5-5 3.5z")],
  broom: ["清理 / 瘦身", P("M8 12h8l1.5 8.5h-11z"), P("M16.5 3.5L12 12M8 12h8l1.5 8.5h-11zM10.5 16v4.5M13.5 16v4.5")],
  // daily life
  envelope: ["邮件", R(3.5, 6, 17, 12, 2), R(3.5, 6, 17, 12, 2) + P("M4.5 7.5l7.5 5.5 7.5-5.5")],
  chat: ["聊天 / 消息", P("M5 5h14a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 19 17h-8l-4.5 3.5V17H5a1.5 1.5 0 0 1-1.5-1.5v-9A1.5 1.5 0 0 1 5 5z"), P("M5 5h14a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 19 17h-8l-4.5 3.5V17H5a1.5 1.5 0 0 1-1.5-1.5v-9A1.5 1.5 0 0 1 5 5z")],
  people: ["社交 / 人际", C(9, 8, 3) + P("M3.5 19.5c0-3.5 2.5-5.5 5.5-5.5s5.5 2 5.5 5.5z"), C(9, 8, 3) + P("M3.5 19.5c0-3.5 2.5-5.5 5.5-5.5s5.5 2 5.5 5.5zM16.5 11.5a2.5 2.5 0 1 0 0-5M17 14.2c2.2.3 3.5 2 3.5 4.8")],
  megaphone: ["自媒体 / 发帖", P("M4 10v4a1 1 0 0 0 1 1h2l8 4.5v-15L7 9H5a1 1 0 0 0-1 1z"), P("M4 10v4a1 1 0 0 0 1 1h2l8 4.5v-15L7 9H5a1 1 0 0 0-1 1zM7 15l1 4.5h2.5L10 15.5M18 9.5a3.5 3.5 0 0 1 0 5")],
  calendar: ["日程", R(4, 10, 16, 10, 2), R(4, 5.5, 16, 14.5, 2.5) + P("M4 10h16M8.5 3.5v4M15.5 3.5v4")],
  coin: ["财务 / 账单", C(12, 12, 8.5), C(12, 12, 8.5) + P("M14.6 9.3c-.5-1-1.5-1.6-2.6-1.6-1.5 0-2.5.8-2.5 2s1 1.7 2.5 2 2.7.8 2.7 2.1-1.2 2-2.7 2c-1.2 0-2.2-.6-2.7-1.6M12 6v1.6M12 16.4V18")],
  cart: ["购物 / 比价", P("M7.2 7.5h12.8l-2 8H8.7z"), P("M3.5 4.5H6l2 11h10l2-8H7") + C(9.5, 19, 1.5) + C(16.5, 19, 1.5)],
  plane: ["出行", P("M21 13.5l-7.5-2.5V5.5a1.5 1.5 0 0 0-3 0V11L3 13.5v2l7.5-1.5v4l-2 1.5v1l3.5-.8 3.5.8v-1l-2-1.5v-4l7.5 1.5z"), P("M21 13.5l-7.5-2.5V5.5a1.5 1.5 0 0 0-3 0V11L3 13.5v2l7.5-1.5v4l-2 1.5v1l3.5-.8 3.5.8v-1l-2-1.5v-4l7.5 1.5z")],
  house: ["个人事务", P("M6 9.5L12 4.5l6 5V20H6z"), P("M4 11l8-7 8 7M6 9.5V20h12V9.5M10 20v-5h4v5")],
  heart: ["健康 / 关系", P("M12 20s-8-4.8-8-10.5A4.5 4.5 0 0 1 12 7a4.5 4.5 0 0 1 8 2.5C20 15.2 12 20 12 20z"), P("M12 20s-8-4.8-8-10.5A4.5 4.5 0 0 1 12 7a4.5 4.5 0 0 1 8 2.5C20 15.2 12 20 12 20z")],
  dumbbell: ["健身", R(5.5, 7.5, 3, 9, 1) + R(15.5, 7.5, 3, 9, 1), R(5.5, 7.5, 3, 9, 1) + R(15.5, 7.5, 3, 9, 1) + P("M3.5 10v4M20.5 10v4M8.5 12h7")],
  fork: ["饮食", P("M13.5 11c0-3.5 1-6.5 3-7.5V11z"), P("M7 3.5v6a2 2 0 0 0 4 0v-6M9 3.5v17M16.5 20.5v-17c-2 1-3 4-3 7.5h3")],
  mic: ["录音 / 语音", R(9, 3.5, 6, 11, 3), R(9, 3.5, 6, 11, 3) + P("M6 11.5a6 6 0 0 0 12 0M12 17.5v3M9 20.5h6")],
  pin: ["地点 / 活动", P("M12 21s-6.5-6-6.5-11a6.5 6.5 0 0 1 13 0c0 5-6.5 11-6.5 11z"), P("M12 21s-6.5-6-6.5-11a6.5 6.5 0 0 1 13 0c0 5-6.5 11-6.5 11z") + C(12, 10, 2.3)],
  asterisk: ["通用 / 未分类", C(12, 12, 3.4), P("M12 4.5v15M5.5 8.25l13 7.5M5.5 15.75l13-7.5")],
  codeSearch: ["审查 / 审计", C(10.5, 10.5, 6.5), C(10.5, 10.5, 6.5) + P("M15.3 15.3l5 5M9 8.5l-2 2 2 2M12 8.5l2 2-2 2")],
  clipboard: ["数据质检", R(5, 4.5, 14, 16.5, 2.5), R(5, 4.5, 14, 16.5, 2.5) + R(9, 3, 6, 3.5, 1.2) + P("M8.5 12l2 2 4-4M8.5 17h7")],
  tube: ["测试 / 验证", C(12, 12, 8.5), C(12, 12, 8.5) + P("M8 12.3l2.8 2.8 5.2-5.6")],
  server: ["部署 / 运维", R(4, 4, 16, 7, 2), R(4, 4, 16, 7, 2) + R(4, 13, 16, 7, 2) + P("M7.5 7.5h.01M7.5 16.5h.01M11 7.5h5.5M11 16.5h5.5")],
  sprout: ["采种 / 数据源", P("M12 12.5c0-4-3-6.5-7.5-6.5 0 4 3 6.5 7.5 6.5zM12 10.5c0-3.5 2.5-6 6.5-6 0 3.5-2.5 6-6.5 6z"), P("M12 20.5v-8M12 12.5c0-4-3-6.5-7.5-6.5 0 4 3 6.5 7.5 6.5zM12 10.5c0-3.5 2.5-6 6.5-6 0 3.5-2.5 6-6.5 6zM7 20.5h10")],
  funnel: ["清洗 / 过滤", P("M4 5h16l-6 7.5V19l-4 1.5v-8z"), P("M4 5h16l-6 7.5V19l-4 1.5v-8z")],
  building: ["建筑 / 环境", P("M12 9h7v11.5h-7z"), P("M5 20.5V6l7-2.5v17M12 9h7v11.5M3.5 20.5h17M8 9h.01M8 12.5h.01M8 16h.01M15.5 12.5h.01M15.5 16h.01")],
  shield: ["安全研究", P("M12 3.5l7.5 3v5.5c0 4.5-3.2 7.6-7.5 9-4.3-1.4-7.5-4.5-7.5-9V6.5z"), P("M12 3.5l7.5 3v5.5c0 4.5-3.2 7.6-7.5 9-4.3-1.4-7.5-4.5-7.5-9V6.5zM8.8 12.2l2.2 2.2 4.2-4.4")],
};

// Category -> glyph from the task scan (avatar-redesign#6). Hits in id or name count twice, in the brief once;
// the most hits wins, ties go to the earlier line. Nothing matched: the neutral asterisk.
const RULES = [
  [/release|发版|beta|正式版|testflight|promote|oss|开源|快照|发布|公开/gi, "rocket"],
  [/安全|红队|攻防|guardrail|red.?team|security|jailbreak|hijack|inject|注入|hack/gi, "shield"],
  [/画图|图表|重绘|可视化|主图|figure|figs?\b|plot/gi, "chart"],
  [/设计|交互稿|原型|配色|视觉|头像|排版|图标|design|prototype|mockup|avatar|icon/gi, "palette"],
  [/审稿|盲审|rebuttal|论文|paper|稿件|arxiv/gi, "doc"],
  [/记忆|wiki|笔记|memory|notes|recall/gi, "bookmark"],
  [/值守|监控|巡检|守卫|看门狗|watch|monitor|guard|监工/gi, "eye", 2],
  [/邮件|邮箱|收件箱|inbox|e-?mail|outlook/gi, "envelope"],
  [/日程|日历|calendar/gi, "calendar"],
  [/微信|聊天|约会|wechat|dating/gi, "chat"],
  [/财务|账单|预算|支付|续费|充值|报销|扣款|省钱|花费|开销|finance|billing|payment|invoice|budget|money|topup/gi, "coin"],
  [/出行|行程|机票|酒店|值机|签证|travel|trip|flight|visa|booking/gi, "plane"],
  [/报名|活动|workshop|event/gi, "pin"],
  [/招生|phd|学习|讲解|教学|learning|teaching/gi, "cap"],
  [/书单|book/gi, "book"],
  [/健身|fitness/gi, "dumbbell"],
  [/饮食|餐厅|food|dining|restaurant/gi, "fork"],
  [/健康|health/gi, "heart"],
  [/小红书|xhs|自媒体|发帖|linkedin/gi, "megaphone"],
  [/购物|淘宝|比价|shopping/gi, "cart"],
  [/声纹|录音|speaker|voice/gi, "mic"],
  [/个人事务|personal|设备|电池|device/gi, "house"],
  [/sft|\brl\b|后训练|蒸馏|训练|微调|posttrain|distill|rollout|training|finetune/gi, "sparkle"],
  [/质检|质量|抽检|白盒|覆盖度|同质|\bqc\b|rubric|whitebox/gi, "clipboard", 2],
  [/管线|清洗|门禁|去重|过滤|入库|pipeline|dedup|gate|redact|mask/gi, "funnel"],
  [/合成|生成|出题|备料|跑盘|scale|synth/gi, "layers"],
  [/cloudflare|worker|durable|\br2\b|\bd1\b/gi, "cloud"],
  [/采种|母包|数据源|采集|收割|seed|scout|discover|datasource|sourcing|下载/gi, "sprout"],
  [/建筑|bim|ifc|building|场地/gi, "building"],
  [/基准|benchmark|校验器|verifier|长程环境|环境构建/gi, "target"],
  [/实验|评测|消融|打分|评估|轨迹|复盘|experiment|eval|judge|reward|ablation|pilot|postmortem/gi, "flask"],
  [/探针|验证|实测|冒烟|验收|probe|smoke|e2e|verify|\btest/gi, "tube", 2],
  [/审计|审查|体检|兼容|review|audit|code.?health|refactor|核查/gi, "codeSearch", 2],
  [/瘦身|清理|简化|死代码|simplif|slim|cleanup/gi, "broom"],
  [/调研|研究|深挖|考古|选型|可行性|research|survey|study|analysis/gi, "magnifier", 1.5],
  [/代理|出口|节点|隧道|dns|tls|proxy|egress|tunnel|surge|network|网络/gi, "globe"],
  [/部署|迁移|上云|容器|沙盒|工作区|远程桌面|磁盘|保活|搬离|deploy|worktree|sandbox|migrat|hosting|托管|后端运行/gi, "server"],
  [/模型|引擎|通道|账号|登录|额度|限额|订阅|token|provider|harness|quota|\bapi\b|gemini|deepseek|chatgpt|端点|endpoint/gi, "plug"],
  [/插件|mcp|gateway|网关|plugin|infra/gi, "cog"],
  [/composer|侧栏|输入框|页面|交互|滚动|气泡|通知|排序|预览|ios|swift|ipad|iphone|\bui\b|sidebar|前端|frontend|\bapp\b/gi, "phone"],
  [/后端|协议|运行时|权限|提示词|上下文|压缩|技能|会话|回合|swarmd|runner|prompt|skill|hook|backend|protocol|runtime|swe/gi, "code"],
  [/修|排查|根因|报错|卡死|掉线|故障|fix|bug|error|rca|troubleshoot/gi, "bug", 2],
  [/撰写|文档|总结|周报|翻译|精修|写作|summary|translate|report|brief|\bdoc\b/gi, "pen"],
  [/统筹|协调|管理|组织|负责人|把关|coordinat|lead|manage|liaison|orchestr/gi, "compass", 2],
];

const GROUPS = {"dev": ["bug", "plug", "phone", "codeSearch", "tube", "code", "server", "palette", "rocket", "globe", "cog", "broom", "terminal", "branch", "database", "cloud", "cube", "layout", "browser", "puzzle", "lock", "key", "wrench", "chip"], "research": ["magnifier", "sprout", "flask", "doc", "target", "building", "funnel", "clipboard", "shield", "sparkle", "chart", "pen", "layers", "table", "lineChart", "image", "book", "pencil", "cap"], "team": ["compass", "bookmark", "eye", "checklist", "bell", "asterisk"], "life": ["envelope", "calendar", "chat", "coin", "plane", "fork", "pin", "house", "people", "megaphone", "cart", "heart", "dumbbell", "mic"]};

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
const data = {
  palette: PALETTE.map(([name, tint, fill, ink]) => ({ name, tint, fill, ink })),
  groups: GROUPS,
  glyphs,
  rules: RULES.map(([re, glyph, w = 1]) => [re.source, glyph, w]),
};
for (const [, g] of data.rules) if (!glyphs[g]) throw new Error("rule names a missing glyph: " + g);
const out = path.join(__dirname, "..", "Swarm", "Web", "badge-data.js");
fs.writeFileSync(out, `window.BADGE_DATA = ${JSON.stringify(data)};\n`);
console.log(`wrote ${out}: ${order.length} glyphs, ${data.rules.length} rules`);

// swarmd stores each agent's glyph when it is created (from its id, name and brief) and checks `update`.
const hubDir = fs.existsSync(path.join(__dirname, "..", "..", "hub")) ? "hub" : "swarmd";
const ts = path.join(__dirname, "..", "..", hubDir, "src", "badges.ts");
fs.writeFileSync(ts, `// Generated by app/scripts/badge_tables.js; do not edit.
/** The badge glyphs an agent can wear, in the picker's order. */
export const GLYPHS: readonly string[] = ${JSON.stringify(order)};
/** Badge colors by name: the ink tone, which is what the app stores. */
export const BADGE_COLORS: Readonly<Record<string, string>> = ${JSON.stringify(Object.fromEntries(PALETTE.map(([n, , , ink]) => [n, ink])))};
/** [pattern, glyph, weight]: see autoGlyph. */
const RULES: readonly [string, string, number][] = ${JSON.stringify(data.rules)};
const compiled = RULES.map(([re, glyph, w]) => [new RegExp(re, "gi"), glyph, w] as const);

/** The glyph for an agent nobody picked one for: hits in its id or name count twice, in its brief once,
 *  times the rule's weight; the most hits wins, ties go to the earlier rule, none is the asterisk. */
export function autoGlyph(id: string, name = "", brief = ""): string {
  const strong = \`\${id} \${name}\`;
  let best = "asterisk", score = 0;
  for (const [re, glyph, w] of compiled) {
    const n = w * (2 * (strong.match(re) ?? []).length + (brief.match(re) ?? []).length);
    if (n > score) { score = n; best = glyph; }
  }
  return best;
}
`);
console.log(`wrote ${ts}`);
