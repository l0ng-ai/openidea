// Unlit shader that tints a texture and pulses it over time.
Shader "OpenIDEA/Tint"
{
    Properties
    {
        [MainTex] _BaseMap ("Base Map", 2D) = "white" {}
        _BaseColor ("Color", Color) = (1, 0.8, 0.6, 1)
        _Pulse ("Pulse Speed", Range(0, 8)) = 2
        [Enum(UnityEngine.Rendering.CullMode)] _Cull ("Cull", Float) = 2
    }

    SubShader
    {
        Tags { "RenderType" = "Opaque" "Queue" = "Geometry" }
        LOD 100

        Pass
        {
            Name "Tint"
            Cull [_Cull]
            ZWrite On
            Blend SrcAlpha OneMinusSrcAlpha

            HLSLPROGRAM
            #pragma vertex Vert
            #pragma fragment Frag
            #include "Pulse.hlsl"

            struct Attributes
            {
                float4 positionOS : POSITION;
                float2 uv : TEXCOORD0;
            };

            struct Varyings
            {
                float4 positionHCS : SV_POSITION;
                float2 uv : TEXCOORD0;
            };

            Texture2D _BaseMap;
            SamplerState sampler_BaseMap;
            float4x4 unity_MatrixMVP;
            half4 _BaseColor;

            Varyings Vert(Attributes input)
            {
                Varyings output;
                output.positionHCS = mul(unity_MatrixMVP, input.positionOS);
                output.uv = input.uv;
                return output;
            }

            half4 Frag(Varyings input) : SV_Target
            {
                half4 color = _BaseMap.Sample(sampler_BaseMap, input.uv) * _BaseColor;
                color.rgb *= Pulse(_Time.y); /* 0.5 .. 1.0 */
                return color;
            }
            ENDHLSL
        }
    }

    Fallback Off
}
