import React, { useEffect, useRef } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Collaboration from "@tiptap/extension-collaboration";
import Placeholder from "@tiptap/extension-placeholder";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import type * as Y from "yjs";
import type { PageBlock } from "../types.js";

interface ProseEditorProps {
  ydoc: Y.Doc;
  blocks: PageBlock[];
  actorId: string;
  canEdit: boolean;
  syncReady: boolean;
  onInsertTable: () => void;
  onInsertCallout: () => void;
  onUploadImage: (file: File) => void;
}

function blocksToInitialHtml(blocks: PageBlock[]): string {
  const parts: string[] = [];
  for (const blk of blocks) {
    if (blk.type === "heading") {
      parts.push(`<h${blk.level}>${escapeHtml(blk.text)}</h${blk.level}>`);
    } else if (blk.type === "paragraph") {
      parts.push(`<p>${escapeHtml(blk.text)}</p>`);
    } else if (blk.type === "list") {
      const tag = blk.ordered ? "ol" : "ul";
      parts.push(`<${tag}>${blk.items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</${tag}>`);
    } else if (blk.type === "code") {
      parts.push(`<pre><code>${escapeHtml(blk.code)}</code></pre>`);
    }
  }
  return parts.join("") || "<p></p>";
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function mirrorProseJsonToYDocBlocks(
  ydoc: Y.Doc,
  json: { content?: Array<Record<string, unknown>> },
  actorId: string,
): void {
  const nodes = json.content ?? [];
  const blockOrder = ydoc.getArray<string>("blockOrder");
  const blocksMap = ydoc.getMap<string>("blocks");
  const now = new Date().toISOString();

  // Keep non-prose structured blocks (table, callout, diagram, image, options) intact
  const preservedIds: string[] = [];
  for (const id of blockOrder.toArray()) {
    const raw = blocksMap.get(id);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as { type?: string };
      if (
        parsed.type === "table" ||
        parsed.type === "callout" ||
        parsed.type === "diagram" ||
        parsed.type === "image" ||
        parsed.type === "options"
      ) {
        preservedIds.push(id);
      }
    } catch {
      // ignore
    }
  }

  const proseBlocks: Array<{ id: string; block: Record<string, unknown>; text?: string }> = [];
  let idx = 0;
  for (const node of nodes) {
    const nodeType = String(node.type ?? "");
    const extractText = (n: Record<string, unknown>): string => {
      if (typeof n.text === "string") return n.text;
      if (Array.isArray(n.content)) {
        return (n.content as Array<Record<string, unknown>>).map(extractText).join("");
      }
      return "";
    };

    const id = `blk_prose_${idx}`;
    idx += 1;
    if (nodeType === "heading") {
      const attrs = (node.attrs as { level?: number } | undefined) ?? {};
      const level = attrs.level === 1 || attrs.level === 2 || attrs.level === 3 ? attrs.level : 2;
      const text = extractText(node);
      proseBlocks.push({
        id,
        text,
        block: { blockId: id, type: "heading", level, text, version: 1, updatedAt: now, updatedBy: actorId },
      });
    } else if (nodeType === "bulletList" || nodeType === "orderedList" || nodeType === "taskList") {
      const items = Array.isArray(node.content)
        ? (node.content as Array<Record<string, unknown>>).map((li) => extractText(li))
        : [];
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
      const code = extractText(node);
      proseBlocks.push({
        id,
        block: { blockId: id, type: "code", code, version: 1, updatedAt: now, updatedBy: actorId },
      });
    } else {
      const text = extractText(node);
      if (!text && nodes.length === 1) continue;
      proseBlocks.push({
        id,
        text,
        block: { blockId: id, type: "paragraph", text, version: 1, updatedAt: now, updatedBy: actorId },
      });
    }
  }

  ydoc.transact(() => {
    const nextOrder = [...proseBlocks.map((b) => b.id), ...preservedIds];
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
  onInsertTable,
  onInsertCallout,
  onUploadImage,
}: ProseEditorProps): React.ReactElement {
  const seededRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const editor = useEditor({
    editable: canEdit,
    extensions: [
      StarterKit.configure({
        undoRedo: false,
      }),
      Collaboration.configure({
        document: ydoc,
        field: "prosemirror",
      }),
      Placeholder.configure({
        placeholder: "Write notes, specs, decisions, or paste structured tables below…",
      }),
      TaskList,
      TaskItem.configure({ nested: true }),
    ],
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

  // Seed Tiptap fragment from canonical blocks once after sync_init if prosemirror fragment is empty
  useEffect(() => {
    if (!editor || !syncReady || seededRef.current) return;
    const frag = ydoc.getXmlFragment("prosemirror");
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
