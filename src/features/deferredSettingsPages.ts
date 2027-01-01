import { activateSettingsPages as accountPages } from "./account/settingsPages";
import { activateSettingsPages as githubPages } from "./github/settingsPages";
import { activateSettingsPages as templatesPages } from "./templates/settingsPages";
import { activateSettingsPages as todoPages } from "./todo/settingsPages";
import { activateSettingsPages as toolsPages } from "./tools/settingsPages";
import { activateSettingsPages as vimPages } from "./vim/settingsPages";

// The phone and the standalone Settings window need these pages without starting
// their features' tool windows, editor extensions or background services.
export const deferredSettingsPages: Array<[string, () => () => void]> = [
  ["templates.settings", templatesPages],
  ["todo.settings", todoPages],
  ["tools.settings", toolsPages],
  ["vim.settings", vimPages],
  ["github.settings", githubPages],
  ["account.settings", accountPages],
];
