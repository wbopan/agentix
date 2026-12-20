"""Exercise the real Python host with its original completion protocol."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "runner"))
import agyhost


class LegacyHost(agyhost.Host):
    def _to_client(self, data):
        msg = json.loads(data)
        if "agyhost" in msg:
            msg["agyhost"].pop("inherited_prompt_done", None)
            data = (json.dumps(msg) + "\n").encode()
        if msg.get("agyhost_event") == "prompt_done" and msg["sessionId"] in self._active_prompts():
            return
        super()._to_client(data)


agyhost.Host = LegacyHost
agyhost.main()
