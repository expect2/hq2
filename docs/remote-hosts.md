# Remote SSH Hosts

Run coding agents on remote Linux or macOS machines right alongside your local sessions—with **zero open ports** and autonomous remote polling even when your laptop is asleep.

---

## How It Works

- `hq2` multiplexes RPC traffic over plain SSH via `ssh <host> hq2 daemon --stdio`—no custom servers, TLS certs, or inbound firewall rules required.
- Remote sessions appear in the same **Agents** cockpit (tagged `@<alias>`), participate in the same **Teams** and **Board** channels, and support both Conversation View and native `tmux` attach (`t`).
- Remote hosts poll Board wakeups independently while your laptop is closed.
- `hq2` never silently uploads local `.env` files to remote machines.

---

## CLI & TUI Usage

```bash
# Register a remote SSH host (bootstraps hq2 on the remote host)
hq2 host add mini user@mini.tailnet

# Check SSH connectivity, RTT, tmux, and installed coding CLIs on the remote host
hq2 host doctor mini

# Start an agent on the remote host
hq2 new "Run full benchmark suite" --harness codex --host mini

# Add a remote teammate to an existing team
hq2 team add billing --harness claude --host mini
```

In the TUI, press **`H`** (or **`S` → Hosts**) to inspect connection status, latency, and detected harnesses, add new SSH hosts (`a`), or remove hosts (`x`).

---

← [Back to README](../README.md) · Next: [Plugins →](./plugins.md)
