import React, { useEffect, useRef } from "react";
import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Collaboration from "@tiptap/extension-collaboration";
import Placeholder from "@tiptap/extension-placeholder";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import type * as Y from "yjs";
import type { PageBlock } from "../types.js";

const PROSE_BLOCK_TYPES = [
  "paragraph",
  "heading",
  "bulletList",
  "orderedList",
  "taskList",
  "codeBlock",
  "blockquote",
] as const;

const STRUCTURED_BLOCK_TYPES = new Set(["table", "callout", "diagram", "image", "options"]);

function generateDurableBlockId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `blk_${crypto.randomUUID().slice(0, 12)}`;
  }
  return `blk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Preserves a durable `blockId` (`data-block-id`) attribute on every top-level prose block node.
 * Assigns fresh unique IDs only to newly created or split nodes without overwriting existing IDs.
 */
const BlockIdExtension = Extension.create({
  name: "blockId",

  addGlobalAttributes() {
    return [
      {
        types: [...PROSE_BLOCK_TYPES],
        attributes: {
          blockId: {
            default: null,
            parseHTML: (el) => el.getAttribute("data-block-id"),
            renderHTML: (attrs) =>
              typeof attrs.blockId === "string" && attrs.blockId
                ? { "data-block-id": attrs.blockId }
                : {},
          },
        },
      },
    ];
  },

  addProseMirrorPlugins() {
    const key = new PluginKey("hq2BlockId");
    const proseSet = new Set<string>(PROSE_BLOCK_TYPES);
    return [
      new Plugin({
        key,
        appendTransaction: (transactions, _oldState, newState) => {
          if (!transactions.some((tr) => tr.docChanged)) return null;
          // Do not rewrite attrs during remote Yjs sync transactions
          if (transactions.some((tr) => tr.getMeta("y-sync$"))) return null;

          const seen = new Set<string>();
          let tr = newState.tr;
          let modified = false;

          newState.doc.forEach((node, pos) => {
            if (!proseSet.has(node.type.name)) return;
            const curId = typeof node.attrs.blockId === "string" ? node.attrs.blockId.trim() : "";
            if (!curId || seen.has(curId)) {
              const nextId = generateDurableBlockId();
              seen.add(nextId);
              tr = tr.setNodeMarkup(pos, undefined, { ...node.attrs, blockId: nextId });
              modified = true;
            } else {
              seen.add(curId);
            }
          });

          return modified ? tr : null;
        },
      }),
    ];
  },
});

export interface ProseSelectionQuote {
  blockId: string;
  quotedText: string;
}

interface ProseEditorProps {
  ydoc: Y.Doc;
  blocks: PageBlock[];
  actorId: string;
  canEdit: boolean;
  syncReady: boolean;
  onSelectionQuote?: (quote: ProseSelectionQuote) => void;
  onInsertTable: () => void;
  onInsertCallout: () => void;
  onUploadImage: (file: File) => void;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function blocksToInitialHtml(blocks: PageBlock[]): string {
  const parts: string[] = [];
  for (const blk of blocks) {
    const idAttr = ` data-block-id="${escapeHtml(blk.blockId)}"`;
    if (blk.type === "heading") {
      parts.push(`<h${blk.level}${idAttr}>${escapeHtml(blk.text)}</h${blk.level}>`);
    } else if (blk.type === "paragraph") {
      parts.push(`<p${idAttr}>${escapeHtml(blk.text)}</p>`);
    } else if (blk.type === "list") {
      const tag = blk.ordered ? "ol" : "ul";
      parts.push(
        `<${tag}${idAttr}>${blk.items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</${tag}>`,
      );
    } else if (blk.type === "code") {
      parts.push(`<pre${idAttr}><code>${escapeHtml(blk.code)}</code></pre>`);
    }
  }
  return parts.join("") || "<p></p>";
}

function extractNodeText(n: Record<string, unknown>): string {
  if (typeof n.text === "string") return n.text;
  if (Array.isArray(n.content)) {
    return (n.content as Array<Record<string, unknown>>).map(extractNodeText).join("");
  }
  return "";
}

/**
 * Mirrors ProseMirror JSON into `ydoc` (`blocks`, `text:<blockId>`, `blockOrder`) while:
 * 1. Preserving each node's durable `blockId` (never renaming `"intro"` to `"blk_prose_0"`).
 * 2. Preserving the exact interleaved positions of structured blocks (`table`, `callout`,
 *    `diagram`, `image`, `options`) relative to their surrounding prose blocks in `blockOrder`.
 */
export function mirrorProseJsonToYDocBlocks(
  ydoc: Y.Doc,
  json: { content?: Array<Record<string, unknown>> },
  actorId: string,
): void {
  const nodes = json.content ?? [];
  const blockOrder = ydoc.getArray<string>("blockOrder");
  const blocksMap = ydoc.getMap<string>("blocks");
  const now = new Date().toISOString();

  const existingOrder = blockOrder.toArray();
  const existingProseIds: string[] = [];
  const structuredAnchoredAfter = new Map<string, string[]>();
  const allStructuredIds: string[] = [];
  let lastProseAnchor = "__START__";

  for (const id of existingOrder) {
    const raw = blocksMap.get(id);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as { type?: string };
      if (parsed.type && STRUCTURED_BLOCK_TYPES.has(parsed.type)) {
        const list = structuredAnchoredAfter.get(lastProseAnchor) ?? [];
        list.push(id);
        structuredAnchoredAfter.set(lastProseAnchor, list);
        allStructuredIds.push(id);
      } else {
        existingProseIds.push(id);
        lastProseAnchor = id;
      }
    } catch {
      // ignore malformed entry
    }
  }

  const proseBlocks: Array<{ id: string; block: Record<string, unknown>; text?: string }> = [];
  const usedIds = new Set<string>();
  let idx = 0;

  for (const node of nodes) {
    const nodeType = String(node.type ?? "");
    const attrs = (node.attrs as Record<string, unknown> | undefined) ?? {};
    const attrBlockId = typeof attrs.blockId === "string" ? attrs.blockId.trim() : "";
    let id =
      attrBlockId && !usedIds.has(attrBlockId)
        ? attrBlockId
        : existingProseIds[idx] && !usedIds.has(existingProseIds[idx]!)
          ? existingProseIds[idx]!
          : generateDurableBlockId();
    while (usedIds.has(id)) {
      id = generateDurableBlockId();
    }
    idx += 1;

    if (nodeType === "heading") {
      const level = attrs.level === 1 || attrs.level === 2 || attrs.level === 3 ? attrs.level : 2;
      const text = extractNodeText(node);
      usedIds.add(id);
      proseBlocks.push({
        id,
        text,
        block: { blockId: id, type: "heading", level, text, version: 1, updatedAt: now, updatedBy: actorId },
      });
    } else if (nodeType === "bulletList" || nodeType === "orderedList" || nodeType === "taskList") {
      const items = Array.isArray(node.content)
        ? (node.content as Array<Record<string, unknown>>).map((li) => extractNodeText(li))
        : [];
      usedIds.add(id);
      proseBlocks.push({
        id,
        block: {
          blockId: id,
          type: "list",
          ordered: nodeType === "orderedList",
          items,
          version: 1,
          updatedAt: now,
          updatedBy: actorId,
        },
      });
    } else if (nodeType === "codeBlock") {
      const code = extractNodeText(node);
      const language = typeof attrs.language === "string" && attrs.language ? attrs.language : undefined;
      usedIds.add(id);
      proseBlocks.push({
        id,
        block: {
          blockId: id,
          type: "code",
          ...(language ? { language } : {}),
          code,
          version: 1,
          updatedAt: now,
          updatedBy: actorId,
        },
      });
    } else {
      const text = extractNodeText(node);
      if (!text && nodes.length === 1 && existingProseIds.length === 0) continue;
      usedIds.add(id);
      proseBlocks.push({
        id,
        text,
        block: { blockId: id, type: "paragraph", text, version: 1, updatedAt: now, updatedBy: actorId },
      });
    }
  }

  // Reconstruct interleaved blockOrder preserving structured blocks right after their anchor prose block
  const placedStructured = new Set<string>();
  const nextOrder: string[] = [];
  for (const sid of structuredAnchoredAfter.get("__START__") ?? []) {
    nextOrder.push(sid);
    placedStructured.add(sid);
  }
  for (const entry of proseBlocks) {
    nextOrder.push(entry.id);
    for (const sid of structuredAnchoredAfter.get(entry.id) ?? []) {
      if (!placedStructured.has(sid)) {
        nextOrder.push(sid);
        placedStructured.add(sid);
      }
    }
  }
  // Append any structured block whose anchor prose block was deleted
  for (const sid of allStructuredIds) {
    if (!placedStructured.has(sid)) {
      nextOrder.push(sid);
      placedStructured.add(sid);
    }
  }

  const nextSet = new Set(nextOrder);

  ydoc.transact(() => {
    for (const entry of proseBlocks) {
      blocksMap.set(entry.id, JSON.stringify(entry.block));
      if (entry.text !== undefined) {
        const yText = ydoc.getText(`text:${entry.id}`);
        if (yText.toString() !== entry.text) {
          yText.delete(0, yText.length);
          if (entry.text) yText.insert(0, entry.text);
        }
      }
    }
    // Remove deleted prose blocks from blocksMap
    for (const oldId of existingProseIds) {
      if (!nextSet.has(oldId)) {
        blocksMap.delete(oldId);
      }
    }
    const curOrder = blockOrder.toArray();
    if (curOrder.length !== nextOrder.length || curOrder.some((v, i) => v !== nextOrder[i])) {
      blockOrder.delete(0, blockOrder.length);
      if (nextOrder.length > 0) blockOrder.insert(0, nextOrder);
    }
  }, `prose:${actorId}`);
}

export function ProseEditor({
  ydoc,
  blocks,
  actorId,
  canEdit,
  syncReady,
  onSelectionQuote,
  onInsertTable,
  onInsertCallout,
  onUploadImage,
}: ProseEditorProps): React.ReactElement {
  const seededRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const onSelectionQuoteRef = useRef(onSelectionQuote);
  onSelectionQuoteRef.current = onSelectionQuote;

  const editor = useEditor({
    editable: canEdit,
    extensions: [
      StarterKit.configure({
        undoRedo: false,
      }),
      BlockIdExtension,
      Collaboration.configure({
        document: ydoc,
        field: "default",
      }),
      Placeholder.configure({
        placeholder: "Write notes, specs, decisions, or paste structured tables below…",
      }),
      TaskList,
      TaskItem.configure({ nested: true }),
    ],
    onSelectionUpdate: ({ editor: ed }) => {
      const { from, to, $from } = ed.state.selection;
      if (from === to) return;
      const quotedText = ed.state.doc.textBetween(from, to, "\n").trim();
      if (!quotedText) return;
      let blockId: string | null = null;
      for (let d = $from.depth; d >= 1; d--) {
        const node = $from.node(d);
        const candidate = node.attrs?.blockId;
        if (typeof candidate === "string" && candidate.trim()) {
          blockId = candidate.trim();
          break;
        }
      }
      if (blockId) {
        onSelectionQuoteRef.current?.({ blockId, quotedText });
      }
    },
    onUpdate: ({ editor: ed, transaction }) => {
      if (!canEdit || !transaction.docChanged) return;
      // Avoid echoing remote Yjs updates back into blockOrder
      if (transaction.getMeta("y-sync$")) return;
      mirrorProseJsonToYDocBlocks(
        ydoc,
        ed.getJSON() as { content?: Array<Record<string, unknown>> },
        actorId,
      );
    },
  });

  useEffect(() => {
    if (!editor) return;
    editor.setEditable(canEdit);
  }, [canEdit, editor]);

  // Seed Tiptap fragment from canonical blocks ONLY when server's `default` XmlFragment is empty
  useEffect(() => {
    if (!editor || !syncReady || seededRef.current) return;
    const frag = ydoc.getXmlFragment("default");
    if (frag.length === 0 && blocks.length > 0) {
      const hasProse = blocks.some(
        (b) => b.type === "heading" || b.type === "paragraph" || b.type === "list" || b.type === "code",
      );
      if (hasProse) {
        seededRef.current = true;
        editor.commands.setContent(blocksToInitialHtml(blocks), { emitUpdate: false });
        return;
      }
    }
    seededRef.current = true;
  }, [blocks, editor, syncReady, ydoc]);

  return (
    <div>
      {canEdit && editor ? (
        <div className="lp-toolbar" role="toolbar" aria-label="Document formatting">
          <button
            type="button"
            className={`lp-toolbar-btn ${editor.isActive("heading", { level: 1 }) ? "is-active" : ""}`}
            onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}
          >
            H1
          </button>
          <button
            type="button"
            className={`lp-toolbar-btn ${editor.isActive("heading", { level: 2 }) ? "is-active" : ""}`}
            onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}
          >
            H2
          </button>
          <button
            type="button"
            className={`lp-toolbar-btn ${editor.isActive("heading", { level: 3 }) ? "is-active" : ""}`}
            onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}
          >
            H3
          </button>
          <button
            type="button"
            className={`lp-toolbar-btn ${editor.isActive("bold") ? "is-active" : ""}`}
            onClick={() => editor.chain().focus().toggleBold().run()}
          >
            B
          </button>
          <button
            type="button"
            className={`lp-toolbar-btn ${editor.isActive("italic") ? "is-active" : ""}`}
            onClick={() => editor.chain().focus().toggleItalic().run()}
          >
            I
          </button>
          <button
            type="button"
            className={`lp-toolbar-btn ${editor.isActive("bulletList") ? "is-active" : ""}`}
            onClick={() => editor.chain().focus().toggleBulletList().run()}
          >
            • List
          </button>
          <button
            type="button"
            className={`lp-toolbar-btn ${editor.isActive("orderedList") ? "is-active" : ""}`}
            onClick={() => editor.chain().focus().toggleOrderedList().run()}
          >
            1. List
          </button>
          <button
            type="button"
            className={`lp-toolbar-btn ${editor.isActive("taskList") ? "is-active" : ""}`}
            onClick={() => editor.chain().focus().toggleTaskList().run()}
          >
            ☑ Tasks
          </button>
          <button
            type="button"
            className={`lp-toolbar-btn ${editor.isActive("blockquote") ? "is-active" : ""}`}
            onClick={() => editor.chain().focus().toggleBlockquote().run()}
          >
            Quote
          </button>
          <button
            type="button"
            className={`lp-toolbar-btn ${editor.isActive("codeBlock") ? "is-active" : ""}`}
            onClick={() => editor.chain().focus().toggleCodeBlock().run()}
          >
            Code
          </button>
          <button type="button" className="lp-toolbar-btn" onClick={onInsertCallout}>
            + Callout
          </button>
          <button type="button" className="lp-toolbar-btn" onClick={onInsertTable}>
            + Table
          </button>
          <button
            type="button"
            className="lp-toolbar-btn"
            onClick={() => fileInputRef.current?.click()}
          >
            + Image
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            style={{ display: "none" }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) onUploadImage(file);
              e.target.value = "";
            }}
          />
        </div>
      ) : null}
      <div className="lp-prose-container">
        <EditorContent editor={editor} />
      </div>
    </div>
  );
}
