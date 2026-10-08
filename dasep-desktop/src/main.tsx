import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { setupDesktopBehaviors } from "./desktop";
import "./styles/variables.scss";
import "./styles/base.scss";

setupDesktopBehaviors();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);