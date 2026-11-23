import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";
import { ensureStorageHeadroom } from "@/core/persistence/storageHygiene";

// FIX-QUOTA-01 (Nov-2026): si el localStorage está lleno, TODAS las escrituras
// posteriores fallan en silencio (macro, HWM, precios manuales, audit trail) y
// el motor trabaja con estado viejo. Se libera espacio antes del primer render.
const storage = ensureStorageHeadroom();
if (storage.pruned.length > 0) {
  console.info(
    `[Storage] liberado ${storage.before - storage.after} caracteres — ${storage.pruned.join(", ")}`,
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
