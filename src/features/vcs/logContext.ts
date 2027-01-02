import { createContext } from "react";
import type { LogOptions } from "./logOptions";

export const LogIdContext = createContext<string | null>(null);
export const LogOptionsContext = createContext<LogOptions | null>(null);
/** True while a row's commit hover card is open: duplicated native tooltips under it are dropped. */
export const CommitHoverCardContext = createContext(false);
