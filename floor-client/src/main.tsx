// Entry point of the floor client bundle (scripts/build-floor.ts).

import { render } from "preact";
import { App } from "./components/App.tsx";
import { installStepUp } from "./step-up.ts";

installStepUp();
const root = document.getElementById("app");
if (root) render(<App />, root);
