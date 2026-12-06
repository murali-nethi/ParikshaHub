import { createRoot } from "react-dom/client";
import "./style.css";
import { StrictMode } from "react";
import App from "./App.js";

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);

