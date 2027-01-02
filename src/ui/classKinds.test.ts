import { afterEach, describe, expect, it } from "vitest";
import { renderHook } from "@testing-library/react";
import { resetClassKinds, seedClassKinds, useClassKind } from "./classKinds";
import { classKindIcon } from "./filePresentation";

afterEach(() => resetClassKinds());

describe("class kind icons", () => {
  it("maps each declared class type to its node icon", () => {
    expect(classKindIcon("class")).toBe("class");
    expect(classKindIcon("interface")).toBe("interface");
    expect(classKindIcon("enum")).toBe("enum");
    expect(classKindIcon("annotation")).toBe("annotation");
    expect(classKindIcon("abstractClass")).toBe("class-abstract");
    expect(classKindIcon(null)).toBeNull();
  });

  it("returns the cached kind for a path", () => {
    const dispose = seedClassKinds([["/m2/api.jar!/API.class", "interface"]]);
    const { result } = renderHook(() => useClassKind("/m2/api.jar!/API.class"));
    expect(result.current).toBe("interface");
    dispose();
  });
});
