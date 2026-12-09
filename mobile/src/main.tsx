import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "@openidea-styles/tokens.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MobileApp } from "./MobileApp";

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <MobileApp />
    </StrictMode>,
  );
}
