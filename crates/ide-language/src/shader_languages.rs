//! ShaderLab and HLSL: built-in completion, hover, outline and `#include` data.
//!
//! Neither language starts a language server: the editor highlights them with
//! its own modes, and the IDE answers the small, stable vocabulary Unity
//! shaders use from the tables below. Everything here is pure so the
//! editing-path providers stay fast and testable.

use crate::syntax::lines::LineIndex;
use ide_core::{OutlineItem, Range, SymbolKind};

pub const SHADERLAB: &str = "shaderlab";
pub const HLSL: &str = "hlsl";

/// The icon family of a completion or hover entry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UnityKind {
    Keyword,
    Type,
    Function,
    Variable,
    Property,
}

/// One documented ShaderLab or HLSL name.
pub struct SymbolDoc {
    pub name: &'static str,
    pub kind: UnityKind,
    /// Shown right of the name in the completion list and in the hover title.
    pub category: &'static str,
    /// One or two sentences of Markdown.
    pub docs: &'static str,
}

const fn keyword(name: &'static str, docs: &'static str) -> SymbolDoc {
    SymbolDoc { name, kind: UnityKind::Keyword, category: "ShaderLab keyword", docs }
}

const fn shader_value(name: &'static str, docs: &'static str) -> SymbolDoc {
    SymbolDoc { name, kind: UnityKind::Keyword, category: "ShaderLab value", docs }
}

const fn property_type(name: &'static str, docs: &'static str) -> SymbolDoc {
    SymbolDoc { name, kind: UnityKind::Type, category: "ShaderLab property type", docs }
}

const fn hlsl_keyword(name: &'static str, docs: &'static str) -> SymbolDoc {
    SymbolDoc { name, kind: UnityKind::Keyword, category: "HLSL keyword", docs }
}

const fn hlsl_type(name: &'static str, docs: &'static str) -> SymbolDoc {
    SymbolDoc { name, kind: UnityKind::Type, category: "HLSL type", docs }
}

const fn intrinsic(name: &'static str, docs: &'static str) -> SymbolDoc {
    SymbolDoc { name, kind: UnityKind::Function, category: "HLSL intrinsic", docs }
}

const fn unity_function(name: &'static str, docs: &'static str) -> SymbolDoc {
    SymbolDoc { name, kind: UnityKind::Function, category: "Unity shader function", docs }
}

const fn unity_variable(name: &'static str, docs: &'static str) -> SymbolDoc {
    SymbolDoc { name, kind: UnityKind::Variable, category: "Unity built-in shader variable", docs }
}

const fn unity_macro(name: &'static str, docs: &'static str) -> SymbolDoc {
    SymbolDoc { name, kind: UnityKind::Keyword, category: "Unity shader macro", docs }
}

const SHADERLAB_TABLE: &[SymbolDoc] = &[
    keyword("Shader", "Starts a ShaderLab file: `Shader \"Name\" { ... }`."),
    keyword("Properties", "Declares the material properties shown in the Inspector."),
    keyword("SubShader", "A render-pass group chosen for the current platform."),
    keyword("Pass", "One draw pass inside a SubShader."),
    keyword("Category", "Groups SubShaders that share state and tags."),
    keyword("Tags", "Key/value render tags such as `RenderType` and `Queue`."),
    keyword("Name", "Names a pass, e.g. for `UsePass`."),
    keyword("Fallback", "Shader used when this one is unsupported."),
    keyword("UsePass", "Reuses a pass from another shader."),
    keyword("GrabPass", "Copies the current screen into a texture."),
    keyword("CustomEditor", "Names the material Inspector a shader uses."),
    keyword("CustomEditorForRenderPipeline", "Names the Inspector for one render pipeline."),
    keyword("Dependency", "Records an extra shader dependency for the build."),
    keyword("PackageRequirements", "Declares the packages this shader needs."),
    keyword("LOD", "Shader level of detail."),
    keyword("Cull", "`Back`, `Front` or `Off` face culling."),
    keyword("ZWrite", "Enables or disables depth writes."),
    keyword("ZTest", "Depth comparison function."),
    keyword("ZClip", "Enables or disables clip-space depth clipping."),
    keyword("Offset", "Depth offset for polygons (`Offset factor, units`)."),
    keyword("ColorMask", "Which colour channels a pass writes."),
    keyword("Blend", "Configures source and destination alpha blending."),
    keyword("BlendOp", "How blended source and destination colours combine."),
    keyword("AlphaToMask", "Writes coverage from the fragment alpha."),
    keyword("Conservative", "Rasterizes conservatively for visibility tests."),
    keyword("Stencil", "Starts a stencil state block."),
    keyword("Ref", "Reference value compared by the stencil test."),
    keyword("ReadMask", "Stencil bits read by the test."),
    keyword("WriteMask", "Stencil bits written by the test."),
    keyword("Comp", "Stencil comparison function."),
    keyword("Fail", "Stencil operation when the test fails."),
    keyword("ZFail", "Stencil operation when the depth test fails."),
    keyword("CompFront", "Stencil comparison for front faces."),
    keyword("CompBack", "Stencil comparison for back faces."),
    keyword("PassFront", "Stencil pass operation for front faces."),
    keyword("PassBack", "Stencil pass operation for back faces."),
    keyword("FailFront", "Stencil fail operation for front faces."),
    keyword("FailBack", "Stencil fail operation for back faces."),
    keyword("ZFailFront", "Stencil z-fail operation for front faces."),
    keyword("ZFailBack", "Stencil z-fail operation for back faces."),
    keyword("Lighting", "Turns on legacy fixed-function lighting."),
    keyword("Material", "Legacy fixed-function material settings."),
    keyword("SetTexture", "Legacy fixed-function texture stage."),
    keyword("Combine", "Legacy texture-combine equation."),
    keyword("ConstantColor", "Constant colour in a legacy texture stage."),
    keyword("SeparateSpecular", "Separates the specular colour in legacy lighting."),
    keyword("ColorMaterial", "Legacy per-vertex material colour."),
    keyword("Fog", "Legacy fixed-function fog mode."),
    keyword("Mode", "A legacy fog or blend mode."),
    keyword("AlphaTest", "Legacy alpha cutoff test."),
    keyword("BindChannels", "Legacy vertex-to-texture channel mapping."),
    keyword("Bind", "One entry of a `BindChannels` block."),
    keyword("CGPROGRAM", "Starts an HLSL block in a ShaderLab file."),
    keyword("ENDCG", "Ends a CGPROGRAM block."),
    keyword("HLSLPROGRAM", "Starts an HLSL block that is not preprocessed by Unity's CG includes."),
    keyword("ENDHLSL", "Ends an HLSLPROGRAM block."),
    keyword("CGINCLUDE", "HLSL code shared by later passes and ended by ENDCGINCLUDE."),
    keyword("ENDCGINCLUDE", "Ends a CGINCLUDE block."),
    keyword("HLSLINCLUDE", "HLSL code shared by later passes and ended by ENDHLSLINCLUDE."),
    keyword("ENDHLSLINCLUDE", "Ends an HLSLINCLUDE block."),
    keyword("GLSLPROGRAM", "Starts a GLSL block for OpenGL platforms."),
    keyword("ENDGLSL", "Ends a GLSLPROGRAM block."),
    shader_value("Off", "Disables the setting, e.g. `Cull Off`."),
    shader_value("On", "Enables the setting."),
    shader_value("Back", "Culls back faces."),
    shader_value("Front", "Culls front faces."),
    shader_value("True", "Boolean true in a ShaderLab state."),
    shader_value("False", "Boolean false in a ShaderLab state."),
    shader_value("Zero", "Blend factor 0."),
    shader_value("One", "Blend factor 1."),
    shader_value("SrcColor", "Blend factor: the source colour."),
    shader_value("SrcAlpha", "Blend factor: the source alpha."),
    shader_value("DstColor", "Blend factor: the destination colour."),
    shader_value("DstAlpha", "Blend factor: the destination alpha."),
    shader_value("OneMinusSrcColor", "Blend factor: 1 minus the source colour."),
    shader_value("OneMinusSrcAlpha", "Blend factor: 1 minus the source alpha."),
    shader_value("OneMinusDstColor", "Blend factor: 1 minus the destination colour."),
    shader_value("OneMinusDstAlpha", "Blend factor: 1 minus the destination alpha."),
    shader_value("Less", "Comparison: less than."),
    shader_value("Greater", "Comparison: greater than."),
    shader_value("LEqual", "Comparison: less than or equal."),
    shader_value("GEqual", "Comparison: greater than or equal."),
    shader_value("Equal", "Comparison: equal."),
    shader_value("NotEqual", "Comparison: not equal."),
    shader_value("Always", "Comparison: always passes."),
    shader_value("Never", "Comparison: never passes."),
    shader_value("Keep", "Stencil operation: keep the current value."),
    shader_value("Replace", "Stencil operation: replace with the reference value."),
    shader_value("IncrSat", "Stencil operation: increment, clamped."),
    shader_value("DecrSat", "Stencil operation: decrement, clamped."),
    shader_value("Invert", "Stencil operation: invert the bits."),
    shader_value("IncrWrap", "Stencil operation: increment, wrapping."),
    shader_value("DecrWrap", "Stencil operation: decrement, wrapping."),
    shader_value("Add", "Blend equation: source plus destination."),
    shader_value("Sub", "Blend equation: destination minus source."),
    shader_value("RevSub", "Blend equation: source minus destination."),
    shader_value("Min", "Blend equation: the smaller colour."),
    shader_value("Max", "Blend equation: the larger colour."),
    shader_value("Global", "Marks a shader property as a global shader variable."),
    property_type("Range", "A slider property: `Range(min, max)`."),
    property_type("Float", "A floating-point material property."),
    property_type("Int", "An integer material property."),
    property_type("Integer", "An integer material property."),
    property_type("Color", "An RGBA colour material property."),
    property_type("Vector", "A four-component material property."),
    property_type("Cube", "A cube-map material property."),
    property_type("2D", "A 2D texture material property."),
    property_type("3D", "A 3D texture material property."),
    property_type("2DArray", "A 2D texture array material property."),
    property_type("CubeArray", "A cube-map array material property."),
    property_type("Any", "A texture property that accepts any dimension."),
];

const HLSL_KEYWORDS: &[SymbolDoc] = &[
    hlsl_keyword("break", "Leaves the innermost loop or switch."),
    hlsl_keyword("case", "A switch label."),
    hlsl_keyword("cbuffer", "Declares a constant buffer."),
    hlsl_keyword("centroid", "Interpolates at the pixel centroid."),
    hlsl_keyword("class", "Declares a class (HLSL 2021)."),
    hlsl_keyword("column_major", "Stores matrices column by column."),
    hlsl_keyword("const", "The value cannot be written."),
    hlsl_keyword("continue", "Skips to the next loop iteration."),
    hlsl_keyword("default", "The fallback switch label."),
    hlsl_keyword("discard", "Drops the current fragment."),
    hlsl_keyword("do", "A do-while loop."),
    hlsl_keyword("else", "The alternative branch of an if."),
    hlsl_keyword("export", "Exports a function or variable from a library."),
    hlsl_keyword("extern", "The definition is elsewhere."),
    hlsl_keyword("for", "A counted loop."),
    hlsl_keyword("globallycoherent", "Makes an unordered-access resource globally coherent."),
    hlsl_keyword("groupshared", "Memory shared by a compute-shader group."),
    hlsl_keyword("if", "A conditional branch."),
    hlsl_keyword("in", "An input parameter."),
    hlsl_keyword("inline", "Suggests inlining the function."),
    hlsl_keyword("inout", "An input and output parameter."),
    hlsl_keyword("interface", "Declares an interface (HLSL 2021)."),
    hlsl_keyword("linear", "Interpolates without perspective correction."),
    hlsl_keyword("namespace", "Declares a namespace."),
    hlsl_keyword("nointerpolation", "Passes the provoking vertex value without interpolation."),
    hlsl_keyword("noperspective", "Interpolates linearly in screen space."),
    hlsl_keyword("out", "An output parameter."),
    hlsl_keyword("packoffset", "Places a constant-buffer member at a byte offset."),
    hlsl_keyword("precise", "Prevents optimizations that change the result."),
    hlsl_keyword("register", "Pins a resource or constant to a register."),
    hlsl_keyword("return", "Returns from the function."),
    hlsl_keyword("row_major", "Stores matrices row by row."),
    hlsl_keyword("sample", "Interpolates at the sample position."),
    hlsl_keyword("shared", "Shared memory or a shared resource."),
    hlsl_keyword("snorm", "Signed normalized storage."),
    hlsl_keyword("static", "A function-local static or module-scope value."),
    hlsl_keyword("struct", "Declares a structure."),
    hlsl_keyword("switch", "Selects a branch by value."),
    hlsl_keyword("tbuffer", "Declares a texture buffer."),
    hlsl_keyword("typedef", "Declares a type alias."),
    hlsl_keyword("uniform", "A value constant across the draw."),
    hlsl_keyword("unorm", "Unsigned normalized storage."),
    hlsl_keyword("volatile", "The value can change outside the code."),
    hlsl_keyword("while", "A conditional loop."),
    hlsl_keyword("true", "Boolean true."),
    hlsl_keyword("false", "Boolean false."),
    hlsl_keyword("NULL", "The null value."),
];

const HLSL_TYPES: &[SymbolDoc] = &[
    hlsl_type("void", "No value."),
    hlsl_type("bool", "A Boolean scalar."),
    hlsl_type("int", "A 32-bit signed integer."),
    hlsl_type("uint", "A 32-bit unsigned integer."),
    hlsl_type("dword", "An unsigned 32-bit integer."),
    hlsl_type("half", "A 16-bit floating-point scalar."),
    hlsl_type("float", "A 32-bit floating-point scalar."),
    hlsl_type("double", "A 64-bit floating-point scalar."),
    hlsl_type("fixed", "A low-precision floating-point scalar (legacy CG)."),
    hlsl_type("string", "A string, for effects and tools."),
    hlsl_type("vector", "A vector of the given size."),
    hlsl_type("matrix", "A matrix of the given dimensions."),
    hlsl_type("min16float", "At least 16-bit floating point."),
    hlsl_type("min10float", "At least 10-bit floating point."),
    hlsl_type("min16int", "At least 16-bit signed integer."),
    hlsl_type("min12int", "At least 12-bit signed integer."),
    hlsl_type("min16uint", "At least 16-bit unsigned integer."),
    hlsl_type("bool2", "A two-component Boolean vector."),
    hlsl_type("bool3", "A three-component Boolean vector."),
    hlsl_type("bool4", "A four-component Boolean vector."),
    hlsl_type("int2", "A two-component integer vector."),
    hlsl_type("int3", "A three-component integer vector."),
    hlsl_type("int4", "A four-component integer vector."),
    hlsl_type("uint2", "A two-component unsigned integer vector."),
    hlsl_type("uint3", "A three-component unsigned integer vector."),
    hlsl_type("uint4", "A four-component unsigned integer vector."),
    hlsl_type("half2", "A two-component 16-bit float vector."),
    hlsl_type("half3", "A three-component 16-bit float vector."),
    hlsl_type("half4", "A four-component 16-bit float vector."),
    hlsl_type("float2", "A two-component float vector."),
    hlsl_type("float3", "A three-component float vector."),
    hlsl_type("float4", "A four-component float vector."),
    hlsl_type("double2", "A two-component double vector."),
    hlsl_type("double3", "A three-component double vector."),
    hlsl_type("double4", "A four-component double vector."),
    hlsl_type("fixed2", "A two-component low-precision vector (legacy CG)."),
    hlsl_type("fixed3", "A three-component low-precision vector (legacy CG)."),
    hlsl_type("fixed4", "A four-component low-precision vector (legacy CG)."),
    hlsl_type("float2x2", "A 2×2 float matrix."),
    hlsl_type("float3x3", "A 3×3 float matrix."),
    hlsl_type("float4x4", "A 4×4 float matrix."),
    hlsl_type("half2x2", "A 2×2 16-bit float matrix."),
    hlsl_type("half3x3", "A 3×3 16-bit float matrix."),
    hlsl_type("half4x4", "A 4×4 16-bit float matrix."),
    hlsl_type("fixed2x2", "A 2×2 low-precision matrix (legacy CG)."),
    hlsl_type("fixed3x3", "A 3×3 low-precision matrix (legacy CG)."),
    hlsl_type("fixed4x4", "A 4×4 low-precision matrix (legacy CG)."),
    hlsl_type("sampler", "A combined texture and sampler state."),
    hlsl_type("sampler1D", "A 1D texture sampler."),
    hlsl_type("sampler2D", "A 2D texture sampler."),
    hlsl_type("sampler3D", "A 3D texture sampler."),
    hlsl_type("samplerCUBE", "A cube-map sampler."),
    hlsl_type("sampler2D_float", "A full-precision 2D sampler (legacy CG)."),
    hlsl_type("sampler2D_half", "A half-precision 2D sampler (legacy CG)."),
    hlsl_type("sampler2DArray", "A 2D texture-array sampler."),
    hlsl_type("SamplerState", "A sampler state for a separately declared texture."),
    hlsl_type("SamplerComparisonState", "A sampler state for comparison sampling."),
    hlsl_type("Texture1D", "A 1D texture."),
    hlsl_type("Texture2D", "A 2D texture."),
    hlsl_type("Texture2DArray", "A 2D texture array."),
    hlsl_type("Texture2DMS", "A multisampled 2D texture."),
    hlsl_type("Texture3D", "A 3D texture."),
    hlsl_type("TextureCube", "A cube-map texture."),
    hlsl_type("TextureCubeArray", "A cube-map array."),
    hlsl_type("RWTexture1D", "A writable 1D texture."),
    hlsl_type("RWTexture2D", "A writable 2D texture."),
    hlsl_type("RWTexture2DArray", "A writable 2D texture array."),
    hlsl_type("RWTexture3D", "A writable 3D texture."),
    hlsl_type("Buffer", "A read-only typed buffer."),
    hlsl_type("RWBuffer", "A writable typed buffer."),
    hlsl_type("ByteAddressBuffer", "A read-only raw byte buffer."),
    hlsl_type("RWByteAddressBuffer", "A writable raw byte buffer."),
    hlsl_type("StructuredBuffer", "A read-only structured buffer."),
    hlsl_type("RWStructuredBuffer", "A writable structured buffer."),
    hlsl_type("AppendStructuredBuffer", "A structured buffer appended in a compute shader."),
    hlsl_type("ConsumeStructuredBuffer", "A structured buffer consumed in a compute shader."),
    hlsl_type("ConstantBuffer", "A typed constant buffer."),
];

const HLSL_INTRINSICS: &[SymbolDoc] = &[
    intrinsic("abs", "Absolute value."),
    intrinsic("acos", "Arc cosine, in radians."),
    intrinsic("all", "Whether every component is non-zero."),
    intrinsic("any", "Whether any component is non-zero."),
    intrinsic("asfloat", "Reinterprets the bits as a float."),
    intrinsic("asin", "Arc sine, in radians."),
    intrinsic("asint", "Reinterprets the bits as a signed integer."),
    intrinsic("asuint", "Reinterprets the bits as an unsigned integer."),
    intrinsic("atan", "Arc tangent."),
    intrinsic("atan2", "Arc tangent of `y / x`, with the quadrant."),
    intrinsic("ceil", "Rounds up to the nearest integer."),
    intrinsic("clamp", "Clamps to a range: `clamp(x, min, max)`."),
    intrinsic("clip", "Discards the fragment when any component is negative."),
    intrinsic("cos", "Cosine."),
    intrinsic("cosh", "Hyperbolic cosine."),
    intrinsic("countbits", "Number of set bits."),
    intrinsic("cross", "Cross product of two 3D vectors."),
    intrinsic("ddx", "Partial derivative along the screen's x axis."),
    intrinsic("ddy", "Partial derivative along the screen's y axis."),
    intrinsic("degrees", "Converts radians to degrees."),
    intrinsic("determinant", "Determinant of a square matrix."),
    intrinsic("distance", "Distance between two points."),
    intrinsic("dot", "Dot product of two vectors."),
    intrinsic("exp", "`e` raised to the value."),
    intrinsic("exp2", "2 raised to the value."),
    intrinsic("faceforward", "Flips a normal away from the viewer."),
    intrinsic("firstbithigh", "Index of the highest set bit."),
    intrinsic("firstbitlow", "Index of the lowest set bit."),
    intrinsic("floor", "Rounds down to the nearest integer."),
    intrinsic("fma", "Fused multiply-add: `a * b + c`."),
    intrinsic("fmod", "Floating-point remainder."),
    intrinsic("frac", "Fractional part."),
    intrinsic("frexp", "Splits a value into fraction and exponent."),
    intrinsic("fwidth", "Sum of the absolute screen-space derivatives."),
    intrinsic("isfinite", "Whether the value is finite."),
    intrinsic("isinf", "Whether the value is infinite."),
    intrinsic("isnan", "Whether the value is not a number."),
    intrinsic("ldexp", "Multiplies by a power of two."),
    intrinsic("length", "Length of a vector."),
    intrinsic("lerp", "Linear interpolation between two values."),
    intrinsic("lit", "Computes a lighting coefficient (legacy)."),
    intrinsic("log", "Natural logarithm."),
    intrinsic("log10", "Base-10 logarithm."),
    intrinsic("log2", "Base-2 logarithm."),
    intrinsic("mad", "Multiply-add: `a * b + c`."),
    intrinsic("max", "Larger of two values."),
    intrinsic("min", "Smaller of two values."),
    intrinsic("modf", "Splits a value into fraction and integer parts."),
    intrinsic("mul", "Multiplies a matrix by a vector or matrix."),
    intrinsic("noise", "Procedural noise."),
    intrinsic("normalize", "Unit vector in the same direction."),
    intrinsic("pow", "Raises a value to a power."),
    intrinsic("radians", "Converts degrees to radians."),
    intrinsic("rcp", "Reciprocal: `1 / x`."),
    intrinsic("reflect", "Reflects a vector about a normal."),
    intrinsic("refract", "Refracts a vector through a surface."),
    intrinsic("reversebits", "Reverses the bit order."),
    intrinsic("round", "Rounds to the nearest integer."),
    intrinsic("rsqrt", "Reciprocal square root: `1 / sqrt(x)`."),
    intrinsic("saturate", "Clamps to `0..1`."),
    intrinsic("sign", "Sign of the value: -1, 0 or 1."),
    intrinsic("sin", "Sine."),
    intrinsic("sincos", "Sine and cosine together."),
    intrinsic("sinh", "Hyperbolic sine."),
    intrinsic("smoothstep", "Smooth Hermite interpolation between two edges."),
    intrinsic("sqrt", "Square root."),
    intrinsic("step", "0 below the edge, 1 at or above it."),
    intrinsic("tan", "Tangent."),
    intrinsic("tanh", "Hyperbolic tangent."),
    intrinsic("transpose", "Transposes a matrix."),
    intrinsic("trunc", "Removes the fractional part."),
    intrinsic("tex1D", "Samples a 1D texture (legacy CG)."),
    intrinsic("tex2D", "Samples a 2D texture."),
    intrinsic("tex2Dbias", "Samples a 2D texture with a mip bias."),
    intrinsic("tex2Dgrad", "Samples a 2D texture with explicit gradients."),
    intrinsic("tex2Dlod", "Samples a 2D texture at a mip level."),
    intrinsic("tex2Dproj", "Samples a 2D texture with a projective divide."),
    intrinsic("tex3D", "Samples a 3D texture."),
    intrinsic("texCUBE", "Samples a cube map."),
    intrinsic("texCUBElod", "Samples a cube map at a mip level."),
    intrinsic("ddx_coarse", "Coarse x derivative, for a 2×2 quad."),
    intrinsic("ddx_fine", "Per-pixel x derivative."),
    intrinsic("ddy_coarse", "Coarse y derivative, for a 2×2 quad."),
    intrinsic("ddy_fine", "Per-pixel y derivative."),
    intrinsic("InterlockedAdd", "Atomically adds to a shared or UAV value."),
    intrinsic("InterlockedAnd", "Atomically ANDs a shared or UAV value."),
    intrinsic("InterlockedCompareExchange", "Atomic compare-and-swap."),
    intrinsic("InterlockedExchange", "Atomic assignment."),
    intrinsic("InterlockedMax", "Atomic maximum."),
    intrinsic("InterlockedMin", "Atomic minimum."),
    intrinsic("InterlockedOr", "Atomic OR."),
    intrinsic("InterlockedXor", "Atomic XOR."),
    intrinsic("AllMemoryBarrier", "Waits for all memory operations in a group."),
    intrinsic("DeviceMemoryBarrier", "Waits for device-memory operations."),
    intrinsic("GroupMemoryBarrier", "Waits for group-shared memory operations."),
];

const UNITY_SYMBOLS: &[SymbolDoc] = &[
    unity_variable("UNITY_MATRIX_MVP", "Model-view-projection matrix (legacy)."),
    unity_variable("UNITY_MATRIX_MV", "Model-view matrix (legacy)."),
    unity_variable("UNITY_MATRIX_V", "View matrix (legacy)."),
    unity_variable("UNITY_MATRIX_P", "Projection matrix (legacy)."),
    unity_variable("UNITY_MATRIX_VP", "View-projection matrix (legacy)."),
    unity_variable("UNITY_MATRIX_T_MV", "Transpose of the model-view matrix (legacy)."),
    unity_variable("UNITY_MATRIX_IT_MV", "Inverse-transpose of the model-view matrix (legacy)."),
    unity_variable("unity_ObjectToWorld", "Object-to-world matrix (SRP)."),
    unity_variable("unity_WorldToObject", "World-to-object matrix (SRP)."),
    unity_variable("unity_WorldTransformParams", "Handedness and tangent signs for the object."),
    unity_variable("unity_MatrixVP", "View-projection matrix (SRP)."),
    unity_variable("unity_MatrixV", "View matrix (SRP)."),
    unity_variable("unity_MatrixP", "Projection matrix (SRP)."),
    unity_variable("_Time", "Time since level load: `(t/20, t, t*2, t*3)`."),
    unity_variable("_SinTime", "Sine of time: `(sin(t/8), sin(t/4), sin(t/2), sin(t))`."),
    unity_variable("_CosTime", "Cosine of time: `(cos(t/8), cos(t/4), cos(t/2), cos(t))`."),
    unity_variable("_ProjectionParams", "`(1, near, far, 1/far)` for the current projection."),
    unity_variable("_ScreenParams", "`(width, height, 1+1/width, 1+1/height)` of the target."),
    unity_variable("_WorldSpaceCameraPos", "Camera position in world space."),
    unity_variable("_WorldSpaceLightPos0", "Directional light direction or point-light position."),
    unity_variable("_LightColor0", "Colour of the main light."),
    unity_variable("_SpecColor", "Specular colour of the material."),
    unity_variable("unity_LightColor", "Colours of the per-object lights."),
    unity_variable("unity_LightPosition", "Positions of the per-object lights."),
    unity_variable("unity_FogColor", "Fog colour."),
    unity_variable("unity_AmbientSky", "Sky ambient colour."),
    unity_variable("unity_AmbientEquator", "Equator ambient colour."),
    unity_variable("unity_AmbientGround", "Ground ambient colour."),
    unity_function("UnityObjectToClipPos", "Transforms an object-space position to clip space."),
    unity_function("UnityObjectToWorldNormal", "Transforms an object-space normal to world space."),
    unity_function("UnityWorldSpaceViewDir", "World-space direction from a point to the camera."),
    unity_function("UnityWorldSpaceLightDir", "World-space direction from a point to the light."),
    unity_function("WorldSpaceViewDir", "Legacy world-space direction to the camera."),
    unity_function("ObjSpaceViewDir", "Legacy object-space direction to the camera."),
    unity_function("TransformObjectToHClip", "SRP: transforms an object-space position to homogeneous clip space."),
    unity_function("TransformObjectToWorld", "SRP: transforms an object-space position to world space."),
    unity_function("TransformWorldToHClip", "SRP: transforms a world-space position to homogeneous clip space."),
    unity_function("TRANSFORM_TEX", "Applies a texture's scale and offset to UVs."),
    unity_function("ComputeScreenPos", "Computes projective screen coordinates for a clip-space position."),
    unity_function("ComputeGrabScreenPos", "Computes coordinates for a grab-pass texture."),
    unity_function("Linear01Depth", "Converts a depth value to linear 0..1."),
    unity_function("LinearEyeDepth", "Converts a depth value to eye-space distance."),
    unity_function("DecodeHDR", "Decodes an HDR colour from an RGBM or RGBD texture."),
    unity_function("GammaToLinearSpace", "Converts a colour from gamma to linear space."),
    unity_function("LinearToGammaSpace", "Converts a colour from linear to gamma space."),
    unity_function("SAMPLE_TEXTURE2D", "Samples a Texture2D through a SamplerState (SRP)."),
    unity_function("SAMPLE_TEXTURE2D_LOD", "Samples a Texture2D at a mip level through a SamplerState."),
    unity_function("SAMPLE_CUBE", "Samples a cube map through a SamplerState (SRP)."),
    unity_macro("UNITY_DECLARE_TEX2D", "Declares a Texture2D and its SamplerState."),
    unity_macro("UNITY_DECLARE_TEX2D_NOSAMPLER", "Declares a Texture2D without a sampler."),
    unity_macro("UNITY_DECLARE_SAMPLER2D", "Declares only a sampler for a texture."),
    unity_macro("UNITY_SAMPLE_TEX2D", "Samples a UNITY_DECLARE_TEX2D texture."),
    unity_macro("UNITY_SAMPLE_TEX2D_SAMPLER", "Samples a texture through another texture's sampler."),
    unity_macro("TEXTURE2D", "Declares a Texture2D (SRP)."),
    unity_macro("SAMPLER", "Declares a SamplerState (SRP)."),
    unity_macro("CBUFFER_START", "Starts a constant buffer (`CBUFFER_START(UnityPerMaterial)`)."),
    unity_macro("CBUFFER_END", "Ends a constant buffer."),
    unity_macro("UNITY_BRANCH", "Marks an if whose two sides are compiled as branches."),
    unity_macro("UNITY_FLATTEN", "Marks an if whose two sides are compiled without branches."),
    unity_macro("UNITY_LOOP", "Marks a loop the compiler must keep."),
    unity_macro("UNITY_UNROLL", "Marks a loop to unroll."),
    unity_macro("UNITY_ACCESS_INSTANCED_PROP", "Reads a per-instance material property."),
    unity_macro("UNITY_INITIALIZE_OUTPUT", "Zero-initializes an output structure."),
    unity_macro("UNITY_SETUP_INSTANCE_ID", "Copies the instance id into the input structure."),
    unity_macro("UNITY_TRANSFER_INSTANCE_ID", "Passes the instance id to the output structure."),
    unity_macro("UNITY_SETUP_STEREO_EYE_INDEX_POST_VERTEX", "Sets up the stereo eye index from the input."),
    unity_macro("UNITY_APPLY_FOG", "Applies the fog colour to a fragment colour."),
    unity_macro("UNITY_FOG_COORDS", "Declares the interpolator that carries fog coordinates."),
    unity_macro("UNITY_TRANSFER_FOG", "Computes fog coordinates for the fragment."),
    unity_macro("UNITY_LIGHTMODEL_AMBIENT", "Legacy ambient light colour."),
    unity_macro("UNITY_LIGHT_ATTENUATION", "Computes a light's shadow and distance attenuation."),
    unity_macro("SHADOW_COORDS", "Declares the interpolator that carries shadow coordinates."),
    unity_macro("TRANSFER_SHADOW", "Computes shadow coordinates for the fragment."),
    unity_macro("SHADOW_ATTENUATION", "Reads the shadow attenuation."),
];

const SHADER_DIRECTIVES: &[SymbolDoc] = &[
    SymbolDoc {
        name: "#include",
        kind: UnityKind::Keyword,
        category: "shader preprocessor directive",
        docs: "Includes another HLSL file. The path resolves relative to this file, or from the project root for `Assets/...` and `Packages/...`.",
    },
    SymbolDoc {
        name: "#pragma",
        kind: UnityKind::Keyword,
        category: "shader preprocessor directive",
        docs: "Compiler directive: `#pragma vertex`, `#pragma fragment`, `#pragma target`, ...",
    },
    SymbolDoc {
        name: "#define",
        kind: UnityKind::Keyword,
        category: "shader preprocessor directive",
        docs: "Defines a macro.",
    },
    SymbolDoc {
        name: "#if",
        kind: UnityKind::Keyword,
        category: "shader preprocessor directive",
        docs: "Conditional compilation.",
    },
    SymbolDoc {
        name: "#ifdef",
        kind: UnityKind::Keyword,
        category: "shader preprocessor directive",
        docs: "Compiles the block when the macro is defined.",
    },
    SymbolDoc {
        name: "#ifndef",
        kind: UnityKind::Keyword,
        category: "shader preprocessor directive",
        docs: "Compiles the block when the macro is not defined.",
    },
    SymbolDoc {
        name: "#else",
        kind: UnityKind::Keyword,
        category: "shader preprocessor directive",
        docs: "The alternative of `#if`, `#ifdef` or `#ifndef`.",
    },
    SymbolDoc {
        name: "#endif",
        kind: UnityKind::Keyword,
        category: "shader preprocessor directive",
        docs: "Ends a conditional block.",
    },
];

/// Completion candidates for `language` at `offset`, filtered by the word before the caret.
pub fn completion(language: &str, text: &str, offset: usize) -> Option<Vec<&'static SymbolDoc>> {
    let tables: &[&[SymbolDoc]] = match language {
        SHADERLAB if inside_program_block(text, offset) => {
            &[HLSL_KEYWORDS, HLSL_TYPES, HLSL_INTRINSICS, UNITY_SYMBOLS, SHADER_DIRECTIVES]
        }
        SHADERLAB => &[SHADERLAB_TABLE, SHADER_DIRECTIVES],
        HLSL => &[HLSL_KEYWORDS, HLSL_TYPES, HLSL_INTRINSICS, UNITY_SYMBOLS, SHADER_DIRECTIVES],
        _ => return None,
    };
    let prefix = word_prefix(text, offset).to_ascii_lowercase();
    let mut out = Vec::new();
    for table in tables {
        for doc in *table {
            if prefix.is_empty() || doc.name.to_ascii_lowercase().starts_with(&prefix) {
                out.push(doc);
            }
        }
    }
    out.sort_by_key(|doc| doc.name.to_ascii_lowercase());
    out.dedup_by_key(|doc| doc.name);
    Some(out)
}

/// Hover documentation for the symbol under `offset`.
pub fn hover(language: &str, text: &str, offset: usize) -> Option<(String, Range)> {
    if !matches!(language, SHADERLAB | HLSL) {
        return None;
    }
    let (word, range) = word_at(text, offset)?;
    let doc = [SHADERLAB_TABLE, SHADER_DIRECTIVES, HLSL_KEYWORDS, HLSL_TYPES, HLSL_INTRINSICS, UNITY_SYMBOLS]
        .into_iter()
        .flatten()
        .find(|doc| doc.name.eq_ignore_ascii_case(word))?;
    Some((format!("**{}** — {}\n\n{}", doc.name, doc.category, doc.docs), range))
}

/// The `#include` path under `offset`, when the caret is inside its quotes or angle brackets.
pub fn include_at(text: &str, offset: usize) -> Option<&str> {
    let offset = offset.min(text.len());
    let line_start = text[..offset].rfind('\n').map_or(0, |i| i + 1);
    let line_end = text[offset..].find('\n').map_or(text.len(), |i| offset + i);
    let line = &text[line_start..line_end];
    let directive = line.find("#include")?;
    let after = &line[directive + "#include".len()..];
    let quote = after.find(['"', '<'])?;
    let open = after.as_bytes()[quote];
    let close = if open == b'"' { '"' } else { '>' };
    let rest = &after[quote + 1..];
    let end = rest.find(close)?;
    let path = &rest[..end];
    if path.is_empty() {
        return None;
    }
    let path_start = line_start + directive + "#include".len() + quote + 1;
    let path_end = path_start + path.len();
    (path_start..=path_end).contains(&offset).then_some(path)
}

/// Structure of a ShaderLab or HLSL file: Shader / Properties / SubShader / Pass
/// blocks, HLSL program blocks, declared functions and material properties.
pub fn outline(language: &str, text: &str) -> Vec<OutlineItem> {
    let lines: Vec<Line> = text
        .split_inclusive('\n')
        .scan(0, |at, raw| {
            let start = *at;
            *at += raw.len();
            Some(Line { start, text: raw.trim_end_matches(['\n', '\r']) })
        })
        .collect();
    let mut raws = Vec::new();
    match language {
        SHADERLAB => shaderlab_outline(&lines, &mut raws),
        HLSL => hlsl_declarations(&lines, 0, lines.len(), &mut raws),
        _ => return Vec::new(),
    }
    nest(text, raws)
}

struct Line<'a> {
    start: usize,
    text: &'a str,
}

struct Raw {
    name: String,
    detail: Option<String>,
    kind: SymbolKind,
    start: usize,
    end: usize,
    sel_start: usize,
    sel_end: usize,
}

fn shaderlab_outline(lines: &[Line], out: &mut Vec<Raw>) {
    let mut properties: Vec<(usize, usize)> = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let code = code_text(lines[i].text);
        let trimmed = code.trim();

        if let Some((start, end)) = program_block(lines, i) {
            let keyword = program_keyword(trimmed).unwrap_or("HLSLPROGRAM");
            let sel = lines[i].start + lines[i].text.find(keyword).unwrap_or(0);
            out.push(Raw {
                name: keyword.to_string(),
                detail: Some(trimmed.to_string()),
                kind: SymbolKind::Namespace,
                start: lines[start].start,
                end: lines[end].start + lines[end].text.trim_end().len(),
                sel_start: sel,
                sel_end: sel + keyword.len(),
            });
            hlsl_declarations(lines, i + 1, end, out);
            i = end + 1;
            continue;
        }

        if let Some(keyword) = block_keyword(trimmed)
            && opens_block(lines, i)
        {
            let end = block_end(lines, i).unwrap_or(lines.len().saturating_sub(1));
            let name = if keyword == "Shader" {
                shader_name(trimmed).unwrap_or("Shader").to_string()
            } else {
                keyword.to_string()
            };
            let detail = if keyword == "Shader" { Some(trimmed.to_string()) } else { None };
            let sel = lines[i].start + lines[i].text.find(&name).unwrap_or(0);
            out.push(Raw {
                name: name.clone(),
                detail,
                kind: if keyword == "Shader" { SymbolKind::Module } else { SymbolKind::Namespace },
                start: lines[i].start,
                end: lines[end].start + lines[end].text.trim_end().len(),
                sel_start: sel,
                sel_end: sel + name.len(),
            });
            if keyword == "Properties" {
                properties.push((i + 1, end));
            }
        }
        i += 1;
    }

    for (start, end) in properties {
        for line in &lines[start..end] {
            let code = code_text(line.text);
            let trimmed = code.trim();
            let Some(open) = trimmed.find('(') else { continue };
            let before = trimmed[..open].trim_end();
            let name = before.split_whitespace().last().unwrap_or_default();
            if !name.starts_with('_') || name.is_empty() {
                continue;
            }
            let sel = line.start + line.text.find(name).unwrap_or(0);
            out.push(Raw {
                name: name.to_string(),
                detail: Some(trimmed.to_string()),
                kind: SymbolKind::Property,
                start: line.start,
                end: line.start + line.text.trim_end().len(),
                sel_start: sel,
                sel_end: sel + name.len(),
            });
        }
    }
}

fn hlsl_declarations(lines: &[Line], start: usize, end: usize, out: &mut Vec<Raw>) {
    for i in start..end {
        let line = &lines[i];
        let code = code_text(line.text);
        let trimmed = code.trim();
        if trimmed.is_empty() || trimmed.starts_with(['#', '/', '*', '}', '{']) {
            continue;
        }

        if let Some(name) = struct_name(trimmed) {
            let end_line = block_end(lines, i).unwrap_or(i);
            let sel = line.start + line.text.find(name).unwrap_or(0);
            out.push(Raw {
                name: name.to_string(),
                detail: Some(trimmed.to_string()),
                kind: SymbolKind::Struct,
                start: line.start,
                end: lines[end_line].start + lines[end_line].text.trim_end().len(),
                sel_start: sel,
                sel_end: sel + name.len(),
            });
            continue;
        }

        let Some(name) = function_name(trimmed) else { continue };
        let sel = line.start + line.text.find(name).unwrap_or(0);
        out.push(Raw {
            name: name.to_string(),
            detail: Some(trimmed.to_string()),
            kind: SymbolKind::Function,
            start: line.start,
            end: line.start + line.text.trim_end().len(),
            sel_start: sel,
            sel_end: sel + name.len(),
        });
    }
}

/// The opening keyword of a program block on line `i`, with the line that ends it.
fn program_block(lines: &[Line], i: usize) -> Option<(usize, usize)> {
    let keyword = program_keyword(lines[i].text.trim())?;
    let end = keyword_end(keyword);
    let end_line = lines
        .iter()
        .enumerate()
        .skip(i + 1)
        .find(|(_, line)| line.text.trim_start().starts_with(end))
        .map_or(lines.len().saturating_sub(1), |(index, _)| index);
    Some((i, end_line))
}

fn program_keyword(text: &str) -> Option<&'static str> {
    ["HLSLPROGRAM", "CGPROGRAM", "HLSLINCLUDE", "CGINCLUDE", "GLSLPROGRAM"]
        .into_iter()
        .find(|keyword| text.starts_with(keyword))
}

fn keyword_end(keyword: &str) -> &'static str {
    match keyword {
        "HLSLPROGRAM" => "ENDHLSL",
        "CGPROGRAM" => "ENDCG",
        "HLSLINCLUDE" => "ENDHLSLINCLUDE",
        "CGINCLUDE" => "ENDCGINCLUDE",
        _ => "ENDGLSL",
    }
}

fn block_keyword(text: &str) -> Option<&'static str> {
    ["Shader", "Properties", "SubShader", "Pass", "Category"]
        .into_iter()
        .find(|keyword| text.starts_with(keyword) && text[keyword.len()..].starts_with(|c: char| !c.is_alphanumeric()))
}

/// Whether the block keyword's line opens a `{`, on the same line or the next non-blank one.
fn opens_block(lines: &[Line], i: usize) -> bool {
    if lines[i].text.contains('{') {
        return true;
    }
    lines[i + 1..]
        .iter()
        .find(|line| !line.text.trim().is_empty())
        .is_some_and(|line| line.text.trim_start().starts_with('{'))
}

/// The line holding the `}` that closes the `{` opened at or after line `i`.
fn block_end(lines: &[Line], i: usize) -> Option<usize> {
    let mut depth = 0usize;
    let mut opened = false;
    for (index, line) in lines.iter().enumerate().skip(i) {
        for ch in code_text(line.text).chars() {
            match ch {
                '{' => {
                    depth += 1;
                    opened = true;
                }
                '}' if opened => {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        return Some(index);
                    }
                }
                _ => {}
            }
        }
    }
    None
}

fn shader_name(text: &str) -> Option<&str> {
    let rest = text.strip_prefix("Shader")?.trim_start();
    let open = rest.find('"')? + 1;
    rest.get(open..)?.split('"').next()
}

fn struct_name(text: &str) -> Option<&str> {
    let rest = text.strip_prefix("struct ")?.trim_start();
    let name = rest.split(|c: char| !(c.is_alphanumeric() || c == '_')).next()?;
    (!name.is_empty()).then_some(name)
}

/// The name of a declaration on this line, when it looks like `Type name(`.
fn function_name(text: &str) -> Option<&str> {
    let open = text.find('(')?;
    let before = text[..open].trim_end();
    let mut words = before.split_whitespace();
    let name = words.next_back()?;
    let ty = words.next_back()?;
    if ty.is_empty() || name.is_empty() {
        return None;
    }
    if matches!(
        ty,
        "if" | "for"
            | "while"
            | "switch"
            | "return"
            | "else"
            | "do"
            | "case"
            | "default"
            | "cbuffer"
            | "tbuffer"
            | "namespace"
            | "class"
            | "typedef"
    ) {
        return None;
    }
    if !name.chars().next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_') {
        return None;
    }
    if !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return None;
    }
    Some(name)
}

/// The line without its `//` comment, so keywords in comments do not open blocks.
fn code_text(line: &str) -> &str {
    line.split("//").next().unwrap_or(line)
}

/// Builds the outline tree from entries by range containment.
fn nest(text: &str, mut raws: Vec<Raw>) -> Vec<OutlineItem> {
    raws.sort_by(|a, b| a.start.cmp(&b.start).then(b.end.cmp(&a.end)).then(a.name.cmp(&b.name)));
    let index = LineIndex::new(text);
    struct Node {
        raw: Raw,
        children: Vec<usize>,
    }
    let mut nodes: Vec<Node> = Vec::new();
    let mut roots: Vec<usize> = Vec::new();
    let mut stack: Vec<usize> = Vec::new();
    for raw in raws {
        while let Some(&top) = stack.last() {
            let parent = &nodes[top].raw;
            let inside = raw.start >= parent.start
                && raw.end <= parent.end
                && (raw.start != parent.start || raw.end != parent.end);
            if inside {
                break;
            }
            stack.pop();
        }
        let idx = nodes.len();
        nodes.push(Node { raw, children: Vec::new() });
        match stack.last() {
            Some(&parent) => nodes[parent].children.push(idx),
            None => roots.push(idx),
        }
        stack.push(idx);
    }
    fn convert(nodes: &[Node], index: &LineIndex, idx: usize) -> OutlineItem {
        let node = &nodes[idx];
        OutlineItem {
            name: node.raw.name.clone(),
            detail: node.raw.detail.clone(),
            kind: node.raw.kind,
            range: index.range(node.raw.start, node.raw.end),
            selection_range: index.range(node.raw.sel_start, node.raw.sel_end),
            children: node.children.iter().map(|&child| convert(nodes, index, child)).collect(),
            visibility: None,
            implements: None,
            self_type: None,
            flavor: None,
        }
    }
    roots.into_iter().map(|idx| convert(&nodes, &index, idx)).collect()
}

fn word_prefix(text: &str, offset: usize) -> &str {
    let offset = offset.min(text.len());
    let mut start = offset;
    while start > 0 {
        let ch = text[..start].chars().next_back().unwrap_or(' ');
        if ch.is_alphanumeric() || ch == '_' || ch == '-' || ch == '#' {
            start -= ch.len_utf8();
        } else {
            break;
        }
    }
    &text[start..offset]
}

fn word_at(text: &str, offset: usize) -> Option<(&str, Range)> {
    let offset = offset.min(text.len());
    let mut start = offset;
    while start > 0 {
        let ch = text[..start].chars().next_back()?;
        if ch.is_alphanumeric() || ch == '_' || ch == '-' || ch == '#' {
            start -= ch.len_utf8();
        } else {
            break;
        }
    }
    let mut end = offset;
    while end < text.len() {
        let ch = text[end..].chars().next()?;
        if ch.is_alphanumeric() || ch == '_' || ch == '-' || ch == '#' {
            end += ch.len_utf8();
        } else {
            break;
        }
    }
    if start == end {
        return None;
    }
    let index = LineIndex::new(text);
    Some((&text[start..end], index.range(start, end)))
}

fn inside_program_block(text: &str, offset: usize) -> bool {
    let offset = offset.min(text.len());
    let mut in_block = false;
    for line in text[..offset].split_inclusive('\n') {
        let trimmed = code_text(line).trim();
        if program_keyword(trimmed).is_some() {
            in_block = true;
        } else if program_keyword(trimmed).is_none()
            && ["ENDHLSL", "ENDCG", "ENDHLSLINCLUDE", "ENDCGINCLUDE", "ENDGLSL"]
                .iter()
                .any(|end| trimmed.starts_with(end))
        {
            in_block = false;
        }
    }
    in_block
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::SymbolKind;

    fn names(docs: &[&'static SymbolDoc]) -> Vec<&'static str> {
        docs.iter().map(|doc| doc.name).collect()
    }

    #[test]
    fn completes_shaderlab_and_hlsl_symbols_by_context() {
        let shaderlab = completion(SHADERLAB, "SubSh", 5).unwrap();
        assert!(names(&shaderlab).contains(&"SubShader"), "{:?}", names(&shaderlab));
        assert!(!names(&shaderlab).contains(&"float4"), "HLSL types belong inside program blocks");

        let in_program = "CGPROGRAM\nflo";
        let docs = completion(SHADERLAB, in_program, in_program.len()).unwrap();
        assert!(names(&docs).contains(&"float4"), "{:?}", names(&docs));
        assert!(names(&docs).contains(&"floor"), "{:?}", names(&docs));

        let hlsl = completion(HLSL, "ler", 3).unwrap();
        let labels = names(&hlsl);
        assert!(labels.contains(&"lerp"), "{labels:?}");
        assert!(labels.iter().all(|name| name.to_ascii_lowercase().starts_with("ler")), "{labels:?}");

        let macro_completion = completion(HLSL, "UnityObjectToClip", 17).unwrap();
        assert!(names(&macro_completion).contains(&"UnityObjectToClipPos"));
    }

    #[test]
    fn hover_documents_shaderlab_hlsl_and_unity_symbols() {
        let shader = hover(SHADERLAB, "Blend SrcAlpha OneMinusSrcAlpha", 2).unwrap();
        assert!(shader.0.contains("ShaderLab keyword"), "{}", shader.0);

        let hlsl = hover(HLSL, "float4 P", 3).unwrap();
        assert!(hlsl.0.contains("HLSL type"), "{}", hlsl.0);

        let time = hover(SHADERLAB, "float t = _Time.y;", 12).unwrap();
        assert!(time.0.contains("Unity built-in shader variable"), "{}", time.0);

        let intrinsic = hover(HLSL, "saturate(x)", 3).unwrap();
        assert!(intrinsic.0.contains("HLSL intrinsic"), "{}", intrinsic.0);

        assert!(hover(SHADERLAB, "unknownName", 2).is_none());
    }

    #[test]
    fn finds_an_include_path_under_the_caret() {
        let text = "#include \"Common.hlsl\"\n#include <Packages/com.foo/Bar.hlsl>\n";
        let first = text.find("Common").unwrap();
        assert_eq!(include_at(text, first), Some("Common.hlsl"));
        assert_eq!(include_at(text, first + "Common.hlsl".len()), Some("Common.hlsl"));
        assert_eq!(include_at(text, 0), None, "the directive itself is not the path");
        let second = text.find("Packages").unwrap();
        assert_eq!(include_at(text, second + 3), Some("Packages/com.foo/Bar.hlsl"));
    }

    #[test]
    fn shaderlab_outline_nests_blocks_functions_and_properties() {
        let text = r#"Shader "Game/Lit" {
  Properties {
    _Color ("Color", Color) = (1, 1, 1, 1)
  }
  SubShader {
    Pass {
      HLSLPROGRAM
      #pragma vertex vert
      float4 vert(float3 p : POSITION) : SV_POSITION { return 0; }
      fixed4 frag(v2f i) : SV_Target { return _Color; }
      ENDHLSL
    }
  }
}
"#;
        let items = outline(SHADERLAB, text);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].name, "Game/Lit");
        assert_eq!(items[0].kind, SymbolKind::Module);
        let properties: Vec<_> = items[0].children.iter().map(|i| i.name.as_str()).collect();
        assert_eq!(properties, ["Properties", "SubShader"]);
        assert_eq!(items[0].children[0].children[0].name, "_Color");
        let subshader = &items[0].children[1];
        let pass = &subshader.children[0];
        assert_eq!(pass.name, "Pass");
        let program = &pass.children[0];
        assert_eq!(program.name, "HLSLPROGRAM");
        let functions: Vec<_> = program.children.iter().map(|i| (i.name.as_str(), i.kind)).collect();
        assert_eq!(functions, [("vert", SymbolKind::Function), ("frag", SymbolKind::Function)]);
    }

    #[test]
    fn hlsl_outline_lists_functions_and_structs() {
        let text = "struct v2f {\n  float4 pos : SV_POSITION;\n};\nfloat4 vert(float3 p : POSITION) : SV_POSITION {\n  return 0;\n}\n";
        let items = outline(HLSL, text);
        let found: Vec<_> = items.iter().map(|i| (i.name.as_str(), i.kind)).collect();
        assert_eq!(found, [("v2f", SymbolKind::Struct), ("vert", SymbolKind::Function)]);
    }

    #[test]
    fn other_languages_have_no_shader_data() {
        assert!(completion("uss", "color", 5).is_none());
        assert!(hover("uxml", "<Button", 4).is_none());
        assert!(outline("uss", ".button {}").is_empty());
    }
}
