// Entry of dist/agyhost.mjs: the detached engine host (acp/host.ts).
import { hostMain } from "./acp/host";
import { sandboxPrefix } from "./sandbox/prefix";

void hostMain(process.argv.slice(2), sandboxPrefix);
