/** Rename 对话框的 "Search in comments and strings"（Python）：默认关闭，记住上次的选择，同 PyCharm。 */
const KEY = "openidea.rename.searchInComments";

export function searchInCommentsAvailable(path: string): boolean {
  return /\.pyi?$/i.test(path);
}

export function searchInComments(): boolean {
  return localStorage.getItem(KEY) === "true";
}

export function setSearchInComments(on: boolean) {
  localStorage.setItem(KEY, String(on));
}
