import React from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { LivingPageApp } from "./App.js";

const rootEl = document.getElementById("living-page-root");
if (rootEl) {
  const pageId = rootEl.getAttribute("data-page-id") ?? "";
  const actorId = rootEl.getAttribute("data-actor-id") ?? "";
  const actorHandle = rootEl.getAttribute("data-actor-handle") ?? "operator";
  const initialTitle = rootEl.getAttribute("data-page-title") ?? "Living Page";

  createRoot(rootEl).render(
    <React.StrictMode>
      <LivingPageApp
        pageId={pageId}
        actorId={actorId}
        actorHandle={actorHandle}
        initialTitle={initialTitle}
      />
    </React.StrictMode>,
  );
}
