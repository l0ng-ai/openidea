import { call, commands } from "@/platform/ipc";
import type { SourceReader } from "./request";

export const sourceReader: SourceReader = {
  read: async (path) => {
    try {
      return await call(commands.fsReadText(path));
    } catch {
      return null;
    }
  },
  filesNamed: (name) => call(commands.findFilesNamed(name)),
};
