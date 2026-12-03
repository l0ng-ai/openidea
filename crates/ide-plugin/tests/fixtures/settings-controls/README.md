# Settings controls fixture (API 1.20)

A declarative plugin (no code) whose settings page uses every control of API 1.20:

- `density`: a segmented control whose options have labels, a hint and light/dark icons;
- `rowHeight`: an integer slider shown only while `density` is `custom` (`when` … `equals`);
- `folders`: radio buttons with a hint under each option;
- `folderColor`: a `#rrggbb` colour shown only for some `folders` values (`when` … `in`);
- `packs`: a checkbox list of a string list's `enum`, with an option icon;
- `opacity`: a number slider with a fractional `step`;
- `arrows`: an ordinary drop-down that shows `enumOptions` labels instead of the values.

`locales/zh-CN.json` translates the titles and option labels. Install or link this
directory with `openidea-plugin link` and open Settings › Plugins › Settings Controls.
