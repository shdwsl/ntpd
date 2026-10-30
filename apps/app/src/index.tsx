/* @refresh reload */
import { render } from "solid-js/web";
import App from "./App";
import { followSystemAppearance } from "./theme";
import "./styles.css";

followSystemAppearance();
render(() => <App />, document.getElementById("root") as HTMLElement);
