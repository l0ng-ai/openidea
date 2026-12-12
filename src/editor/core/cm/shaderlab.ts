/**
 * HLSL (`.hlsl`, `.cginc`, `.compute`) and Unity ShaderLab (`.shader`): ShaderLab's declarative
 * outer syntax, with its `HLSLPROGRAM` / `CGPROGRAM` blocks highlighted by the same HLSL mode.
 */
import { StreamLanguage, type StreamParser, type StringStream } from "@codemirror/language";
import { clike } from "@codemirror/legacy-modes/mode/clike";

function words(list: string): Record<string, true> {
  return Object.fromEntries(list.split(" ").map((word) => [word, true]));
}

/** `float`, `float3`, `float4x4`, … for every HLSL scalar type. */
const SCALARS = "bool int uint dword half fixed float double min16float min10float min16int min12int min16uint";
const TYPES = [
  "void string",
  ...SCALARS.split(" ").flatMap((scalar) => [
    scalar,
    ...[1, 2, 3, 4].flatMap((rows) => [`${scalar}${rows}`, ...[1, 2, 3, 4].map((cols) => `${scalar}${rows}x${cols}`)]),
  ]),
  "vector matrix Buffer RWBuffer ByteAddressBuffer RWByteAddressBuffer StructuredBuffer",
  "RWStructuredBuffer AppendStructuredBuffer ConsumeStructuredBuffer ConstantBuffer",
  "Texture1D Texture1DArray Texture2D Texture2DArray Texture2DMS Texture2DMSArray Texture3D",
  "TextureCube TextureCubeArray RWTexture1D RWTexture1DArray RWTexture2D RWTexture2DArray RWTexture3D",
  "sampler sampler1D sampler2D sampler3D samplerCUBE sampler2D_float sampler2D_half sampler2DArray",
  "SamplerState SamplerComparisonState InputPatch OutputPatch PointStream LineStream TriangleStream",
].join(" ");

const INTRINSICS =
  "abort abs acos all any asfloat asin asint asuint atan atan2 ceil clamp clip cos cosh countbits cross " +
  "ddx ddx_coarse ddx_fine ddy ddy_coarse ddy_fine degrees determinant distance dot exp exp2 faceforward " +
  "firstbithigh firstbitlow floor fma fmod frac frexp fwidth isfinite isinf isnan ldexp length lerp lit " +
  "log log10 log2 mad max min modf mul noise normalize pow radians rcp reflect refract reversebits round " +
  "rsqrt saturate sign sin sincos sinh smoothstep sqrt step tan tanh transpose trunc tex2D tex2Dbias " +
  "tex2Dgrad tex2Dlod tex2Dproj tex3D texCUBE texCUBElod AllMemoryBarrier AllMemoryBarrierWithGroupSync " +
  "DeviceMemoryBarrier DeviceMemoryBarrierWithGroupSync GroupMemoryBarrier GroupMemoryBarrierWithGroupSync " +
  "InterlockedAdd InterlockedAnd InterlockedCompareExchange InterlockedCompareStore InterlockedExchange " +
  "InterlockedMax InterlockedMin InterlockedOr InterlockedXor";

const SEMANTIC =
  /^(?:SV_\w+|(?:POSITION|NORMAL|TANGENT|BINORMAL|TEXCOORD|COLOR|BLENDWEIGHT|BLENDINDICES|PSIZE|VPOS|VFACE)\d*)$/;

/** The fields of the legacy C-like mode's state that this file reads. */
interface HlslState {
  tokenize: unknown;
  startOfLine: boolean;
}

/** A preprocessor line, continued by a trailing backslash; a trailing comment stays a comment. */
function directive(stream: StringStream, state: HlslState): string {
  while (!stream.eol() && !stream.match(/^\/[/*]/, false)) stream.next();
  state.tokenize = stream.eol() && stream.string.endsWith("\\") ? directive : null;
  return "meta";
}

const base = clike({
  name: "hlsl",
  keywords: words(
    "break case cbuffer centroid class column_major const continue default discard do else export extern " +
      "for globallycoherent groupshared if in inline inout interface linear namespace nointerpolation " +
      "noperspective out packoffset precise register return row_major sample shared snorm static struct " +
      "switch tbuffer typedef uniform unorm volatile while",
  ),
  types: words(TYPES),
  builtin: words(INTRINSICS),
  blockKeywords: words("cbuffer class do else for if interface namespace struct switch tbuffer while"),
  atoms: words("true false NULL"),
  hooks: {
    "#": (stream: StringStream, state: HlslState) => (state.startOfLine ? directive(stream, state) : false),
  },
});

const hlslParser: StreamParser<HlslState> = {
  ...(base as StreamParser<HlslState>),
  token(stream, state) {
    const style = base.token(stream, state);
    // Built-in types, coloured as C's `float` is.
    if (style === "type") return "typeName.standard";
    if (style !== "variable") return style;
    // The legacy mode has no function names or semantics (`: SV_Target`).
    if (SEMANTIC.test(stream.current())) return "meta";
    return stream.match(/^\s*\(/, false) ? "variableName.function" : style;
  },
};

export const hlslLanguage = StreamLanguage.define(hlslParser);

// ShaderLab keywords and values are case-insensitive.
const KEYWORDS = new Set(
  (
    "shader properties subshader pass category tags lod name usepass grabpass fallback customeditor " +
    "customeditorforrenderpipeline dependency packagerequirements hlslsupport cull zwrite ztest zclip " +
    "blend blendop colormask offset alphatomask conservative stencil ref readmask writemask comp fail " +
    "zfail compfront passfront failfront zfailfront compback passback failback zfailback lighting " +
    "material settexture combine constantcolor diffuse ambient specular shininess emission fog mode " +
    "color alphatest separatespecular colormaterial bindchannels bind"
  ).split(" "),
);
const PROPERTY_TYPES = new Set("range float int integer color vector cube cubearray any rect".split(" "));
const VALUES = new Set(
  (
    "off on back front true false zero one srccolor srcalpha dstcolor dstalpha oneminussrccolor " +
    "oneminussrcalpha oneminusdstcolor oneminusdstalpha less greater lequal gequal equal notequal always " +
    "never keep replace incrsat decrsat invert incrwrap decrwrap add sub revsub min max global"
  ).split(" "),
);

interface ShaderLabState {
  /** Set between `HLSLPROGRAM` / `CGPROGRAM` (or `…INCLUDE`) and its end. */
  hlsl: HlslState | null;
  inComment: boolean;
  depth: number;
  /** Indentation of the line that opened the HLSL block. */
  base: number;
}

function comment(stream: StringStream, state: ShaderLabState): string {
  if (stream.skipTo("*/")) {
    stream.pos += 2;
    state.inComment = false;
  } else {
    stream.skipToEnd();
  }
  return "comment";
}

export const shaderLabParser: StreamParser<ShaderLabState> = {
  name: "shaderlab",
  startState: () => ({ hlsl: null, inComment: false, depth: 0, base: 0 }),
  // The default copy would share the nested HLSL state between lines.
  copyState: (state) => ({ ...state, hlsl: state.hlsl && { ...state.hlsl } }),
  token(stream, state) {
    if (state.hlsl) {
      // `tokenize` is set inside a comment or string, where the end word is just text.
      if (!state.hlsl.tokenize && stream.match(/^END(?:HLSL|CG)\b/)) {
        state.hlsl = null;
        return "keyword";
      }
      return hlslParser.token(stream, state.hlsl);
    }
    if (state.inComment) return comment(stream, state);
    if (stream.eatSpace()) return null;
    if (stream.match("//")) {
      stream.skipToEnd();
      return "comment";
    }
    if (stream.match("/*")) {
      state.inComment = true;
      return comment(stream, state);
    }
    if (stream.match(/^(?:HLSL|CG)(?:PROGRAM|INCLUDE)\b/)) {
      state.hlsl = hlslParser.startState!(stream.indentUnit);
      state.base = stream.indentation();
      return "keyword";
    }
    if (stream.match(/^"(?:[^"\\]|\\.)*"?/)) return "string";
    // `[_Cull]` reads a property; `[MainTex]`, `[Toggle(_X)]` are property attributes.
    if (stream.match(/^\[_\w*\]/)) return "variableName";
    if (stream.match(/^\[[A-Za-z]\w*(?:\([^)\]]*\))?\]/)) return "meta";
    if (stream.match(/^(?:2DArray|2D|3D)\b/i)) return "typeName";
    if (stream.match(/^-?(?:\d+\.?\d*|\.\d+)/)) return "number";
    const word = (stream.match(/^[A-Za-z_]\w*/) as RegExpMatchArray | null)?.[0].toLowerCase();
    if (word) {
      if (KEYWORDS.has(word)) return "keyword";
      if (PROPERTY_TYPES.has(word)) return "typeName";
      return VALUES.has(word) ? "atom" : "variableName";
    }
    const ch = stream.next();
    if (ch === "{") state.depth++;
    else if (ch === "}") state.depth--;
    return null;
  },
  indent(state, textAfter, context) {
    if (state.hlsl) {
      if (/^\s*END(?:HLSL|CG)\b/.test(textAfter)) return state.base;
      return Math.max(hlslParser.indent!(state.hlsl, textAfter, context) ?? state.base, state.base);
    }
    return Math.max(0, state.depth - (/^\s*\}/.test(textAfter) ? 1 : 0)) * context.unit;
  },
  languageData: {
    commentTokens: { line: "//", block: { open: "/*", close: "*/" } },
    indentOnInput: /^\s*(?:\}|END(?:HLSL|CG))$/,
  },
};

export const shaderLabLanguage = StreamLanguage.define(shaderLabParser);
