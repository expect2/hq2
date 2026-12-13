# Remote SSH Hosts

Run agents on other Linux or macOS machines next to your local ones. hq2 uses plain SSH: no open ports, servers or certificates.

---

## Add a host

```bash
hq2 host add mini user@mini.tailnet
```

hq2 checks the host over SSH. It needs `tmux` on the remote machine. If `hq2` is installed there, hq2 also sets up its background service (LaunchAgent or `systemd --user`), so the remote hq2d survives reboots. If `hq2` is not on the remote `PATH`, you will see a note asking you to install it.

Options: `--ssh-opt "<ssh options>"` passes extra options to `ssh`; `--skip-bootstrap` adds the host without the check and setup.

```bash
hq2 host ls              # alias, target, status, round-trip time, available harnesses
hq2 host doctor mini     # SSH reachability, platform, tmux, git, hq2, harnesses, Vercel CLI
hq2 host rm mini         # remove the host
```

In the app, the same list is under **Settings → Hosts**: `a` adds a host, `x` removes the selected one.

---

## Run agents there

```bash
hq2 new "Run the full benchmark suite" --harness codex --host mini   # a standalone agent
hq2 team add my-team --harness claude --host mini                     # a teammate on the remote host
```

Remote agents appear in the same sidebar, teams and threads as local ones. An agent's view shows its host next to its model. `/control` (or `hq2 attach <agent>`) opens the agent's CLI over `ssh -t`.

---

## How it works

- Your hq2d runs `ssh <host> hq2 daemon --stdio` and talks to the remote hq2d over that connection.
- If the connection drops, hq2d reconnects on its own, waiting a little longer each time (up to 30 seconds).
- The remote hq2d keeps running its agents while your laptop sleeps or is offline.
- Artifacts published on a remote host open through your local hq2d, so your browser can always reach them.
- hq2 never copies local `.env` files to remote machines.
- `hq2 preview` never touches a live remote host. It refuses SSH access unless you set an isolated remote command with `HQ2_REMOTE_PREVIEW_CMD`.

---

## Restarting hq2d

Your agents keep running when hq2d restarts, and hq2d shuts down within a few seconds. Agents' waiting messages survive the restart.

If you update hq2 while an older hq2d is still running, a banner shows at the top of the screen:

```
▲ Run `hq2 restart` when idle (builds differ: daemon <old>, TUI <new>)
```

Let active turns finish, run `hq2 restart` on the host being updated (it refuses while agents are working unless you pass `--force-restart`), then relaunch `hq2` if needed — an open TUI reconnects automatically once the new daemon is up.

---

← [Back to README](../README.md) · Next: [Plugins →](./plugins.md)
