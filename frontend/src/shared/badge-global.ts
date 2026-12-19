// Exposes the shared badge renderer as `window.Badge` for static HTML pages (index/channels/web).
import { Badge } from "./badge";

(window as any).Badge = Badge;
