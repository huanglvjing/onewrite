import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { InteractiveStageZeroDemo } from "./index.tsx";

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("Missing #root mount container");
}

createRoot(rootEl).render(
  <StrictMode>
    <InteractiveStageZeroDemo />
  </StrictMode>
);
