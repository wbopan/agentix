# Use Agentix from a browser or phone

The hub serves a web client at the `Web` address that `./agentix up` prints. It lists your agents, opens their
conversations live, lets you send messages and stop turns, and shows the channels and the shared memory.

The address carries a sign-in token. The browser keeps it as a cookie and drops it from the address bar. A wrong or
missing token shows the sign-in page.

## Reach it from a phone

By default the hub listens only on `127.0.0.1`. To open it from a phone, let `up` publish it:

```bash
./agentix up --expose tailscale     # HTTPS on your tailnet; the phone runs Tailscale too
./agentix up --expose cloudflare    # a temporary public HTTPS address, no account needed
```

Either option prints the address and a QR code. Scan it with the phone's camera, then add the page to the home
screen to open it like an app. `./agentix down` takes the address away again.

`--expose tailscale` needs [Tailscale](https://tailscale.com/download) installed and signed in (`tailscale up`).
`--expose cloudflare` needs `cloudflared`. If either is missing, `up` tells you how to install it.

To listen on your local network instead, use `--host 0.0.0.0` and open `http://<this machine>:41100`.

> [!WARNING]
> Anyone with the address and its token can reach your agents, and through them your machine. Do not share either,
> and prefer Tailscale over a public tunnel. See [SECURITY.md](../SECURITY.md).

The Node hub uses gzip for JSON, HTML and other text responses from 1 KiB to 8 MiB when the client accepts it.
Larger responses stream without compression to bound memory use.
If you run a reverse proxy, preserve `Accept-Encoding`, `Content-Encoding` and `Vary`. Leave buffering and
compression off for the live event stream at `/v1/events`.

## Native app

There is also a native client for iPhone, iPad and Mac. See [Native app](native-app.md).
