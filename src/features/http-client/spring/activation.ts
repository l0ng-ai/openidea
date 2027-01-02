/** Spring Web, JAX-RS and Feign in Java and Kotlin editors; loads with the first of them. */
import { registerEditorContribution } from "@/editor/api";
import { registerMenuGroup } from "@/workbench/contributions";
import { menuGroupItems, springEditorExtension } from "./editor";
import { registerJavaJson } from "./javaJson";
import { feignEditorExtension, feignMenuItems, registerFeignNavigation } from "./feignNavigation";

export function activate(): () => void {
  const disposers = [
    registerJavaJson(),
    registerFeignNavigation(),
    registerEditorContribution({ id: "http.spring", order: 57, extensions: springEditorExtension }),
    registerEditorContribution({ id: "http.feign", order: 59, extensions: feignEditorExtension }),
    registerMenuGroup({
      id: "http.spring",
      menus: ["editor"],
      order: 40,
      items: (_menu, ctx) => [...menuGroupItems(ctx), ...feignMenuItems(ctx)],
    }),
  ];
  return () => disposers.reverse().forEach((dispose) => dispose());
}
