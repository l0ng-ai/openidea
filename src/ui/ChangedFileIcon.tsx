import { fileIconName, Icon } from "./icons";
import { useFilePresentation } from "./filePresentation";
import { basename } from "@/platform/project";

/**
 * Icon of a file in a list of changes. While the file is in the working tree, at the absolute
 * `path`, it is the one the Project tree shows (Java and Kotlin declarations, Spring config);
 * without a `path`, the one of its type.
 */
export function ChangedFileIcon({
  path,
  name = basename(path ?? ""),
  size = 16,
  className,
}: {
  path: string | null;
  name?: string;
  size?: number;
  className?: string;
}) {
  const { icon } = useFilePresentation(path ?? "");
  return <Icon name={path ? icon : fileIconName(name)} size={size} className={className} />;
}
