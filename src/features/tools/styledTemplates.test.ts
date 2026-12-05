import { describe, expect, it } from "vitest";
import { importsStyled } from "./styledTemplates";

describe("importsStyled", () => {
  it("spots styled-components and emotion imports in scripts", () => {
    expect(importsStyled("/p/a.tsx", 'import styled from "styled-components";')).toBe(true);
    expect(importsStyled("/p/a.js", "import { css } from '@emotion/react'")).toBe(true);
    expect(importsStyled("/p/a.ts", 'import styled from "@emotion/styled";')).toBe(true);
    expect(importsStyled("/p/a.ts", 'import { cache } from "@emotion/cache";')).toBe(false);
    expect(importsStyled("/p/a.css", 'from "styled-components"')).toBe(false);
    expect(importsStyled("/p/a.ts", null)).toBe(false);
  });
});
