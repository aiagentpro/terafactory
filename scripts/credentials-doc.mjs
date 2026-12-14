// Writes docs/credentials.md from the tables the doctor and Connections read.
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { credentialsMarkdown } from "../cli/src/config/credentials-reference.ts";

writeFileSync(resolve(import.meta.dirname, "../docs/credentials.md"), `${credentialsMarkdown()}\n`);
