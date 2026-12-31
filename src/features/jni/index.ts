/** Java `native` methods ↔ C++ JNI implementations. */
import { activateForLanguages } from "@/editor/languageActivation";

const LANGUAGES = ["java", "c", "cpp", "objective-c", "objective-cpp"];

export const activate = () => activateForLanguages("jni", LANGUAGES, () => import("./navigation"));
