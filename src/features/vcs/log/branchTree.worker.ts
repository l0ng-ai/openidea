import { buildLogTree, type LogTreeInput } from "./branchTree";

self.onmessage = (event: MessageEvent<LogTreeInput>) => self.postMessage(buildLogTree(event.data));
