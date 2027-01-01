# NexV Panel

A complete Xray-core management panel: a modern web UI, per-client traffic and
quota accounting, subscription links, and a `nexv` management menu on the
server. No database server and no build step — Node.js and a JSON store.

## Install

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/git-nexv/nexv-panel/main/install.sh)
```

The installer sets up Node.js 20, Xray-core, the panel itself and a systemd
service, then prints the panel URL, username and password. Supported on Ubuntu,
Debian, CentOS, Rocky and AlmaLinux.

To install a branch other than `main`:

```bash
NEXV_BRANCH=my-branch bash <(curl -fsSL https://raw.githubusercontent.com/git-nexv/nexv-panel/my-branch/install.sh)
```

### Unattended install

With no terminal to ask on — piped into `bash`, run from cloud-init or a CI
job — the installer asks nothing and takes its answers from the environment:

```bash
curl -fsSL https://raw.githubusercontent.com/git-nexv/nexv-panel/main/install.sh \
  | NEXV_PORT=2087 NEXV_USER=admin NEXV_PASS='your-password' NEXV_DOMAIN=panel.example.com bash
```

Anything you leave out gets a sensible default, and the password is generated
when you do not set one. `NEXV_NONINTERACTIVE=1` forces this mode even on a
terminal.

## The secret web path

On first boot the panel generates a random path, for example
`http://your-server:2087/kZ8fQ2r1xVaP/`. Requests outside it get a plain 404, so
a port scan cannot tell the panel is there. If you lose the path:

```bash
nexv url
```

## Management menu

Run `nexv` on the server for the full menu:

```
  ┌──────────────────────────────────────────┐
  │  NexV Panel Management Script            │
  │   0. Exit                                │
  ├──────────────────────────────────────────┤
  │   1. Update panel                        │
  │   2. Uninstall                           │
  ├──────────────────────────────────────────┤
  │   3. Reset admin password                │
  │   4. Reset admin username                │
  │   5. Reset web base path                 │
  │   6. Change panel port                   │
  │   7. Show current settings               │
  │   8. Show panel URL                      │
  └──────────────────────────────────────────┘
```

Every entry is also a direct command:

| Command | What it does |
| --- | --- |
| `nexv status` | panel and Xray service status |
| `nexv start` / `stop` / `restart` | control the panel service |
| `nexv logs [n]` | follow the panel log |
| `nexv xray-logs [n]` | follow the Xray log |
| `nexv update` | update from the repository |
| `nexv url` | print the full panel URL |
| `nexv path <p\|random\|none>` | change the secret web path |
| `nexv port <number>` | change the panel port |
| `nexv settings` | print the current settings |
| `nexv backup [file]` / `restore <file>` | back up or restore the data file |
| `nexv cert <domain>` | issue a certificate and turn on HTTPS |
| `nexv reset-password [pw]` | reset the admin password |
| `nexv reset-username <name>` | change the admin username |
| `nexv firewall` | firewall menu: install, enable, open or close ports |
| `nexv bbr` | enable BBR congestion control |
| `nexv geo` | update geoip.dat and geosite.dat |
| `nexv doctor` | diagnose why the panel is not answering |
| `nexv xray-fix` | explain why Xray will not start, and start it |
| `nexv cert-fix` | make the certificate readable by the Xray user |
| `nexv fix [port]` | move the panel to a reachable port and verify it |
| `nexv uninstall` | remove the panel |

## Interface

The panel is built on one translucent material — a blurred, saturated pane with
a bright top edge — shared by the top bar, cards, dialogs and menus.

The header floats as its own pill rather than spanning the window, and shows an
**Update** chip when a newer panel has been published — it names the version and
hands you the command to run.

Navigation is the dock, on every screen — there is no sidebar or hamburger. On
a wide screen all eight pages sit in the bar at once; on a phone it carries
Dashboard, Inbounds, Clients and Account, with a round **More** key of exactly
the same height beside it that opens the same bar stood on end. A capsule marks
the current item; pressing lifts it into a wider glass lens that trails the
finger, stretches along the direction of travel with its speed, and lands with
a jelly bounce — the dock the owner already ships on their own site, ported
across.

Page changes, table rows, dialogs, menus and toasts all animate on a spring, and
everything collapses to an instant change under `prefers-reduced-motion`.

## Language

English and Persian, switched from the key in the header, from Settings, or
from the sign-in page before you are even signed in. Persian lays the panel
out right to left. The choice is kept in the browser and saved to the panel,
so a new device starts in the language the panel is run in. A string with no
translation falls back to English rather than to nothing, so an untranslated
corner still reads - `web/i18n.js` is one table and a line fixes one.
(The sign-in page's own words, and the engine behind `t()`, live in the much
smaller `web/i18n-core.js`, so that page does not load the whole dictionary
just to translate eight labels.)

## Panel sections

- **Dashboard** — CPU, memory, disk, live network speed, Xray state, totals.
- **Inbounds** — a tabbed editor (Basics, Protocol, Stream, Security, Sniffing)
  covering transport options, TLS and REALITY, certificates and sniffing.
- **Clients** — accounts per inbound, with quota, expiry, QR codes and links.
  A client can be sold with its clock unwound: the days begin the first time
  the config carries traffic, so somebody who buys on Monday and installs on
  Friday has not lost four days of the month they paid for. The copy key hands
  over the subscription link, which keeps working when the config behind it
  changes. There is also a live count of who is active, disabled, expired or
  out of quota, a search box, and one menu that clears out everyone a quota or
  a date has finished.
  A client's concurrent IP limit is enforced: over it, the client is cut off
  until the extra addresses go quiet, and the Clients page says so. Each client
  also has a "what is it doing" view: where its connections went, grouped into
  kinds (video, social, messaging, games, downloads, ads…), kept for a week and
  across restarts. Those are connection counts, not bytes — Xray's access log
  records which host a connection went to and never how much passed through it,
  so no per-site traffic figure exists to show.
- **Outbounds** — where traffic leaves: direct, blocked, or another server.
  - **Chain to another server**: paste a config link the far server hands its
    clients (vless/vmess/trojan/ss, or an outbound as JSON) and every field is
    read from it, including the REALITY public key and short id.
  - **Test**: the panel starts a throwaway Xray carrying only that outbound and
    fetches one URL through it, so the number you get is a real round trip
    through the chain — not a ping to an address that answers either way.
- **Routing** — ordered rules that pick an outbound per domain, IP, port or user.
  Rules pick their inbounds from a list of the ones you have, rather than asking
  you to retype a generated tag.
- **Bot** — a Telegram bot that sells subscriptions. A buyer picks a plan, pays
  by card, by crypto, or through an online gateway, and sends a photo of the
  receipt; the config is handed over **the moment the receipt arrives**, so
  nobody waits on the admin being awake.
  - **Online gateway**: the one method that needs nobody at all. You import the
    gateway's own OpenAPI description and the panel works out from the file
    where to send a payment, how to sign the request and what every field is
    called — so a different provider is a different file, not a different
    release of this panel. What it read is shown on the Payment tab and every
    field name can be corrected by hand. An order is only ever delivered on the
    gateway's own `verify` saying paid, for the order we billed and the amount
    we billed; the buyer's word is not evidence. Three things can settle a
    payment and all three go through that same check: the buyer pressing "I
    have paid", a signed webhook, and a sweep every few minutes that catches
    whoever paid and then closed Telegram.
  The admin gets the receipt with the buyer's username and numeric id and two
  keys: approve, or reject. Rejecting cuts the config off and renames it, in the
  buyer's own app, to say the payment was not approved — so a reversed sale is
  not a mystery to support. "Send me a test order" sends that same message with
  made-up figures, which is the one way to find out the bot can reach you before
  a real sale depends on it.
- **Admins** — panels you have sold. Each reseller signs in at an address of
  their own, makes their own account the first time they open it, and sees
  three pages: their dashboard, their clients, their bot. Nothing about the
  server it runs on, and not which sites anybody visited — that stays with the
  leader. They spend a balance you credit, priced per gigabyte, and cannot
  create a client they cannot afford. Top them up with a code (tied to one
  panel, or loose as a gift) or by hand, and every movement is on a ledger both
  of you can read.
- **Settings** — six tabs: general (domain, ports, secret path), config names,
  TLS files, backup and restore, the account, and the event log.
  - **Config names** is a template for what each config calls itself in the
    client app, for example `{{inbound}} | {{client}} - {{usage}} - {{days}}`.
    Anything outside the braces is kept verbatim; the pieces on offer are
    inbound, client, usage, used, quota, left, days, expiry, protocol, port,
    host and panel, and the page previews the result against a real client.

## Protocols

**Inbounds:** VLESS, VMess, Trojan, Shadowsocks, SOCKS5, HTTP, Dokodemo-door,
WireGuard.

**Outbounds:** Freedom, Blackhole, DNS, VLESS, VMess, Trojan, Shadowsocks,
SOCKS5, HTTP, WireGuard.

**Transports:** TCP, WebSocket, gRPC, HTTPUpgrade, XHTTP, mKCP — with TLS or
REALITY where the protocol supports it.

Share links are generated for VLESS, VMess, Trojan, Shadowsocks and SOCKS5.

Fields that need a generated value - REALITY key pairs and short IDs,
Shadowsocks keys sized to the cipher, WireGuard keys, client UUIDs and
passwords - have a Generate button beside them. Nothing is filled in silently:
an empty field stays empty, and saving without one is an error that names the
field.

TLS exposes SNI, cipher suites, min and max version, uTLS fingerprint, ALPN,
curve preferences, reject-unknown-SNI, OCSP stapling, usage, one-time loading,
a master key log, and a certificate given either as file paths or pasted
inline. XHTTP exposes mode, max upload size, max buffered upload, minimum
upload interval and the server header limit. Sniffing exposes its targets plus
metadata-only and route-only. ECH, pinned peer certificates and XMUX are not
implemented.

## HTTPS

The panel serves itself over TLS as soon as it has a certificate. On a domain,
one command does everything — request the certificate, install unattended
renewal, write the paths into the settings and restart the panel:

```bash
nexv cert panel.example.com
```

Point the domain's DNS at the server first, and leave port 80 free while the
command runs. Afterwards `nexv url` prints an `https://` address.

If the panel is on port 80, `nexv cert` warns rather than moving it: a TLS
listener there is unreachable either way, since plain HTTP hits a socket that
only speaks TLS. Pick a port yourself with `nexv port <number>`.

To use a certificate you already have, set **Panel TLS certificate** and
**Panel TLS private key** under Settings and run `nexv restart`. Leaving them
empty reuses the certificate configured for Xray inbounds. If the files cannot
be read the panel logs a warning and stays on HTTP rather than refusing to
start, so a wrong path never locks you out.

## Telegram Mini App

Bot > **Mini app** puts the shop inside Telegram as a page. Switched on, it is
the bot's menu button and the first button on the start menu: people see their
configs and usage, copy their subscription link and pick a plan, and a tap on
buy carries on in the chat with the bot's own payment screens (so the card,
crypto and gateway flows, the name question and the channel gate are the ones
you already set up). It needs a domain with a certificate, because Telegram
only opens https pages.

It is served at `/miniapp` on the subscription port, beside the subscription
pages and never behind the panel's secret path. Who is asking is Telegram's
signed launch data, checked against the bot's token on every call; a person can
only ever see and act on their own configs. The look is the panel's own: every
skin, light or dark (or "follow Telegram"), and the glass level, chosen on that
tab with a live preview.

## Moving subscriptions

A normal restore keeps the destination subscription domain, port and path
when its domain is configured. Exact references to the source domain in
inbound addresses, TLS SNI, Host and external proxy destinations follow it.
Use `nexv restore backup.json --all` to take the backup address instead.

For a backup already restored, open Settings → General. Set Panel domain to
the new hostname and Previous domain to the old hostname. Check the TLS
certificate, subscription port and path before saving. Existing subscription
IDs stay the same. Keep a redirect for clients storing the old URL.

## SSH access

The panel and node agent 1.2.0 no longer manage SSH passwords, users or
ports. Existing logins and host settings are left untouched. Previously stored
credentials remain in the local database for recovery but are not displayed
or sent to Telegram. Earlier scheduled settings are ignored. Update older
agents to remove their SSH action. Panel account passwords are independent.

## Servers (nodes)

Other servers can be used as exits without installing the panel on them.
The **Servers** page > **Add server** offers two ways:

- **Automatic (SSH):** enter the server's address, SSH port, user and
  password. The panel logs in once, installs the node and connects it. The
  password is used for that one install and is never saved.
- **With a code:** run this on the new server as root, then paste the code it
  prints at the end:

  ```bash
  bash <(curl -fsSL https://raw.githubusercontent.com/git-nexv/nexv-panel/main/scripts/node-install.sh)
  ```

A node runs Xray as its own service (`nexv-node-xray`, so an Xray already on
the server is left alone) and a small agent (`nexv-node`) that answers only the
panel, over TLS pinned to its certificate, with a key from the code. The panel
shows each node's processor, memory, disk, traffic and Xray, can restart Xray,
clean up, update Xray or reboot it, and turns it into an outbound in one tap -
optionally with a routing rule that sends an inbound out through it. A panel update brings the servers' agent along by
itself (servers installed with the very first agent need the install command
run once more).

In **Servers → Use as outbound** (or **Send an inbound through it**),
select a protocol and optionally an enabled inbound. **Configure a custom
outbound** uses an existing listener on the selected host. Match the remote
protocol, stream, security, port and credentials. A TCP HTTP proxy over TLS
defaults to HTTP/1.1 unless you set ALPN explicitly.

**Test and apply** checks connectivity through the actual outbound before
saving, including when reusing an existing configuration. A second WireGuard
process could take over a live peer, so an enabled peer is reused without a
second handshake. The latency on the server card measures the management
agent. It does not measure customer traffic.

For ordinary VLESS, VMess and Trojan inbounds on TCP, WebSocket, HTTPUpgrade
or XHTTP with TLS or no transport security, the panel also uses an isolated
copy of the inbound and a temporary identity. External proxies, PROXY protocol,
HTTP headers on TCP and other unsupported inbound modes get the exit test only.
A local check cannot verify public DNS, shared-port dispatch, provider firewalls
or the customer's device. Test the actual subscription from a client as well.

Applying changes restarts panel Xray and can briefly interrupt connections.
The chosen outbound becomes the linked exit. Existing outbounds remain
available for other routes. An inbound-specific route takes priority over
a conflicting shared route. More specific filtering rules are preserved.

The SSH installer checks TCP and UDP port availability for new installations.
If agent.json is damaged and neither node service is active and no pairing
code exists, it moves incomplete node settings into a private recovery
directory under /etc/nexv-node. Existing paired nodes require manual recovery.
Reinstalling with valid settings keeps the original keys.

On the node, `nexv-node code` prints the code again and `nexv-node uninstall`
removes everything it installed.

## Moving an inbound between panels

An inbound exports as a single JSON file, clients included, in the shape 3x-ui
writes — so a 3x-ui export imports here directly, and vice versa. Use the row
menu on the Inbounds page for one inbound, or the toolbar menu to import.

Each client's `subId` is carried across exactly. As long as the new server
answers on the same domain, every client keeps its subscription URL and only
has to refresh it to pick up the change — nobody has to be handed a new link.

Quotas are converted on the way in and out (3x-ui counts `totalGB` in bytes),
per-client traffic comes across from `clientStats`, and an import that would
collide with an existing port or client name is refused rather than silently
renaming anyone.

The same menus export every share link or every subscription URL, for one
inbound or for all of them, and reset traffic counters per inbound or panel-wide.

## Subscriptions

Every client gets a subscription id. The subscription endpoint is served on its
own port (2096 by default) and returns the base64 list clients expect, along
with the usage and expiry headers:

```
http://your-server:2096/sub/<subId>
```

Append `?plain=1` to read the raw links instead.

## Page weight

HTML, CSS and JS are gzipped, and the script and stylesheet are served from a
pre-compressed in-memory copy under versioned URLs cached for a year. A first
load is about 25 KB over the wire; a repeat visit re-fetches only the pages.

## Traffic and limits

Usage counters are pulled from the Xray stats API every 30 seconds. A client
that runs past its quota or expiry date is disabled automatically and the Xray
config is rewritten without it.

## When the panel does not answer

```bash
nexv doctor
```

It reports the service state, the port and which process holds it, whether the
firewall allows that port, the certificate and its expiry, whether the panel
answers on its own URL, and whether port 80 redirects — and prints the last 20
log lines when it does not answer. It also warns when 3x-ui is installed
alongside, because both panels write the same Xray config and restart the same
service, so each undoes the other.

`nexv logs 50` shows more; requests slower than a second are logged there too.

## "It is running but it will not open"

Almost always the panel is healthy and its port is filtered somewhere between
the browser and the server. Mobile carriers, office networks and captive
portals routinely drop everything except 80 and 443, so a panel on 2053 or
2087 can be unreachable while the process is perfectly fine.

```bash
nexv fix <port>
```

It changes the panel port, opens it in the firewall, restarts, checks that the
panel really answers there, and prints the URL. With no port it only reports —
it never picks a port for you, and never moves the panel on its own.

Ports 80 and 443 are left to your inbounds. The panel can answer on port 80
with a redirect to itself, which helps on a network that filters high ports,
but that is off by default: switch on **Redirect port 80** in Settings. It
stays off while an inbound uses port 80.

## Certificates and the Xray user

Let's Encrypt keeps `/etc/letsencrypt/live` and `/etc/letsencrypt/archive`
root-only, and the official Xray unit runs the service as `nobody`. Pointing an
inbound straight at `fullchain.pem` therefore produces a config that
`xray -test` accepts as root and that the service then dies on with
`permission denied`.

```bash
nexv cert-fix
```

copies the certificate to `/usr/local/etc/xray/certs/<domain>/` owned
`root:<xray group>` with the key at mode 640, repoints the inbounds at the
copy, and installs a renewal hook that refreshes it. The panel keeps reading
the original files, since it runs as root. `nexv xray-fix` detects this case
and offers to run it.

The panel validates a new config by loading it **as the service user**, so a
certificate Xray cannot read is rejected before it is written.

## Firewall

```bash
nexv firewall
```

Installs ufw, enables it, opens or closes ports, and shows the rules. Enabling
the firewall always allows SSH and the panel ports first, so turning it on
cannot lock you out. Changing the panel port or issuing a certificate opens the
new port automatically.

## Paths

| What | Where |
| --- | --- |
| Panel code | `/opt/nexv-panel` |
| Data (admins, inbounds, clients) | `/etc/nexv/data/db.json` |
| Xray config | `/usr/local/etc/xray/config.json` |
| systemd units | `nexv` and `xray` |

## Updating

```bash
nexv update
```

This pulls the latest code, reinstalls dependencies, refreshes the `nexv`
command and restarts the service. Your data file is untouched.

## Security notes

- Enable HTTPS (`nexv cert <domain>`). Without it the session cookie travels in
  clear text and browsers mark the panel "Not Secure"; some of them also refuse
  browser storage on insecure origins.
- Sessions are signed cookies, stored server-side and pruned on expiry. Changing
  a password invalidates every other session of that admin.
- Clients cannot reach the server's own LAN: RFC1918 and loopback ranges are
  routed to the blackhole outbound by a rule the panel always writes.
- Keep backups: `nexv backup` writes a single JSON file you can restore later.

## Automatic node outbounds

In Servers, choose Use as outbound, select the inbound to route and press Test and apply.
Automatic mode defaults to WireGuard for new links. If the exit connectivity
check fails, the panel cleans up the newly created listener and tests VLESS
over TCP with TLS on the same node. Only a successful candidate is applied.
An inbound error or a local Xray startup error stops setup. Existing links
stay preselected. Selecting a specific protocol disables automatic fallback.
This check runs during setup only. It does not monitor live traffic.
Leaving the inbound empty creates only the outbound. Shadowsocks is also automatic. With agent 1.4.0, VLESS, VMess and Trojan support TCP, WebSocket and XHTTP. TLS is the default and required for Trojan. VLESS without TLS provides no encryption. The agent generates credentials, a path, a TCP port and a dedicated TLS certificate valid for 825 days. The panel trusts that certificate for the generated outbound. Keep the node clock accurate. Plan certificate replacement before expiry.

Each combination keeps a separate supervised process and port, reused across inbounds. Removing a routing rule leaves the listener available. Provider firewalls must permit the selected port. Agent updates can briefly interrupt managed connections. Other protocols remain under Configure a custom outbound.

WireGuard sends keepalives every 25 seconds. Test active WireGuard routes from their inbound because a second test process with the same key can take over the live endpoint.

The panel provisions one Xray WireGuard peer per managed IPv4 node using agent 1.3.0 or later.
Compatible agents update during polling. If the node does not recognize WireGuard, the panel also requests an upgrade on demand and checks the running version before retrying. Agents older than 1.1.0 require a manual upgrade. The agent runs a separate supervised Xray process and opens its UDP port if UFW is active.
Provider firewalls must permit that UDP traffic. The panel tests a new tunnel before routing and requests cleanup on failure.
An existing active peer is reused without a second handshake from a test process.
Removing a route leaves the peer available for reuse. Uninstalling the node removes the managed listener.
Protect panel backups because they contain the tunnel keys.

If uploading the agent fails, run `sudo bash scripts/repair-node-agent.sh` from a trusted checkout on the existing remote node. It downloads a pinned agent, verifies its checksum, and restarts only nexv-node. It restores the previous file if the restart or service check fails. Existing agent-managed tunnels can briefly disconnect during restart.

## Testing node connections

On an isolated Linux test host with Node.js, Python 3, OpenSSL, curl and
Xray, run the following from the repository root after installing dependencies.

```bash
NEXV_TEST_FLOW=1 NEXV_XRAY_BIN=/absolute/path/to/xray node --test test/*.test.js
```

Set `TEST_NODE_BIN` to a different absolute Xray path for mixed-version tests.
The suite starts temporary loopback listeners, including the panel's Xray API
port 62789, and uses a private data directory. It exercises the Servers handler,
the TLS node agent and the generated Xray configuration with a VLESS/XHTTP/TLS
client. The test node forwards requests to a local fixture that returns a
unique response. The suite covers all 17 managed combinations and eight custom
configurations across six protocols. It does not test the provider network or
change system services or firewall rules.

## License

MIT
