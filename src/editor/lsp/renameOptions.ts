/** Rename 对话框的 "Search in comments and strings"（Python）：默认关闭，记住上次的选择，同 PyCharm。 */
const KEY = "openidea.rename.searchInComments";
/** Rename 对话框的 "Search for text occurrences"（项目中的非代码文件）：默认关闭，记住上次的选择，同 PyCharm。 */
const TEXT_OCCURRENCES_KEY = "openidea.rename.searchForTextOccurrences";

export function searchInCommentsAvailable(path: string): boolean {
  return /\.pyi?$/i.test(path);
}

export function searchInComments(): boolean {
  return localStorage.getItem(KEY) === "true";
}

export function setSearchInComments(on: boolean) {
  localStorage.setItem(KEY, String(on));
}

export function searchForTextOccurrences(): boolean {
  return localStorage.getItem(TEXT_OCCURRENCES_KEY) === "true";
}

export function setSearchForTextOccurrences(on: boolean) {
  localStorage.setItem(TEXT_OCCURRENCES_KEY, String(on));
}
