/* @refresh reload */
import { render } from "@solidjs/web";
import "./styles/tokens.css";
import "./styles/shell.css";
import "./styles/terminal.css";
import "./styles/orca.css";
import App from "./App";

render(() => <App />, document.getElementById("root")!);
