import type { CocosProjectInfo } from "@/bindings";
import config from "../../crates/ide-workspace/src/cocos.json";

export const cocos: CocosProjectInfo = {
  editorVersion: "3.8.8",
  assetRoot: config.assetRoot,
  metaSuffix: config.metaSuffix,
  generatedDirs: config.generatedDirs,
  hasTypes: true,
};
