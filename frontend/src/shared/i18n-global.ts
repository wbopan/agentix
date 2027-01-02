// app/Swarm/Web/i18n.js: the translations and the page's language, loaded by every page before its other scripts.
import { catalogs } from "../locales";
import { setLang } from "./i18n";

window.AgentixI18n = { catalogs, lang: "en" };
setLang();
