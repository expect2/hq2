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
  --link "https://github.com/org/repo/pull/142" --link-name "PR #142"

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
  --part billing.md \
  --quote "retry with exponential backoff" \
  --text "@hq2/billing-ella cap total retry budget at 30s"

# List artifacts in the current conversation (or all)
hq2 artifact list
```

---

## Reviewing in the Browser

- Click **Open in browser ↗** on any Artifact card, press **`Enter`** on a selected 0-reply Artifact card, or run `/artifacts` (or `Ctrl+K`) to open the local loopback viewer (`http://127.0.0.1:<port>/a/A1/1`).
- **Revision switcher:** Compare `@1`, `@2`, … and toggle **Changed since @prev** without losing an unsent annotation draft.
- **Anchored text selection:** Highlight any text with mouse or keyboard and click **Annotate selection**—exact occurrence count (`#2`, `#3`) and surrounding lines are captured automatically.
- **Sandboxed HTML previews:** HTML parts and their co-located relative assets render inside a strict `sandbox allow-scripts` iframe (`connect-src 'none'`), and the loopback server enforces strict `Host` header + same-origin CSRF token validation.

---

← [Back to Navigation & Shortcuts](./navigation-and-shortcuts.md) · [Back to README](../README.md)
