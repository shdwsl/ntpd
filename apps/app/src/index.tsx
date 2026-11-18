/* @refresh reload */
import { render } from "solid-js/web";
import App from "./App";
import { followSystemAppearance } from "./theme";
import { configureViewport } from "./viewport";
import "./styles.css";

configureViewport();
followSystemAppearance();
render(() => <App />, document.getElementById("root") as HTMLElement);
