import { pathsFromEnv } from "../../src/definition.ts";
import { testAgent, threeSteps, wake } from "../helpers.ts";

const entry = await wake(pathsFromEnv(), testAgent({ doneCheck: "test -s effects.log" }), threeSteps);
console.log(JSON.stringify(entry));
process.exit(0);
