import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { getIndentation, indentUnit } from "@codemirror/language";
import { classHighlighter, highlightTree } from "@lezer/highlight";
import { completedSyntaxTree } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "./languages";

async function load(mode: string, source: string) {
  const support = await loadSupport(findLanguageDescription(mode, "")!);
  return EditorState.create({ doc: source, extensions: [support!, indentUnit.of("    ")] });
}

async function tokens(mode: string, source: string) {
  const state = await load(mode, source);
  const result: Record<string, string> = {};
  highlightTree(completedSyntaxTree(state), classHighlighter, (from, to, style) => {
    result[source.slice(from, to)] = style;
  });
  return result;
}

const SHADER = `Shader "Demo/Unlit"
{
    Properties { [MainTex] _MainTex ("Texture", 2D) = "white" {} }
    SubShader
    {
        Cull Off
        Pass
        {
            HLSLPROGRAM
            #pragma vertex vert // entry
            float4 frag() : SV_Target {
                /* ENDHLSL is only text here */
                return saturate(1.0);
            }
            ENDHLSL
        }
    }
    Fallback Off
}
`;

describe("HLSL mode", () => {
  it("highlights types, keywords, intrinsics, semantics, functions and directives", async () => {
    const out = await tokens(
      "HLSL",
      '#include "Common.hlsl"\ncbuffer C { float4x4 _M; };\nfloat4 f(float3 p) : SV_Target { return mul(_M, p); }',
    );
    expect(out['#include "Common.hlsl"']).toBe("tok-meta");
    expect(out.cbuffer).toBe("tok-keyword");
    expect(out.float4x4).toContain("tok-typeName");
    expect(out.return).toBe("tok-keyword");
    expect(out.SV_Target).toBe("tok-meta");
    expect(out.f).toContain("tok-variableName");
  });
});

describe("ShaderLab mode", () => {
  it("highlights ShaderLab outside and HLSL inside the program blocks", async () => {
    const out = await tokens("ShaderLab", SHADER);
    expect(out.Shader).toBe("tok-keyword");
    expect(out['"Demo/Unlit"']).toBe("tok-string");
    expect(out["[MainTex]"]).toBe("tok-meta");
    expect(out["2D"]).toBe("tok-typeName");
    expect(out.Off).toBe("tok-atom");
    expect(out.HLSLPROGRAM).toBe("tok-keyword");
    expect(out["// entry"]).toBe("tok-comment");
    expect(out.float4).toContain("tok-typeName");
    expect(out["/* ENDHLSL is only text here */"]).toBe("tok-comment");
    expect(out.ENDHLSL).toBe("tok-keyword");
    expect(out.Fallback).toBe("tok-keyword");
  });

  it("indents ShaderLab by braces and HLSL relative to its block", async () => {
    const state = await load("ShaderLab", SHADER);
    const indent = (text: string) => getIndentation(state, SHADER.indexOf(text));
    expect(indent("Cull Off")).toBe(8);
    expect(indent("float4 frag")).toBe(12);
    expect(indent("return saturate")).toBe(16);
    expect(indent("ENDHLSL\n")).toBe(12);
  });
});
