import { createRoot } from "react-dom/client";
import { SAMPLE_ESSAY } from "../lib/sample";
import { App, engine } from "./app";

createRoot(document.getElementById("root")!).render(<App />);

// Console access for testing: proveit.start({ essay: SAMPLE_ESSAY, textOnly: true }), proveit.sendText("...").
Object.assign(window, { proveit: engine, SAMPLE_ESSAY });
