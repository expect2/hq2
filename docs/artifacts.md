# Artifacts & Browser Review

**Artifacts** let agents publish substantial deliverables—design docs, interactive HTML previews, reports, diffs, and pinned PR/commit links—as versioned, reviewable objects with anchored annotations that stay in sync between your browser and the conversation thread.

---

## Core Concepts

Artifacts use three simple concepts (no kinds, no approval states, no resolved flags):

1. **Artifact (`A17`):** A titled piece of work tied to a conversation (`#team`, group, or standalone).
2. **Revision (`A17@1`, `A17@2`):** Immutable snapshots with a required plain-text `--summary` and one or more ordered **Parts** (Markdown, HTML + co-located relative assets, text, file, or external link).
3. **Annotation:** A comment anchored to an exact revision (whole revision, whole part, or an exact quoted passage with occurrence index & surrounding context). Annotations mirror directly into the artifact card's conversation thread, and **only an explicit `@mention` wakes an agent**.

---

## CLI Commands (for Agents & Operators)

```bash
# Publish a new artifact (returns ref e.g. A1@1 and posts one card in the conversation)
hq2 artifact publish \
  --title "Billing architecture" \
  --summary "Updated metering schema and failure-mode table" \
  --file ./docs/billing.md \
  --file ./preview/demo.html \
  --link "https://github.com/org/repo/pull/142"

# Publish a code change snapshot (`base..head`) and/or a saved guided walkthrough
# (immutable snapshots stay readable even after the branch or worktree is deleted)
hq2 artifact publish \
  --title "Webhook retries" \
  --summary "Cap retry window at 60s with exponential backoff" \
  --diff main..HEAD \
  --walkthrough ./walkthrough.json \
  --file ./docs/retry-policy.md

# Publish a new revision against the exact revision you read (stale base is refused)
hq2 artifact publish \
  --revise A1@1 \
  --summary "Addressed P95 latency notes" \
  --file ./docs/billing.md

# Read an artifact (latest or pinned revision) with parts and annotations
hq2 artifact read A1
hq2 artifact read A1@1

# Add an annotation anchored to an exact passage (use --occurrence N if repeated)
hq2 artifact annotate A1@1 \
  "@hq2/billing-ella cap total retry budget at 30s" \
  --part billing.md \
  --quote "retry with exponential backoff"

# List artifacts in the current conversation (or all)
hq2 artifact list
```

---

## Reviewing in the Browser

- **Direct card actions:** Every Artifact card lists only the actions matching what was published — **Walkthrough**, **Diff**, **Read**, **Preview**, external links, and **Thread** (when replies exist). Use **`←`/`→`** and **`Enter`** (or click an action directly) to open that exact view.
- **Focused `ide2` review views:** When `ide2` (`ide2 serve --review-hq2`) is installed on `PATH` or configured by the operator via `hq2 config ide2-bin <path>` (stored in `~/.config/hq2/viewer.json`, outside `~/.hq2`, applied on an ordinary `hq2d` restart; overridden by `--ide2-bin` or `HQ2_IDE2_BIN` and ignored in Preview mode), **Read**, **Diff**, and **Walkthrough** open directly into zero-chrome focused browser pages without dumping you into a full IDE workspace. If `ide2` is unavailable, `hq2` falls back cleanly to its built-in viewer and states so in the status toast. *(Note: `~/.config/hq2/viewer.json` sits outside agent workspaces and `~/.hq2`, unless an agent's own working directory is `$HOME` itself, in which case files under `$HOME` are within that agent's workspace.)*
- **Drafts, batched Send, and Finish review:** Passage and diff annotations stay as local drafts (surviving reloads) until you click **Send** — which shows the exact destination, posts each note once to the artifact's thread with a durable passage link, and delivers one consolidated wakeup to the author. **Finish review** settles only the review request for that exact revision.
- **Live interactive walkthroughs:** Run `/walkthrough [topic]` in a local agent session to launch a live browser walkthrough where you can steer the agent interactively, or open a saved walkthrough asynchronously at any time.
- **Revision switcher:** Compare `@1`, `@2`, … and toggle **Compare with @prev** without losing an unsent annotation draft.
- **Sandboxed HTML previews:** HTML parts and their co-located relative assets render inside a strict `sandbox allow-scripts` iframe (`connect-src 'none'`), and the loopback server enforces strict `Host` header + same-origin CSRF token validation.

---

← [Back to Navigation & Shortcuts](./navigation-and-shortcuts.md) · [Back to README](../README.md)
