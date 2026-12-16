import React, { createContext, useContext, useEffect, useRef } from "react";
import { Extension, Node } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import {
  EditorContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditor,
  type NodeViewProps,
} from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Collaboration from "@tiptap/extension-collaboration";
import Placeholder from "@tiptap/extension-placeholder";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import type * as Y from "yjs";
import type { PageBlock, TableBlock } from "../types.js";
import { TableBlockView } from "./TableBlockView.js";

const PROSE_BLOCK_TYPES = [
  "paragraph",
  "heading",
  "bulletList",
  "orderedList",
  "taskList",
  "codeBlock",
  "blockquote",
] as const;

function generateDurableBlockId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `blk_${crypto.randomUUID().slice(0, 12)}`;
  }
  return `blk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * React context bridging live authority structured blocks (`table`, `callout`, `image`, `diagram`, `options`)
 * into Tiptap's inline `Hq2StructuredBlockNode` ReactNodeViews without recreating the editor.
 */
export interface StructuredBlocksContextValue {
  pageId: string;
  blocksById: Map<string, PageBlock>;
  ydoc: Y.Doc;
  actorId: string;
  canEdit: boolean;
  onAskRows: (tableId: string, rowIds: string[]) => void;
  onCellDraftDirtyChange: (cellKey: string, dirty: boolean) => void;
  onRefreshPage: () => Promise<void>;
}

export const StructuredBlocksContext = createContext<StructuredBlocksContextValue | null>(null);

function StructuredBlockNodeView(props: NodeViewProps): React.ReactElement {
  const ctx = useContext(StructuredBlocksContext);
  const blockId = String(props.node.attrs.blockId ?? "");
  const blockType = String(props.node.attrs.blockType ?? "");
  const blk = ctx?.blocksById.get(blockId);

  if (!ctx || !blk) {
    return (
      <NodeViewWrapper as="div" contentEditable={false} style={{ margin: "10px 0" }}>
        <div className="lp-block-card lp-muted">Loading {blockType || "block"}…</div>
      </NodeViewWrapper>
    );
  }

  if (blk.type === "table") {
    return (
      <NodeViewWrapper as="div" contentEditable={false} style={{ margin: "12px 0" }}>
        <TableBlockView
          pageId={ctx.pageId}
          block={blk as TableBlock}
          ydoc={ctx.ydoc}
          actorId={ctx.actorId}
          canEdit={ctx.canEdit}
          onAskRows={ctx.onAskRows}
          onCellDraftDirtyChange={ctx.onCellDraftDirtyChange}
          onRefreshPage={ctx.onRefreshPage}
        />
      </NodeViewWrapper>
    );
  }

  if (blk.type === "callout") {
    return (
      <NodeViewWrapper as="div" contentEditable={false} style={{ margin: "12px 0" }}>
        <section
          className={`lp-block-card lp-callout-card ${blk.tone ? `lp-callout--${blk.tone}` : ""}`}
          style={{
            borderLeft: `3px solid ${
              blk.tone === "warn"
                ? "var(--lp-warn)"
                : blk.tone === "success"
                  ? "var(--lp-working)"
                  : blk.tone === "danger"
                    ? "var(--lp-danger)"
                    : "var(--lp-focus)"
            }`,
          }}
        >
          {blk.title ? <div className="lp-block-title">{blk.title}</div> : null}
          <div>{blk.text}</div>
        </section>
      </NodeViewWrapper>
    );
  }

  if (blk.type === "image") {
    return (
      <NodeViewWrapper as="div" contentEditable={false} style={{ margin: "12px 0" }}>
        <figure className="lp-block-card" style={{ margin: 0 }}>
          <img
            className="lp-image-preview"
            src={`/api/pages/${encodeURIComponent(ctx.pageId)}/assets/${encodeURIComponent(blk.assetHash)}`}
            alt={blk.altText}
          />
          {blk.caption ? <figcaption className="lp-muted lp-image-caption">{blk.caption}</figcaption> : null}
        </figure>
      </NodeViewWrapper>
    );
  }

  if (blk.type === "diagram") {
    return (
      <NodeViewWrapper as="div" contentEditable={false} style={{ margin: "12px 0" }}>
        <section className="lp-block-card">
          <div className="lp-block-title">Diagram ({blk.format})</div>
          <pre className="lp-mono">{blk.source}</pre>
          {blk.caption ? <div className="lp-muted">{blk.caption}</div> : null}
        </section>
      </NodeViewWrapper>
    );
  }

  if (blk.type === "options") {
    return (
      <NodeViewWrapper as="div" contentEditable={false} style={{ margin: "12px 0" }}>
        <section className="lp-block-card">
          <div className="lp-block-title">Options</div>
          {blk.items.map((opt) => (
            <div key={opt.optionId} style={{ marginTop: 6 }}>
              <strong>{opt.title}</strong>: {opt.body}
            </div>
          ))}
        </section>
      </NodeViewWrapper>
    );
  }

  return <NodeViewWrapper as="div" contentEditable={false} />;
}

/**
 * Custom Tiptap atom block node representing inline structured blocks (`callout`, `table`,
 * `image`, `diagram`, `options`) at their exact document position inside `Y.XmlFragment("default")`.
 */
const Hq2StructuredBlockNode = Node.create({
  name: "hq2StructuredBlock",
  group: "block",
  atom: true,
  selectable: false,
  draggable: false,

  addAttributes() {
    return {
      blockId: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-block-id") ?? "",
        renderHTML: (attrs) =>
          attrs.blockId ? { "data-block-id": String(attrs.blockId) } : {},
      },
      blockType: {
        default: "callout",
        parseHTML: (el) => el.getAttribute("data-block-type") ?? "callout",
        renderHTML: (attrs) =>
          attrs.blockType ? { "data-block-type": String(attrs.blockType) } : {},
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-hq2-structured-block="1"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["div", { "data-hq2-structured-block": "1", ...HTMLAttributes }];
  },

  addNodeView() {
    const render = ReactNodeViewRenderer(StructuredBlockNodeView, {
      attrs: ({ node }) => {
        const blockId = String(node.attrs.blockId ?? "");
        const blockType = String(node.attrs.blockType ?? "");
        return {
          "data-block-id": blockId,
          "data-block-type": blockType,
          class:
            blockType === "callout"
              ? "react-renderer node-hq2StructuredBlock lp-callout"
              : "react-renderer node-hq2StructuredBlock",
        };
      },
      stopEvent: ({ event }) => {
        // Let the browser drag-select text inside the rendered atom. The editor's
        // mouse handler maps positions here to the atom's boundary.
        if (event.type === "mousedown") return true;
        const target = event.target as HTMLElement | null;
        return Boolean(
          target &&
            target.closest("input, select, textarea, button, a, .lp-table, .lp-paste-preview, .lp-row-ask-bar"),
        );
      },
    });
    return (props) => {
      const view = render(props);
      const ignoreMutation = view.ignoreMutation?.bind(view);
      // This atom has no editable contentDOM. Its text range is meaningful to a
      // reviewer even though it cannot be represented as a ProseMirror cursor.
      view.ignoreMutation = (mutation) => mutation.type === "selection" || (ignoreMutation?.(mutation) ?? false);
      return view;
    };
  },
});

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

// A thread has one blockId, so a range spanning blocks belongs to its first block.
function readSelectionQuote(root: HTMLElement, selection: Selection): ProseSelectionQuote | null {
  if (selection.isCollapsed || !selection.rangeCount) return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return null;

  // Selecting a whole block (or Select All) can place the start between elements.
  let block: globalThis.Node | null =
    range.startContainer === root ? root.childNodes.item(range.startOffset) : range.startContainer;
  while (block && block.parentNode !== root) block = block.parentNode;
  const blockId = block instanceof HTMLElement ? block.dataset.blockId : undefined;
  const quotedText = selection.toString();
  return blockId && quotedText ? { blockId, quotedText } : null;
}

interface ProseEditorProps {
  ydoc: Y.Doc;
  blocks: PageBlock[];
  canEdit: boolean;
  syncReady: boolean;
  onSelectionQuote: (quote: ProseSelectionQuote | null) => void;
  onStartComment: (quote: ProseSelectionQuote) => void;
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
    } else {
      parts.push(
        `<div data-hq2-structured-block="1"${idAttr} data-block-type="${escapeHtml(blk.type)}"></div>`,
      );
    }
  }
  return parts.join("") || "<p></p>";
}

export const ProseEditor = React.memo(function ProseEditor({
  ydoc,
  blocks,
  canEdit,
  syncReady,
  onSelectionQuote,
  onStartComment,
  onInsertTable,
  onInsertCallout,
  onUploadImage,
}: ProseEditorProps): React.ReactElement {
  const seededRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const proseRef = useRef<HTMLDivElement>(null);

  const editor = useEditor({
    editable: canEdit,
    extensions: [
      StarterKit.configure({
        undoRedo: false,
      }),
      BlockIdExtension,
      Hq2StructuredBlockNode,
      Collaboration.configure({
        document: ydoc,
        field: "default",
      }),
      Placeholder.configure({
        placeholder: "Write notes, specs, decisions, or insert structured blocks…",
      }),
      TaskList,
      TaskItem.configure({ nested: true }),
    ],
  });

  useEffect(() => {
    if (!canEdit || !editor) return;
    const root = proseRef.current?.querySelector<HTMLElement>(".ProseMirror");
    if (!root) return;
    const capture = (event: Event) => {
      const selection = document.getSelection();
      if (!selection) return;
      if (!selection.isCollapsed) {
        onSelectionQuote(readSelectionQuote(root, selection));
      } else if (
        event.type !== "selectionchange" ||
        (root.contains(document.activeElement) &&
          (!selection.rangeCount || root.contains(selection.anchorNode)))
      ) {
        // Moving the caret in the document clears the target. Blurring into a
        // rail control may also collapse the browser range, but keeps the quote.
        onSelectionQuote(null);
      }
    };
    const startWithKeyboard = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || !event.altKey || event.code !== "KeyM") return;
      const selection = document.getSelection();
      const quote = selection && readSelectionQuote(root, selection);
      if (!quote) return;
      event.preventDefault();
      onStartComment(quote);
    };
    document.addEventListener("selectionchange", capture);
    root.addEventListener("pointerup", capture);
    root.addEventListener("keyup", capture);
    root.addEventListener("keydown", startWithKeyboard);
    return () => {
      document.removeEventListener("selectionchange", capture);
      root.removeEventListener("pointerup", capture);
      root.removeEventListener("keyup", capture);
      root.removeEventListener("keydown", startWithKeyboard);
    };
  }, [canEdit, editor, onSelectionQuote, onStartComment]);

  useEffect(() => {
    if (!editor) return;
    editor.setEditable(canEdit);
  }, [canEdit, editor]);

  // Seed Tiptap fragment from canonical blocks ONLY when server's `default` XmlFragment is empty
  useEffect(() => {
    if (!editor || !syncReady || !canEdit || seededRef.current) return;
    const frag = ydoc.getXmlFragment("default");
    if (frag.length === 0 && blocks.length > 0) {
      seededRef.current = true;
      editor.commands.setContent(blocksToInitialHtml(blocks), { emitUpdate: false });
      return;
    }
    seededRef.current = true;
  }, [blocks, canEdit, editor, syncReady, ydoc]);

  return (
    <div>
      {canEdit && editor ? (
        <div
          className="lp-toolbar"
          role="toolbar"
          aria-label="Document formatting"
          onMouseDown={(e) => {
            // Keep browser focus and text selection inside .ProseMirror when clicking toolbar buttons
            // so rapid typing after toggling marks (Bold/Italic/etc.) never drops keystrokes.
            if ((e.target as HTMLElement | null)?.closest(".lp-toolbar-btn")) {
              e.preventDefault();
            }
          }}
        >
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
      <div ref={proseRef} className="lp-prose-container">
        <EditorContent editor={editor} />
      </div>
    </div>
  );
});
