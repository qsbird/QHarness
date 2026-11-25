import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

async function openWorkbench() {
  const root = createRoot(document.getElementById("root")!);
  if (new URLSearchParams(location.search).get("view") === "tools") {
    const { App } = await import("./App.js");
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  } else {
    const { Studio } = await import("./workbench/Studio");
    root.render(
      <StrictMode>
        <Studio />
      </StrictMode>,
    );
  }
}
void openWorkbench();
