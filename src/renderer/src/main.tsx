/* @refresh reload */
import { render } from "@solidjs/web";
import "katex/dist/katex.min.css";
import "./styles/tokens.css";
import "./styles/shell.css";
import "./styles/terminal.css";
import "./styles/orca.css";
import App from "./App";
import { initTransport } from "./transport";

initTransport();
render(() => <App />, document.getElementById("root")!);
